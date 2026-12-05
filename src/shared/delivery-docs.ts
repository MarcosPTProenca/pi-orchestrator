import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readProjectDoc, readVision, VISION_FILE, type VisionDoc } from "./intake.ts";
import { isUiPath } from "./ui-files.ts";

export const PRODUCT_FILE = "PRODUCT.md";
export const DESIGN_FILE = "DESIGN.md";
const UI_GATE_FILE = "ui-gate.json";

export interface DeliveryDocs {
  vision: VisionDoc;
  product: VisionDoc;
  design: VisionDoc;
  ui_applicable: boolean;
  ui_paths: string[];
  docs_fingerprint: string;
}

export interface UiGateEvidence {
  status?: string;
  reason?: string;
  visual_evidence_required?: boolean;
  visual_evidence?: string[];
}

export interface UiDeliveryResult {
  status: "not_applicable" | "passed" | "rejected" | "unverified";
  reason: string;
}

function deliveryDocsFingerprint(docs: Omit<DeliveryDocs, "docs_fingerprint">): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        vision: docs.vision,
        product: docs.product,
        design: docs.ui_applicable ? docs.design : { status: "not_applicable" },
      }),
    )
    .digest("hex");
}

// keep: ausência de VISION/PRODUCT/DESIGN não bloqueia por padrão; só documento existente mas ilegível gera unverified (#309).
export function readDeliveryDocs(projectPath: string, changedPaths: string[] = []): DeliveryDocs {
  const uiPaths = [...new Set(changedPaths.filter((p) => isUiPath(p)))];
  const base = {
    vision: readVision(projectPath),
    product: readProjectDoc(projectPath, PRODUCT_FILE),
    design: readProjectDoc(projectPath, DESIGN_FILE),
    ui_applicable: uiPaths.length > 0,
    ui_paths: uiPaths,
  };
  return { ...base, docs_fingerprint: deliveryDocsFingerprint(base) };
}

export function hasUnreadableRequiredDoc(docs: DeliveryDocs): string | null {
  if (docs.vision.status === "unreadable") return `${VISION_FILE} ilegível: ${docs.vision.reason}`;
  if (docs.product.status === "unreadable") return `${PRODUCT_FILE} ilegível: ${docs.product.reason}`;
  if (docs.ui_applicable && docs.design.status === "unreadable")
    return `${DESIGN_FILE} ilegível para entrega com interface: ${docs.design.reason}`;
  return null;
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function asUiEvidence(raw: unknown): UiGateEvidence | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  return raw;
}

export function readUiGateEvidence(taskDir: string | undefined): UiGateEvidence | null {
  if (!taskDir) return null;
  const gatePath = join(taskDir, UI_GATE_FILE);
  if (existsSync(gatePath)) {
    try {
      return asUiEvidence(readJsonFile(gatePath)) ?? { status: "unverified", reason: `${UI_GATE_FILE} inválido` };
    } catch {
      return { status: "unverified", reason: `${UI_GATE_FILE} ilegível ou inválido` };
    }
  }
  const evPath = join(taskDir, "execution-evidence.json");
  if (!existsSync(evPath)) return null;
  try {
    const ev = readJsonFile(evPath) as { ui_gate?: unknown };
    return ev?.ui_gate !== undefined ? asUiEvidence(ev.ui_gate) : null;
  } catch {
    return null;
  }
}

export function evaluateUiDeliveryGate(input: {
  uiPaths: string[];
  docs: DeliveryDocs;
  evidence: UiGateEvidence | null;
}): UiDeliveryResult {
  if (input.uiPaths.length === 0) return { status: "not_applicable", reason: "sem alterações de interface" };
  if (input.docs.design.status === "unreadable") {
    return { status: "unverified", reason: `${DESIGN_FILE} ilegível para entrega com interface` };
  }
  const ev = input.evidence;
  if (!ev) return { status: "unverified", reason: "gate visual/design ausente para entrega com interface" };
  if (ev.status === "failed") {
    return { status: "rejected", reason: ev.reason?.trim() || "gate de design reprovou alteração de interface" };
  }
  if (ev.status === "unverified") {
    return { status: "unverified", reason: ev.reason?.trim() || "gate de design não conseguiu verificar interface" };
  }
  if (ev.status !== "passed" && ev.status !== "not_applicable") {
    return { status: "unverified", reason: `status inválido do gate de design: ${String(ev.status)}` };
  }
  if (ev.visual_evidence_required && (!Array.isArray(ev.visual_evidence) || ev.visual_evidence.length === 0)) {
    return { status: "rejected", reason: "evidência visual obrigatória ausente para alteração de interface" };
  }
  return { status: "passed", reason: ev.reason?.trim() || "gate de interface aprovado" };
}

export function changedPathsForHead(root: string, headSha: string | null): string[] {
  if (!headSha || !existsSync(join(root, ".git"))) return [];
  try {
    const out = execFileSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", headSha], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
