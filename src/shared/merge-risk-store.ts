import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MergeRiskAssessment } from "./merge-risk.ts";

interface RiskKeyParts {
  target: string;
  head_sha: string;
  base_sha: string;
  policy_version: string;
  docs_fingerprint: string;
}

type MergeRiskReadResult =
  | { status: "found"; assessment: MergeRiskAssessment }
  | { status: "missing" }
  | { status: "unreadable"; error: string };

export function riskAssessmentKey(parts: RiskKeyParts): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        target: parts.target,
        head_sha: parts.head_sha,
        base_sha: parts.base_sha,
        policy_version: parts.policy_version,
        docs_fingerprint: parts.docs_fingerprint,
      }),
    )
    .digest("hex");
}

export class MergeRiskStore {
  constructor(private readonly dir: string) {}

  pathFor(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  read(key: string): MergeRiskReadResult {
    const file = this.pathFor(key);
    if (!existsSync(file)) return { status: "missing" };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as MergeRiskAssessment;
      if (parsed.schema_version !== 1 || !parsed.target || !parsed.head_sha) {
        return { status: "unreadable", error: "formato inválido de avaliação de risco" };
      }
      return { status: "found", assessment: parsed };
    } catch (err) {
      return { status: "unreadable", error: err instanceof Error ? err.message : String(err) };
    }
  }

  save(assessment: MergeRiskAssessment): string {
    const key = riskAssessmentKey(assessment);
    const file = this.pathFor(key);
    mkdirSync(this.dir, { recursive: true });
    const serialized = `${JSON.stringify(assessment, null, 2)}\n`;
    try {
      writeFileSync(file, serialized, { flag: "wx" });
      return key;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const existing = this.read(key);
      if (existing.status === "found" && JSON.stringify(existing.assessment) === JSON.stringify(assessment)) {
        return key;
      }
      throw new Error(`registro imutável em conflito para chave ${key}`);
    }
  }

  listForTarget(target: string): MergeRiskAssessment[] {
    if (!existsSync(this.dir)) return [];
    const out: MergeRiskAssessment[] = [];
    for (const entry of readdirSync(this.dir)) {
      if (!entry.endsWith(".json")) continue;
      const read = this.read(entry.slice(0, -5));
      if (read.status === "found" && read.assessment.target === target) {
        out.push(read.assessment);
      }
    }
    return out.sort((a, b) => a.evaluated_at.localeCompare(b.evaluated_at));
  }
}
