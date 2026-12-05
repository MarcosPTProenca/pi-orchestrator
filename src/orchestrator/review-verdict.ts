import type { ReviewResult } from "../shared/review.ts";
import type { ReviewAssessment } from "../shared/merge-policy.ts";
import type { FixEvent } from "./fix-loop.ts";

export function reviewEvent(r: ReviewResult): FixEvent {
  return {
    type: "review",
    head_sha: r.reviewed_sha,
    verdict: r.verdict,
    blocking: r.findings.filter((f) => f.blocking).length,
  };
}

export function reviewAssessment(r: ReviewResult): ReviewAssessment | null {
  const a = r.risk_assessment;
  if (!a) return null;
  return {
    level: a.level,
    category: a.category,
    reason: a.reason,
    confidence: a.confidence,
    requires_human_judgment: r.requires_human_judgment,
    scope_drift: r.scope_drift,
  };
}

export function integrationFixText(prUrl: string, headSha: string, reasons: string[]): string {
  return [
    `A PR ${prUrl} foi aprovada pelo review no head ${headSha}, mas o merge não pode ser pedido ainda:`,
    ...reasons.map((m) => `- ${m}`),
    "Corrija, publique o novo head e encerre o turno. O próximo review roda sozinho.",
  ].join("\n");
}

export function findingsText(prUrl: string, headSha: string, r: ReviewResult): string {
  const items = r.findings.map((f) => `- ${f.file}:${f.line} ${f.blocking ? "(bloqueante) " : ""}${f.cause}`);
  const unresolved = (r.prior_finding_resolutions ?? [])
    .filter((p) => p.status !== "resolved")
    .map((p) => `- [anterior ${p.status}] ${p.ref}: ${p.evidence}`);
  const all = [...items, ...unresolved];
  const lines = all.length > 0 ? all : [`- ${r.reason ?? "o revisor reprovou o head sem achados detalhados"}`];
  return [
    `O review reprovou o head ${headSha} da PR ${prUrl}. Corrija os achados abaixo, publique o novo head e encerre o turno.`,
    "O próximo review roda sozinho no novo head.",
    ...lines,
  ].join("\n");
}
