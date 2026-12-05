import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PriorReviewSummary, ReviewRequest } from "../shared/review.ts";
import { listPriorReviews, type PrRef } from "../shared/review-verdict.ts";

export interface HydrateReviewInput {
  pr: PrRef;
  prUrl: string;
  prTitle: string;
  prBody?: string;
  baseSha: string;
  headSha: string;
  diff: string;
  ciStatus?: string;
  projectPath?: string;
  taskDir?: string;
  stateDir: string;
}

interface RawTicket {
  origin?: { source?: string | null };
  objective?: string;
  acceptance?: { id?: string; text?: string }[];
}

interface RawPlan {
  problem?: string;
  approach?: string;
  replan_if?: string[];
  steps?: { id?: string; file?: string; change?: string; check?: string }[];
}

function safeRead(file: string, maxChars: number): string {
  if (!existsSync(file)) return "";
  try {
    const raw = readFileSync(file, "utf8").trim();
    return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars)}\n[truncado]`;
  } catch {
    return "";
  }
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function formatPlanJson(plan: RawPlan | null): string[] {
  if (!plan) return [];
  const lines: string[] = [];
  if (plan.problem) lines.push(`Problema: ${plan.problem}`);
  if (plan.approach) lines.push(`Abordagem: ${plan.approach}`);
  if (Array.isArray(plan.steps) && plan.steps.length > 0) {
    const steps = plan.steps.map((s) => `- ${s.id ?? "?"} (${s.file ?? "?"}): ${s.change ?? ""}`).join("\n");
    lines.push(`Etapas:\n${steps}`);
  }
  return lines;
}

function summarizePlan(taskDir: string | undefined, prTitle: string, prBody: string | undefined): string {
  const parts: string[] = [`Título da PR: ${prTitle}`];
  if (prBody?.trim()) parts.push(`Descrição da PR:\n${prBody.trim().slice(0, 1200)}`);
  if (!taskDir) return parts.join("\n\n");
  parts.push(...formatPlanJson(readJson<RawPlan>(join(taskDir, "implementation-plan.json"))));
  const brief = safeRead(join(taskDir, "brief.md"), 2000);
  if (brief) parts.push(`Brief da tarefa:\n${brief}`);
  return parts.join("\n\n");
}

function readInstructions(projectPath: string | undefined): { file: string; excerpt: string }[] {
  if (!projectPath) return [];
  const out: { file: string; excerpt: string }[] = [];
  for (const name of ["AGENTS.md", "VISION.md"]) {
    const excerpt = safeRead(join(projectPath, name), 1500);
    if (excerpt) out.push({ file: name, excerpt });
  }
  return out;
}

function toPriorSummary(r: ReturnType<typeof listPriorReviews>[number]): PriorReviewSummary {
  return {
    head_sha: r.reviewed_sha,
    verdict: r.verdict,
    blocking_findings: r.findings
      .filter((f) => f.blocking)
      .map((f) => ({ ref: `${f.file}:${f.line}`, file: f.file, line: f.line, cause: f.cause })),
    ...(r.prior_finding_resolutions ? { prior_finding_resolutions: r.prior_finding_resolutions } : {}),
  };
}

export function hydrateReviewRequest(input: HydrateReviewInput): ReviewRequest {
  const ticket = input.taskDir ? readJson<RawTicket>(join(input.taskDir, "ticket.json")) : null;
  const formal = (ticket?.acceptance ?? [])
    .filter((c): c is { id: string; text: string } => typeof c.id === "string" && typeof c.text === "string")
    .map((c) => `${c.id}: ${c.text}`);
  const briefGoal = ticket?.objective ?? (input.prTitle.trim() || "entrega descrita na PR");
  const acceptance = formal.length > 0 ? formal : [`BRIEF-1: entregar e validar ${briefGoal}`];
  return {
    repo: `${input.pr.owner}/${input.pr.name}`,
    pr_url: input.prUrl,
    issue_url: ticket?.origin?.source ?? "(não informado)",
    implementation_plan: summarizePlan(input.taskDir, input.prTitle, input.prBody),
    acceptance,
    base_sha: input.baseSha,
    head_sha: input.headSha,
    diff: input.diff,
    ci_status: input.ciStatus ?? "(não consultado pelo hook)",
    prior_reviews: listPriorReviews(input.stateDir, input.pr, input.headSha).map(toPriorSummary),
    project_instructions: readInstructions(input.projectPath),
  };
}
