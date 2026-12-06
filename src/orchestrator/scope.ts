import { DESIGN_FILE, PRODUCT_FILE, type DeliveryDocs, type UiDeliveryResult } from "../shared/delivery-docs.ts";
import type { VisionDoc } from "../shared/intake.ts";
import { VISION_FILE } from "../shared/intake.ts";
import type { ScopeReview, ScopeVerdict } from "./plans.ts";

type Verification = { verdict: "approved" | "rejected" | "not_applicable" | "unverified"; reason: string } | null;

export type ScopeStep =
  { action: "request" } | { action: "wait" } | { action: "advance" } | { action: "block"; reason: string };

export interface ScopeCurrent {
  task_id?: string | null;
  artifact?: string | null;
  head_sha?: string | null;
  docs_fingerprint?: string | null;
  unreadable_doc_reason?: string | null;
}

function bindingChanged(saved: string | null | undefined, current: string | null | undefined): boolean {
  return saved !== undefined && current !== undefined && saved !== current;
}

// keep: mudança de tarefa, artefato, head_sha ou documentos relevantes invalida parecer anterior (#309).
export function isScopeReviewCurrent(scope: ScopeReview, current: ScopeCurrent): boolean {
  if (current.task_id && scope.task_id && scope.task_id !== current.task_id) return false;
  if (bindingChanged(scope.artifact, current.artifact)) return false;
  if (bindingChanged(scope.head_sha, current.head_sha)) return false;
  if (bindingChanged(scope.docs_fingerprint, current.docs_fingerprint)) return false;
  return true;
}

function failedVerificationReason(verification: Verification | undefined): string | null {
  if (!verification) return null;
  if (verification.verdict === "rejected")
    return `verificação reprovada (rejected): ${verification.reason || "sem razão"}`;
  if (verification.verdict === "unverified")
    return `verificação não concluída (unverified): ${verification.reason || "sem razão"}`;
  return null;
}

export function blockedScopeReason(scope: ScopeReview): string {
  const fix = scope.remediation ? ` — Correção: ${scope.remediation}` : "";
  if (scope.verdict === "out_of_scope") return `fora do escopo: ${scope.reason ?? "sem razão"}${fix}`;
  return `revisão de escopo não conseguiu conferir: ${scope.reason ?? "sem razão"}${fix}`;
}

function waitingOrRequest(verification: Verification | undefined): ScopeStep {
  if (verification === undefined || verification === null) return { action: "wait" };
  if (verification.verdict === "approved" || verification.verdict === "not_applicable") return { action: "request" };
  return { action: "block", reason: failedVerificationReason(verification)! };
}

// keep: evidência determinística reprovada ou documento obrigatório inacessível nunca liberam avanço, mesmo após aligned (#309).
export function scopeStep(
  scope: ScopeReview | null,
  verification: Verification | undefined,
  current?: ScopeCurrent,
): ScopeStep {
  const verifyFail = failedVerificationReason(verification);
  if (verifyFail) return { action: "block", reason: verifyFail };
  if (current?.unreadable_doc_reason)
    return { action: "block", reason: `unverified: ${current.unreadable_doc_reason}` };
  if (!scope || (current && !isScopeReviewCurrent(scope, current))) return waitingOrRequest(verification);
  if (scope.verdict === "pending") return { action: "wait" };
  if (scope.verdict === "aligned") return { action: "advance" };
  return { action: "block", reason: blockedScopeReason(scope) };
}

const VERDICTS: readonly ScopeVerdict[] = ["aligned", "out_of_scope", "unverified"];
const MAX_REASON_CHARS = 500;

export function parseScopeVerdict(raw: string): { verdict: ScopeVerdict; reason: string; remediation?: string } {
  const body = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error('veredito precisa ser JSON: {"verdict":"aligned|out_of_scope|unverified","reason":"..."}');
  }
  const o = parsed as { verdict?: unknown; reason?: unknown; remediation?: unknown };
  if (typeof o.verdict !== "string" || !(VERDICTS as readonly string[]).includes(o.verdict))
    throw new Error(`verdict inválido: use ${VERDICTS.join(", ")}`);
  if (typeof o.reason !== "string" || o.reason.trim() === "") throw new Error("reason obrigatório");
  const remediation =
    typeof o.remediation === "string" && o.remediation.trim() !== ""
      ? o.remediation.trim().slice(0, MAX_REASON_CHARS)
      : undefined;
  return {
    verdict: o.verdict as ScopeVerdict,
    reason: o.reason.trim().slice(0, MAX_REASON_CHARS),
    ...(remediation ? { remediation } : {}),
  };
}

function docText(doc: VisionDoc, file: string): string {
  switch (doc.status) {
    case "present":
      return doc.content;
    case "missing":
      return `(o projeto não tem ${file}; confira só contra o disponível)`;
    case "unreadable":
      return `(${file} existe mas não pôde ser lido: ${doc.reason}; devolva unverified)`;
  }
}

export interface ScopeContext {
  taskId: string;
  planId: string;
  itemId: string;
  itemTitle: string;
  projectLabel: string;
  projectPath: string;
  request: string;
  objective: string;
  source: string | null;
  branch: string | null;
  artifacts: string[];
  vision: VisionDoc;
  headSha?: string | null;
  docs?: DeliveryDocs | null;
  uiGate?: UiDeliveryResult | null;
}

function optionalDocLines(c: ScopeContext): string[] {
  if (!c.docs) return [];
  const lines = [`   - ${PRODUCT_FILE}:`, docText(c.docs.product, PRODUCT_FILE)];
  if (c.docs.ui_applicable) lines.push(`   - ${DESIGN_FILE} (UI):`, docText(c.docs.design, DESIGN_FILE));
  if (c.uiGate) lines.push(`   - Gate visual de UI: ${c.uiGate.status} (${c.uiGate.reason})`);
  return lines;
}

// keep: o orquestrador avalia a entrega ele mesmo (#256); o parecer volta por orch_scope_verdict e a verificação determinística segue como gate.
export function scopeReviewText(c: ScopeContext): string {
  return [
    `Revisão de escopo do item ${c.planId}/${c.itemId} (${c.itemTitle}), tarefa ${c.taskId} (${c.projectLabel}).`,
    "O worker reportou done e a verificação passou. O plano não avança antes do seu parecer.",
    "1. Avalie você mesmo, sem subagent, com o contrato abaixo. Seu parecer complementa a verificação determinística e não a substitui.",
    "2. Contrato:",
    `   - Repositório: ${c.projectPath}. Leia o resultado com git (git log, git diff) a partir da branch ou dos artefatos abaixo.`,
    `   - Pedido: ${c.request}`,
    `   - Objetivo: ${c.objective}`,
    `   - Spec ou ticket de origem: ${c.source ?? "(nenhuma informada)"}`,
    `   - Branch: ${c.branch ?? "(não informada)"}. Artefatos: ${c.artifacts.join(" ") || "(nenhum)"}`,
    ...(c.headSha ? [`   - head_sha: ${c.headSha}`] : []),
    ...(c.docs ? [`   - docs_fingerprint: ${c.docs.docs_fingerprint}`] : []),
    `   - Visão do projeto (${VISION_FILE}):`,
    docText(c.vision, VISION_FILE),
    ...optionalDocLines(c),
    "   - Pergunte: o resultado está alinhado com a spec? Está no caminho da visão? O que foi feito além ou aquém do pedido?",
    '3. Responda só em JSON: {"verdict":"aligned"|"out_of_scope"|"unverified","reason":"uma frase","remediation":"opcional"}. "unverified" quando não conseguir conferir.',
    `4. Chame orch_scope_verdict(task_id="${c.taskId}", raw=<seu JSON>). Se a ferramenta recusar o JSON, corrija e chame de novo.`,
    "Não corrija nada: divergência volta com diagnóstico e caminho de correção ao orquestrador.",
  ].join("\n");
}

const warnedProjects = new Set<string>();

// keep: aviso de VISION.md ausente sai uma vez por projeto e por processo; depois disso o fluxo segue sem repetir.
export function missingVisionNotice(projectPath: string, vision: VisionDoc): string | null {
  if (vision.status !== "missing" || warnedProjects.has(projectPath)) return null;
  warnedProjects.add(projectPath);
  return `O projeto ${projectPath} não tem ${VISION_FILE} na raiz. A revisão de escopo vai conferir só contra a spec. Para ancorar o escopo numa visão, crie o ${VISION_FILE} com a skill \`vision\`.`;
}

export function resetVisionNotices(): void {
  warnedProjects.clear();
}
