import { readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { TaskRecord } from "../shared/contract.ts";
import {
  evaluateUiDeliveryGate,
  hasUnreadableRequiredDoc,
  readDeliveryDocs,
  readUiGateEvidence,
  type DeliveryDocs,
  type UiDeliveryResult,
} from "../shared/delivery-docs.ts";
import {
  requestIntegration,
  type IntegrationResult,
  type MergeGithub,
  type IntegrationStore,
} from "../shared/merge-gate.ts";
import type { FixAction } from "./fix-loop.ts";
import {
  classifyRisk,
  defaultMergePolicy,
  resolveMergePolicy,
  type ChangedFile,
  type MergePolicy,
  type MergePolicyStore,
  type ReviewAssessment,
  type RiskLevel,
  type TicketFacts,
} from "../shared/merge-policy.ts";
import { assertPlanAuthorization, type Plan, type PlanItem, type PlanStore, type ScopeBinding } from "./plans.ts";
import { scopeStep } from "./scope.ts";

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

interface PrApprovalTarget {
  task: TaskRecord;
  source: string;
  pr: { owner: string; name: string; number: number };
  head: string;
  assessment: ReviewAssessment | null;
  policyStore: MergePolicyStore;
  integrations: IntegrationStore;
  planStore: PlanStore;
  github: MergeGithub;
  reviewNoticed: Set<string>;
}

interface PrApprovalHooks {
  requestScope: (
    planId: string,
    item: PlanItem,
    binding: ScopeBinding,
    docs: DeliveryDocs,
    uiGate: UiDeliveryResult,
  ) => void;
  onBlocked: (planId: string, item: PlanItem, reason: string) => void;
  onMergeEligible: (taskId: string, headSha: string) => void;
  askWorkerToFixMerge: (route: Extract<IntegrationRoute, { kind: "ask_worker" }>) => Promise<boolean>;
  emitReviewApproved: (route: Extract<IntegrationRoute, { kind: "ask_user" }>) => void;
}

function prGateBlocker(task: TaskRecord, docs: DeliveryDocs, uiGate: UiDeliveryResult): string | null {
  if (task.verification?.verdict === "rejected")
    return `verificação reprovada (rejected): ${task.verification.reason || "sem razão"}`;
  if (task.verification?.verdict === "unverified")
    return `verificação não concluída (unverified): ${task.verification.reason || "sem razão"}`;
  const unreadable = hasUnreadableRequiredDoc(docs);
  if (unreadable) return `unverified: ${unreadable}`;
  if (uiGate.status === "rejected" || uiGate.status === "unverified") return `${uiGate.status}: ${uiGate.reason}`;
  return null;
}

function checkPlanScopeForPr(
  target: PrApprovalTarget,
  hooks: PrApprovalHooks,
  docs: DeliveryDocs,
  uiGate: UiDeliveryResult,
  preBlock: string | null,
): boolean {
  const items = target.planStore.planItemsForTask(target.task.task_id);
  if (items.length === 0) return preBlock === null;
  for (const { plan, item } of items) {
    if (preBlock) {
      hooks.onBlocked(plan, item, preBlock);
      return false;
    }
    const binding: ScopeBinding = {
      task_id: target.task.task_id,
      artifact: target.source,
      head_sha: target.head,
      docs_fingerprint: docs.docs_fingerprint,
    };
    const step = scopeStep(
      item.scope,
      target.task.verification ?? { verdict: "approved", reason: "CI e review aprovados" },
      { ...binding, unreadable_doc_reason: null },
    );
    if (step.action === "block") {
      hooks.onBlocked(plan, item, step.reason);
      return false;
    }
    if (step.action === "request") {
      hooks.requestScope(plan, item, binding, docs, uiGate);
      return false;
    }
    if (step.action === "wait") return false;
  }
  return true;
}

// keep: toda entrega direct-pr passa pelos mesmos gates de evidência determinística, VISION/PRODUCT/DESIGN, UI e escopo antes do merge (#309).
export async function approvePrDelivery(target: PrApprovalTarget, hooks: PrApprovalHooks): Promise<void> {
  const repo = `${target.pr.owner}/${target.pr.name}`;
  const snap = await target.github.snapshot(repo, target.pr.number);
  const changed = snap.pr?.files.map((f) => f.path) ?? [];
  const docs = readDeliveryDocs(target.task.project_path, changed);
  const uiGate = evaluateUiDeliveryGate({
    uiPaths: docs.ui_paths,
    docs,
    evidence: readUiGateEvidence(target.task.task_dir),
  });
  const preBlock = prGateBlocker(target.task, docs, uiGate);
  if (!checkPlanScopeForPr(target, hooks, docs, uiGate, preBlock)) return;

  const ticket = ticketFacts(target.task);
  const cachedGithub: MergeGithub = { ...target.github, snapshot: () => Promise.resolve(snap) };
  const result = await requestIntegration(
    {
      repo,
      number: target.pr.number,
      expected_head_sha: target.head,
      policy: repoPolicyFor(target.policyStore, repo, target.task.task_id, ticket.auto_merge, target.task.max_risk),
      ticket,
      review: { head_sha: target.head, approved: true, assessment: target.assessment },
    },
    { github: cachedGithub, store: target.integrations },
  );
  const route = integrationRoute(result);
  if (route.kind === "merge_requested") {
    hooks.onMergeEligible(target.task.task_id, target.head);
    return;
  }
  const key = `${target.task.task_id}@${target.head}`;
  if (target.reviewNoticed.has(key)) return;
  target.reviewNoticed.add(key);
  if (route.kind === "ask_worker") {
    await hooks.askWorkerToFixMerge(route);
    return;
  }
  if (route.kind === "ask_user") hooks.emitReviewApproved(route);
}
