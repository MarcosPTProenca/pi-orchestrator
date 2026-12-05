import { readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { TaskRecord } from "../shared/contract.ts";
import type { IntegrationResult } from "../shared/merge-gate.ts";
import type { FixAction } from "./fix-loop.ts";
import {
  classifyRisk,
  defaultMergePolicy,
  resolveMergePolicy,
  type ChangedFile,
  type MergePolicy,
  type MergePolicyStore,
  type RiskLevel,
  type TicketFacts,
} from "../shared/merge-policy.ts";
import { assertPlanAuthorization, type Plan } from "./plans.ts";

export type DeliveryName =
  | "plan_ready"
  | "pr_open"
  | "review_pending"
  | "changes_required"
  | "merge_eligible"
  | "merged"
  | "blocked"
  | "cancelled";

export interface DeliveryEvent {
  name: DeliveryName;
  task_id: string;
  head_sha?: string;
  pr?: string;
  reason?: string;
}

export function deliveryFromFix(action: FixAction, taskId: string): DeliveryEvent | null {
  switch (action.kind) {
    case "request_review":
      return { name: "review_pending", task_id: taskId, head_sha: action.head_sha };
    case "send_findings":
    case "send_ci_fix":
      return { name: "changes_required", task_id: taskId, head_sha: action.head_sha };
    case "ci_infra":
      return null;
    case "approved":
      return { name: "merge_eligible", task_id: taskId, head_sha: action.head_sha };
    case "blocked":
      return { name: "blocked", task_id: taskId, reason: action.reason };
    case "none":
      return null;
  }
}

export function repoPolicyFor(
  store: MergePolicyStore,
  repo: string,
  taskId: string,
  autoMerge?: boolean,
  maxRisk?: "L0" | "L1" | "L2" | "L3",
): MergePolicy | null {
  const base = store.load(repo, null) ?? store.save(defaultMergePolicy(repo));
  const ticket =
    autoMerge === undefined
      ? null
      : {
          ...defaultMergePolicy(repo, taskId),
          auto_merge: autoMerge,
          authorization: {
            granted_by: autoMerge ? ("user" as const) : null,
            ticket_id: autoMerge ? taskId : null,
            ...(autoMerge && maxRisk !== undefined ? { max_risk: maxRisk } : {}),
          },
        };
  return resolveMergePolicy(base, taskId, ticket);
}

export function ticketFor(taskId: string): TicketFacts {
  return { id: taskId, state: "running", branch: null, allowed_paths: [] };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function safeRelativePath(file: unknown): string | null {
  if (typeof file !== "string" || file.trim() === "" || isAbsolute(file)) return null;
  const path = normalize(file.trim());
  return path === "." || path === ".." || path.startsWith("../") ? null : path;
}

function pathsOfStep(step: unknown): string[] {
  if (!isObject(step) || !("files" in step) || !Array.isArray(step.files)) return [];
  return step.files.map(safeRelativePath).filter((p): p is string => p !== null);
}

function allowedPathsOf(t: TaskRecord): string[] {
  try {
    const plan: unknown = JSON.parse(readFileSync(join(t.task_dir, "implementation-plan.json"), "utf8"));
    if (!(
      isObject(plan) &&
      "task_id" in plan &&
      plan.task_id === t.task_id &&
      "steps" in plan &&
      Array.isArray(plan.steps)
    )) {
      return [];
    }
    return [...new Set(plan.steps.flatMap(pathsOfStep))];
  } catch {
    return [];
  }
}

export function ticketFacts(t: TaskRecord): TicketFacts {
  const state: TicketFacts["state"] = t.status === "cancelled" ? "cancelled" : t.status === "done" ? "done" : "running";
  // keep: auto_merge vem do estado gravado pelo orquestrador, nunca de ticket.json editável pelo worker (issue #308).
  const auto_merge = t.auto_merge;
  return {
    id: t.task_id,
    state,
    branch: t.branch ?? null,
    allowed_paths: allowedPathsOf(t),
    ...(auto_merge === undefined ? {} : { auto_merge }),
  };
}

const WORKER_FIXABLE = new Set(["draft", "pr_without_issue"]);

export type IntegrationRoute =
  | { kind: "merge_requested" }
  | { kind: "ask_worker"; reasons: string[] }
  | { kind: "ask_user"; reasons: string[]; manual: boolean };

export function integrationRoute(result: IntegrationResult): IntegrationRoute {
  if (result.decision === "merge_requested" || result.decision === "already_requested")
    return { kind: "merge_requested" };
  const reasons = result.reasons.map((r) => r.message);
  const fixable = result.reasons.length > 0 && result.reasons.every((r) => WORKER_FIXABLE.has(r.code));
  if (result.decision === "blocked" && fixable) return { kind: "ask_worker", reasons };
  return { kind: "ask_user", reasons, manual: result.decision === "manual_approval" };
}

const RISK_ORDER: readonly RiskLevel[] = ["L0", "L1", "L2", "L3"];

interface DirectPushAuthInput {
  plan: Plan;
  item_id: string;
  diff: ChangedFile[] | null;
  branch: string | null;
  head_sha: string | null;
  remote_sha: string | null;
  protected_paths?: string[];
  minimum_risk?: RiskLevel;
}

interface DirectPushAuthResult {
  decision: "eligible" | "manual_approval" | "blocked";
  scope: "branch_published_only";
  requires_pr: false;
  merged_into_base: false;
  risk: RiskLevel | null;
  reasons: string[];
}

function directPushResult(
  decision: DirectPushAuthResult["decision"],
  risk: RiskLevel | null,
  reasons: string[],
): DirectPushAuthResult {
  return { decision, scope: "branch_published_only", requires_pr: false, merged_into_base: false, risk, reasons };
}

function directPushBlockers(input: DirectPushAuthInput): string[] {
  try {
    assertPlanAuthorization(input.plan);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  const reasons: string[] = [];
  if (input.plan.state !== "approved") reasons.push(`plano está ${input.plan.state}, não approved`);
  if (!input.plan.items.some((i) => i.id === input.item_id)) reasons.push(`item ${input.item_id} não existe no plano`);
  if (!input.branch || input.branch.trim() === "" || input.branch === "HEAD")
    reasons.push("branch inválida ou ausente para direct-push");
  if (!input.head_sha || !input.remote_sha || input.remote_sha !== input.head_sha)
    reasons.push("SHA publicado na branch remota não confere com head_sha");
  if (!input.diff || input.diff.length === 0) reasons.push("diff vazio ou indisponível");
  return reasons;
}

function directPushApprovalReasons(plan: Plan, itemId: string, risk: RiskLevel): string[] {
  const out: string[] = [];
  if (plan.operations?.integrate === false) out.push("integração desabilitada por operations.integrate");
  if (plan.operations?.items && !plan.operations.items.includes(itemId)) out.push("item fora da lista autorizada");
  if (plan.authorization && !plan.authorization.item_ids.includes(itemId))
    out.push("item fora da autorização do plano");
  const platforms = plan.authorization?.integration_platforms ?? plan.operations?.integration_platforms;
  if (platforms && !platforms.includes("direct_push")) out.push("plataforma direct_push não autorizada no plano");
  if (!platforms && !plan.auto_merge) out.push("sem autorização explícita para integração direct-push");
  if (risk === "L3") out.push("risco L3 exige aprovação humana");
  if (plan.max_risk && RISK_ORDER.indexOf(risk) > RISK_ORDER.indexOf(plan.max_risk))
    out.push(`risco ${risk} acima do teto autorizado ${plan.max_risk}`);
  return out;
}

// keep: direct-push tem critérios próprios (issue #308), sem exigir PR GitHub e sem confundir publicação da branch com merge na base.
export function evaluateDirectPushAuthorization(input: DirectPushAuthInput): DirectPushAuthResult {
  const blockers = directPushBlockers(input);
  if (blockers.length > 0) return directPushResult("blocked", null, blockers);
  const { risk, reasons } = classifyRisk(input.diff!, {
    protected_paths: input.protected_paths ?? [],
    minimum_risk: input.minimum_risk ?? "L0",
  });
  const manual = directPushApprovalReasons(input.plan, input.item_id, risk);
  if (manual.length > 0) return directPushResult("manual_approval", risk, [...manual, ...reasons]);
  return directPushResult("eligible", risk, reasons);
}
