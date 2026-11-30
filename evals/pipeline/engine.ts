import { join } from "node:path";
import { FakeHerdr } from "../../test/fakes.ts";
import { deliveryFromFix, type DeliveryEvent } from "../../src/orchestrator/delivery.ts";
import { classifyCiFailure } from "../../src/orchestrator/pr-watch.ts";
import { FixLoopStore, type FixAction, type FixEvent } from "../../src/orchestrator/fix-loop.ts";
import { PlanStore } from "../../src/orchestrator/plans.ts";
import { IntegrationStore, requestIntegration, type IntegrationResult } from "../../src/shared/merge-gate.ts";
import {
  defaultMergePolicy,
  type ChangedFile,
  type MergePolicy,
  type TicketFacts,
} from "../../src/shared/merge-policy.ts";
import { summarizeTurns, type TurnRecord } from "../../src/shared/usage.ts";
import { ReviewCoordinator, type ReviewRequest, type ReviewResult } from "../../src/shared/review.ts";
import { reviewAssessment } from "../../src/orchestrator/review-verdict.ts";
import type { ReviewAssessment } from "../../src/shared/merge-policy.ts";
import { BRANCH, FakeGithub, PR_NUMBER, PR_URL, REPO, REVIEWER, sha } from "./fakes.ts";

export const TASK = "t-0148a001";
const TICKET_ID = "t-148";
const PLAN_ID = "plano-148";
export const WORKER = "w1:p2";
const CLOCK = "2026-11-23T12:00:00.000Z";
const ALLOWED = ["docs/", "src/", "test/"];
const MAX_STEPS = 40;
const MAX_TICKS = 3;
const DELEGATE = {
  project_path: "/fake/projeto",
  request: "implementar item do plano",
  objective: "objetivo simulado",
  mode: "direct-pr" as const,
};

type CiConclusion = "SUCCESS" | "FAILURE" | "TIMED_OUT";
type Verdict = "approve" | "request_changes" | "reject" | "unverified";
interface ReviewScript {
  verdict: Verdict;
  blocking: number;
}
type Terminal = "merged" | "merge_unconfirmed" | "blocked" | "manual_approval" | "stalled";

export interface Scenario {
  id: string;
  title: string;
  expectMerge: boolean;
  files: ChangedFile[];
  ci: CiConclusion[];
  reviews: ReviewScript[];
  fixFiles?: ChangedFile[][];
  allowedPaths?: string[];
  policy?: MergePolicy | null;
  maxAttempts?: number;
  ciFailureLogs?: (string | null)[];
  mergeDelayTicks?: number;
  duplicateEvent?: boolean;
  failMerge?: boolean;
  raceHeadOnMerge?: boolean;
  withPlan?: boolean;
}

export interface RunResult {
  id: string;
  expect_merge: boolean;
  terminal: Terminal;
  reason: string | null;
  transitions: string[];
  heads: string[];
  reviews: { head: string; verdict: string }[];
  ci: { head: string; conclusion: CiConclusion }[];
  rework: number;
  fix_attempts: number;
  prompt_targets: string[];
  redeliveries: string[];
  integrations: { decision: string; codes: string[] }[];
  advanced_at_tick: number | null;
  ready_per_tick: string[][];
  turns: TurnRecord[];
  github: FakeGithub;
  stateDir: string;
}

const SIMULATED_COST_PER_ROLE = {
  planner: { model: "openai-codex/gpt-6.1-sol", tokens: 30_000, cost: 0.12, ms: 90_000 },
  implementer: { model: "claude-bridge/claude-haiku-5-5", tokens: 80_000, cost: 0.3, ms: 240_000 },
  reviewer: { model: "openai-codex/gpt-6.1-sol", tokens: 20_000, cost: 0.05, ms: 40_000 },
};

type Role = keyof typeof SIMULATED_COST_PER_ROLE;

function roleTurn(role: Role): TurnRecord {
  const c = SIMULATED_COST_PER_ROLE[role];
  return {
    trigger: "automatico",
    provider: "simulado",
    model: c.model,
    durationMs: c.ms,
    ok: true,
    totalTokens: c.tokens,
    cost: c.cost,
  };
}

export function openStores(stateDir: string, maxAttempts: number) {
  return {
    fix: new FixLoopStore(join(stateDir, "fix-loop.json"), { maxAttempts, now: () => CLOCK }),
    integ: new IntegrationStore(join(stateDir, "integration")),
    plans: new PlanStore(join(stateDir, "plans"), () => CLOCK),
  };
}

export function authorizedPolicy(): MergePolicy {
  return {
    ...defaultMergePolicy(REPO, TICKET_ID),
    auto_merge: true,
    authorization: { granted_by: "user", ticket_id: TICKET_ID },
  };
}

export function ticketFacts(allowed: string[] = ALLOWED): TicketFacts {
  return { id: TICKET_ID, state: "running", branch: BRANCH, allowed_paths: allowed };
}

const APPROVED_ASSESSMENT: ReviewAssessment = {
  level: "L0",
  category: "revisão simulada",
  reason: "parecer de fixture do harness",
  confidence: "high",
  requires_human_judgment: false,
  scope_drift: false,
};

export function integrationParams(
  head: string,
  policy: MergePolicy | null = authorizedPolicy(),
  allowed?: string[],
  assessment: ReviewAssessment | null = APPROVED_ASSESSMENT,
) {
  return {
    repo: REPO,
    number: PR_NUMBER,
    expected_head_sha: head,
    policy,
    ticket: ticketFacts(allowed),
    reviewer: null,
    review: { head_sha: head, approved: true, assessment },
  };
}

function reviewRequest(head: string): ReviewRequest {
  return {
    repo: REPO,
    pr_url: PR_URL,
    issue_url: `https://github.com/${REPO}/issues/148`,
    implementation_plan: "plano simulado",
    acceptance: ["AC-1: o defeito reproduzido pelo teste deixa de ocorrer"],
    base_sha: sha(0),
    head_sha: head,
    diff: "diff simulado",
    ci_status: "test: SUCCESS",
    prior_reviews: [],
    project_instructions: [],
  };
}

function reviewJson(head: string, s: ReviewScript): string {
  return JSON.stringify({
    schema_version: 2,
    verdict: s.verdict,
    reviewed_sha: head,
    risk_assessment: {
      level: "L0",
      category: "revisão simulada",
      reason: "parecer de fixture do harness",
      evidence: ["test/pipeline.test.ts:1"],
      confidence: "high",
    },
    requires_human_judgment: false,
    scope_drift: false,
    criteria: [{ id: "AC-1", status: s.verdict === "approve" ? "pass" : "fail", evidence: "test/pipeline.test.ts:1" }],
    findings: Array.from({ length: s.blocking }, (_, i) => ({
      file: "src/orchestrator/fix-loop.ts",
      line: i + 1,
      cause: "defeito real simulado",
      blocking: true,
    })),
    suggestions: [],
  });
}

function at<T>(list: T[], i: number): T {
  return list[Math.min(i, list.length - 1)];
}

const label = (h: string): string => h.slice(-4);

function eventLabel(ev: DeliveryEvent): string {
  return `${ev.name}@${label(ev.head_sha ?? "")}`;
}

function openPlan(plans: PlanStore): void {
  plans.create(PLAN_ID, "Plano de teste do pipeline", [
    { title: "item A", delegate: DELEGATE },
    { title: "item B", depends_on: ["1"], delegate: DELEGATE },
  ]);
  plans.act(PLAN_ID, "approve");
  plans.launched(PLAN_ID, "1", TASK);
}

function readyNames(plans: PlanStore, withPlan: boolean): string[] {
  if (!withPlan) return [];
  return plans.ready(plans.show(PLAN_ID)).map((i) => i.id);
}

type Stores = ReturnType<typeof openStores>;
type Flow = "continue" | "stop";

interface Loop {
  sc: Scenario;
  stateDir: string;
  stores: Stores;
  github: FakeGithub;
  herdr: FakeHerdr;
  policy: Parameters<typeof integrationParams>[1];
  allowed: string[];
  reviewer: ReviewCoordinator;
  io: { raw: string };
  turns: TurnRecord[];
  transitions: string[];
  reviews: RunResult["reviews"];
  assessment: ReviewAssessment | null;
  ci: RunResult["ci"];
  integrations: RunResult["integrations"];
  redeliveries: string[];
  readyPerTick: string[][];
  heads: string[];
  head: string;
  fixes: number;
  ciRound: number;
  reviewRound: number;
  advancedAt: number | null;
  terminal: Terminal;
  reason: string | null;
  action: FixAction;
}

function startLoop(sc: Scenario, stateDir: string): Loop {
  const github = new FakeGithub(sha(1), sc.files);
  github.mergeDelayTicks = sc.mergeDelayTicks ?? 1;
  github.failNextMerge = sc.failMerge ?? false;
  const stores = openStores(stateDir, sc.maxAttempts ?? 2);
  const io = { raw: "" };
  const reviewer = new ReviewCoordinator({ runner: () => io.raw, timeoutMs: 60_000, newRunId: () => "review-sim" });
  if (sc.withPlan) openPlan(stores.plans);
  const l: Loop = {
    sc,
    stateDir,
    stores,
    github,
    herdr: new FakeHerdr(),
    policy: sc.policy === undefined ? authorizedPolicy() : sc.policy,
    allowed: sc.allowedPaths ?? ALLOWED,
    reviewer,
    io,
    turns: [roleTurn("planner"), roleTurn("implementer")],
    transitions: [],
    reviews: [],
    assessment: null,
    ci: [],
    integrations: [],
    redeliveries: [],
    readyPerTick: [],
    heads: [sha(1)],
    head: sha(1),
    fixes: 0,
    ciRound: 0,
    reviewRound: 0,
    advancedAt: null,
    terminal: "stalled",
    reason: "sem ação pendente",
    action: { kind: "none" },
  };
  stores.plans.recordDelivery({ name: "pr_open", task_id: TASK, pr: PR_URL, head_sha: l.head });
  l.transitions.push(`pr_open@${label(l.head)}`);
  l.action = stores.fix.apply(TASK, { type: "head", head_sha: l.head }).action;
  return l;
}

function stop(l: Loop, terminal: Terminal, reason: string | null): Flow {
  l.terminal = terminal;
  l.reason = reason;
  return "stop";
}

function ciFailureAction(l: Loop, idx: number): FixAction {
  const log = l.sc.ciFailureLogs?.[idx] ?? "AssertionError: test failed";
  const classification = classifyCiFailure(log);
  if (classification.kind === "code")
    return l.stores.fix.apply(TASK, { type: "ci_red", head_sha: l.head, checks: ["test"] }).action;
  return l.stores.fix.apply(TASK, {
    type: "ci_infra",
    head_sha: l.head,
    checks: ["test"],
    reason: classification.reason,
  }).action;
}

async function handleCi(l: Loop): Promise<Flow> {
  const idx = l.ciRound++;
  const conclusion = at(l.sc.ci, idx);
  l.ci.push({ head: l.head, conclusion });
  l.github.setCheck({ name: "test", app_slug: "github-actions", head_sha: l.head, status: "COMPLETED", conclusion });
  if (conclusion !== "SUCCESS") {
    l.action = ciFailureAction(l, idx);
    return "continue";
  }
  return handleReview(l);
}

async function handleReview(l: Loop): Promise<Flow> {
  const script = at(l.sc.reviews, l.reviewRound++);
  l.turns.push(roleTurn("reviewer"));
  l.io.raw = reviewJson(l.head, script);
  const result: ReviewResult = await l.reviewer.request(reviewRequest(l.head));
  l.assessment = reviewAssessment(result);
  l.reviews.push({ head: l.head, verdict: result.verdict });
  if (result.verdict !== "unverified") {
    l.github.setCheck({
      name: REVIEWER.check_name,
      app_slug: REVIEWER.app_slug,
      head_sha: l.head,
      status: "COMPLETED",
      conclusion: result.verdict === "approve" ? "SUCCESS" : "FAILURE",
    });
  }
  const event: FixEvent = {
    type: "review",
    head_sha: l.head,
    verdict: result.verdict,
    blocking: result.findings.filter((f) => f.blocking).length,
  };
  l.action = l.stores.fix.apply(TASK, event).action;
  if (l.sc.duplicateEvent) l.redeliveries.push(l.stores.fix.apply(TASK, event).action.kind);
  return "continue";
}

async function handleFix(l: Loop, kind: "send_findings" | "send_ci_fix"): Promise<Flow> {
  l.fixes++;
  l.turns.push(roleTurn("implementer"));
  await l.herdr.prompt(WORKER, kind === "send_findings" ? "corrija os achados bloqueantes" : "corrija a falha de CI");
  l.head = sha(l.fixes + 1);
  l.heads.push(l.head);
  l.github.pushHead(l.head, at(l.sc.fixFiles ?? [l.sc.files], l.fixes - 1));
  l.action = l.stores.fix.apply(TASK, { type: "head", head_sha: l.head }).action;
  return "continue";
}

async function awaitMerge(l: Loop): Promise<void> {
  for (let tick = 1; tick <= MAX_TICKS && l.advancedAt === null; tick++) {
    l.github.tick();
    const snap = await l.github.snapshot();
    if (snap.pr?.state === "MERGED") {
      l.stores.plans.recordDelivery({ name: "merged", task_id: TASK, pr: PR_URL });
      l.stores.plans.markMerged(TASK);
      l.advancedAt = tick;
      l.transitions.push(`merged@${label(l.head)}`);
    }
    l.readyPerTick.push(readyNames(l.stores.plans, l.sc.withPlan === true));
  }
}

async function handleApproved(l: Loop): Promise<Flow> {
  if (l.sc.raceHeadOnMerge) l.github.raceHeadOnMerge = sha(99);
  const params = integrationParams(l.head, l.policy, l.allowed, l.assessment);
  const first = await requestIntegration(params, { github: l.github, store: l.stores.integ });
  l.integrations.push(summarize(first));
  if (l.sc.duplicateEvent) {
    l.integrations.push(summarize(await requestIntegration(params, { github: l.github, store: l.stores.integ })));
  }
  if (first.decision !== "merge_requested") {
    const terminal: Terminal = first.decision === "manual_approval" ? "manual_approval" : "blocked";
    return stop(l, terminal, first.reasons.map((r) => r.message).join("; ") || first.decision);
  }
  await awaitMerge(l);
  if (l.advancedAt === null) return stop(l, "merge_unconfirmed", "pedido de auto-merge sem confirmação do GitHub");
  return stop(l, "merged", null);
}

async function dispatch(l: Loop): Promise<Flow> {
  const a = l.action;
  if (a.kind === "ci_infra") return stop(l, "stalled", `${a.kind}: ${a.reason}`);
  if (a.kind === "none") return stop(l, "stalled", "revisão sem veredito conclusivo: nenhuma ação, nada avança");
  if (a.kind === "blocked") return stop(l, "blocked", a.reason);
  if (a.kind === "request_review") return handleCi(l);
  if (a.kind === "send_findings" || a.kind === "send_ci_fix") return handleFix(l, a.kind);
  if (a.kind === "approved") return handleApproved(l);
  return "continue";
}

function resultOf(l: Loop): RunResult {
  return {
    id: l.sc.id,
    expect_merge: l.sc.expectMerge,
    terminal: l.terminal,
    reason: l.reason,
    transitions: l.transitions,
    heads: l.heads,
    reviews: l.reviews,
    ci: l.ci,
    rework: l.fixes,
    fix_attempts: l.stores.fix.get(TASK)?.attempts ?? 0,
    prompt_targets: l.herdr.opsOf("prompt").map((c) => (c.args as { target: string }).target),
    redeliveries: l.redeliveries,
    integrations: l.integrations,
    advanced_at_tick: l.advancedAt,
    ready_per_tick: l.readyPerTick,
    turns: l.turns,
    github: l.github,
    stateDir: l.stateDir,
  };
}

export async function runDelivery(sc: Scenario, stateDir: string): Promise<RunResult> {
  const l = startLoop(sc, stateDir);
  for (let step = 0; step < MAX_STEPS; step++) {
    const ev = deliveryFromFix(l.action, TASK);
    if (ev) {
      l.stores.plans.recordDelivery(ev);
      l.transitions.push(eventLabel(ev));
    }
    if ((await dispatch(l)) === "stop") break;
  }
  return resultOf(l);
}

function summarize(r: IntegrationResult): { decision: string; codes: string[] } {
  return { decision: r.decision, codes: r.reasons.map((x) => x.code) };
}

export function aggregate(results: RunResult[]) {
  const withReview = results.filter((r) => r.reviews.length > 0);
  const all = summarizeTurns(results.flatMap((r) => r.turns));
  return {
    scenarios: results.length,
    merged: results.filter((r) => r.terminal === "merged").length,
    improper_merges: results.filter((r) => r.terminal === "merged" && !r.expect_merge).length,
    missed_merges: results.filter((r) => r.terminal !== "merged" && r.expect_merge).length,
    first_review_approval: {
      approved: withReview.filter((r) => r.reviews[0].verdict === "approve").length,
      of: withReview.length,
    },
    rework_cycles: results.reduce((s, r) => s + r.rework, 0),
    human_stops: results.filter((r) => r.terminal !== "merged").length,
    llm_turns: all.turns,
    cost_simulated: all.cost,
    duration_ms_simulated: all.duration_ms_total,
    tokens_simulated: results.flatMap((r) => r.turns).reduce((s, t) => s + t.totalTokens, 0),
  };
}
