import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FixLoopStore } from "../src/orchestrator/fix-loop.ts";
import { PlanDagRunner } from "../src/orchestrator/plan-dag-runner.ts";
import { PlanFailureWatch } from "../src/orchestrator/plan-failures.ts";
import {
  PlanStore,
  dependencyHandoffNotes,
  effectiveRecoveryBudget,
  type ItemInput,
} from "../src/orchestrator/plans.ts";
import { EVENT_POLICY, wakesLlm } from "../src/policy/event-policy.ts";
import type { TaskRecord } from "../src/shared/contract.ts";
import { Store } from "../src/shared/store.ts";
import type { DelegateInput } from "../src/shared/task.ts";
import type { TrackerCloser, TrackerTarget } from "../src/shared/tracker-close.ts";
import type { LeaseFacts } from "../src/shared/worktrees.ts";
import { seedTaskRecord } from "./durable-fixtures.ts";

const SHA_A = "1".repeat(40);
const SHA_B = "2".repeat(40);
const GH_SOURCE = "https://github.com/MarcosPTProenca/pi-orchestrator/issues/311";
const PLANE_SOURCE = "https://app.plane.so/ws/projects/p1/issues/i-2";
const PR_URL = "https://github.com/MarcosPTProenca/pi-orchestrator/pull/888";

function createLoopHarness(
  dir: string,
  opts?: {
    worktreeState?: (task: TaskRecord) => LeaseFacts | null;
    closeWorker?: (taskId: string) => Promise<{ closed: boolean; reason: string | null }>;
    trackerCloser?: TrackerCloser;
    prMerged?: () => boolean;
    prUrls?: Record<string, string | null>;
  },
) {
  const proj = join(dir, "repo");
  mkdirSync(join(proj, ".git"), { recursive: true });
  const planStore = new PlanStore(join(dir, "plans"), () => "2026-12-06T00:00:00.000Z");
  const store = new Store(join(dir, "state.json"));
  const delegated: DelegateInput[] = [];
  const closedWorkers: string[] = [];
  const closedTargets: TrackerTarget[] = [];
  const events: { kind: string; content: string }[] = [];
  let seq = 1;

  const runner = new PlanDagRunner({
    maxActive: 4,
    orphanLaunchMs: 120_000,
    planStore,
    planFailures: new PlanFailureWatch(),
    ownsProject: () => true,
    ownsTask: () => true,
    ownedTasks: () => Object.values(store.load().tasks),
    activeCount: () => Object.values(store.load().tasks).filter((t) => t.status === "running").length,
    getTask: (taskId) => store.load().tasks[taskId],
    delegate: (input) => {
      delegated.push(input);
      const taskId = `t-${String(seq++).padStart(8, "0")}`;
      const taskDir = join(dir, "tasks", taskId);
      mkdirSync(taskDir, { recursive: true });
      seedTaskRecord(store, taskId, taskDir, {
        project_path: input.project_path,
        role: input.role,
        mode: input.mode,
        source: input.source ?? null,
        max_risk: input.max_risk,
        auto_merge: input.auto_merge ?? false,
        launch_key: input.launch_key ?? null,
      });
      return Promise.resolve(store.load().tasks[taskId]);
    },
    prUrlOf: (task) => opts?.prUrls?.[task.task_id] ?? null,
    reconcilePrTarget: (u) => (u ? { owner: "MarcosPTProenca", name: "pi-orchestrator", number: 888 } : null),
    isPrCheckFresh: () => false,
    markPrChecked: () => undefined,
    isPrMerged: () => Promise.resolve(opts?.prMerged?.() ?? false),
    requestScopeReview: (_t, planId, item, binding) => planStore.requestScope(planId, item.id, binding),
    visionNote: () => "",
    trackerCloser: opts?.trackerCloser ?? {
      close: (req) => {
        closedTargets.push(req.target);
        return Promise.resolve({ outcome: "closed", detail: `closed ${req.target.source}` });
      },
    },
    inspectWorktree: opts?.worktreeState,
    closeWorker:
      opts?.closeWorker ??
      ((taskId) => {
        closedWorkers.push(taskId);
        return Promise.resolve({ closed: true, reason: null });
      }),
    onEvent: (kind, content) => events.push({ kind, content }),
    onPlanFailure: (f) => {
      throw new Error(`plan failure ${f.where}: ${f.error}`);
    },
  });

  return { proj, planStore, store, runner, delegated, closedWorkers, closedTargets, events };
}

function approveLoopPlan(planStore: PlanStore, id: string, items: ItemInput[], budget = 1) {
  planStore.create(id, `Loop ${id}`, items, false);
  const created = planStore.show(id);
  return planStore.act(
    id,
    "approve",
    true,
    "L1",
    { integrate: true, publish: true, integration_platforms: ["github_pr", "direct_push"] },
    {
      policy_version: 1,
      approved_by: "marcos",
      approved_at: "2026-12-06T00:00:00.000Z",
      item_ids: created.items.map((i) => i.id),
      close_ticket_on_verified_delivery: true,
      cleanup_workers: true,
      recovery_budget: budget,
      integration_platforms: ["github_pr", "direct_push"],
    },
  );
}

test("#311 loop ponta a ponta: DAG misto (PR GitHub -> Azure/Plane + report) vai até completed sem conversa prévia", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-loop-311-"));
  try {
    let prMerged = false;
    const prUrls: Record<string, string | null> = {};
    const h = createLoopHarness(dir, {
      worktreeState: (task) => ({
        path: join(dir, "wt", task.task_id),
        head: SHA_B,
        dirty: false,
        pushed: true,
        unpushed: 0,
      }),
      prMerged: () => prMerged,
      prUrls,
    });

    const approved = approveLoopPlan(h.planStore, "p-loop", [
      {
        title: "Ticket GitHub PR",
        delegate: {
          project_path: h.proj,
          request: "resolver #311 part A",
          objective: "PR A pronta",
          mode: "direct-pr",
          source: GH_SOURCE,
        },
      },
      {
        title: "Ticket Plane Azure",
        depends_on: ["1"],
        delegate: {
          project_path: h.proj,
          request: "continuar no Azure",
          objective: "branch B pronta",
          mode: "direct-push",
          source: PLANE_SOURCE,
        },
      },
      {
        title: "Relatório independente",
        delegate: { project_path: h.proj, request: "auditar módulo", objective: "relatório", mode: "report" },
      },
    ]);

    await h.runner.reconcilePlans();
    assert.equal(h.delegated.length, 2, "lança item 1 e item 3; item 2 aguarda item 1");
    assert.equal(h.planStore.show("p-loop").items[1].status, "pending");

    const t1 = h.planStore.show("p-loop").items[0].task_id!;
    const t3 = h.planStore.show("p-loop").items[2].task_id!;

    const fixLoop = new FixLoopStore(join(dir, "fix-loop.json"), { maxAttempts: 2 });
    const budget = effectiveRecoveryBudget(approved, 2);
    assert.equal(budget, 1);
    fixLoop.apply(t1, { type: "head", head_sha: SHA_A }, budget);
    const fixAttempt = fixLoop.apply(t1, { type: "ci_red", head_sha: SHA_A, checks: ["test"] }, budget);
    assert.equal(fixAttempt.action.kind, "send_ci_fix");

    prUrls[t1] = PR_URL;
    h.planStore.recordDelivery({ name: "pr_open", task_id: t1, pr: PR_URL, head_sha: SHA_A });
    h.planStore.requestScope("p-loop", "1", { task_id: t1, artifact: PR_URL, head_sha: SHA_A });
    h.planStore.recordScope(t1, "aligned", "PR conforme spec");
    h.store.mutate((s) => {
      s.tasks[t1].verification = { verdict: "approved", reason: "PR aprovada" };
    });
    prMerged = true;

    await h.runner.reconcilePlans();
    assert.equal(h.delegated.length, 3, "item 2 lançado após merge/fechamento/limpeza do item 1");

    const afterItem1 = h.planStore.show("p-loop");
    assert.equal(afterItem1.items[0].status, "merged");
    assert.equal(afterItem1.items[0].tracker_close?.status, "closed");
    assert.ok(afterItem1.items[0].worker_cleaned_at);
    assert.deepEqual(h.closedWorkers, [t1]);
    assert.equal(h.closedTargets[0].platform, "github");

    const item2Constraints = h.delegated[2].constraints ?? [];
    assert.ok(item2Constraints.length > 0, "dependente recebe resumo compacto verificado da dependência");
    assert.match(item2Constraints[0], /Ticket GitHub PR/);
    assert.match(item2Constraints[0], /pull\/888/);
    assert.equal(item2Constraints.join("\n").includes("transcript"), false);

    const t2 = afterItem1.items[1].task_id!;
    const t2Dir = h.store.load().tasks[t2].task_dir;
    writeFileSync(
      join(t2Dir, "publish-state.json"),
      JSON.stringify({ branch: "feat/azure-b", pushed_sha: SHA_B, pr_url: null }),
    );
    h.store.mutate((s) => {
      s.tasks[t2].status = "done";
      s.tasks[t2].verification = { verdict: "approved", reason: "Azure branch OK" };
      s.tasks[t3].status = "done";
      s.tasks[t3].verification = { verdict: "not_applicable", reason: "report" };
    });

    await h.runner.reconcilePlans();
    h.planStore.recordScope(t2, "aligned", "Azure entregue");
    h.planStore.recordScope(t3, "aligned", "Relatório entregue");
    await h.runner.reconcilePlans();

    const completed = h.planStore.show("p-loop");
    assert.equal(completed.state, "completed");
    assert.equal(completed.items[1].status, "done");
    assert.equal(completed.items[1].tracker_close?.status, "closed");
    assert.ok(completed.items[1].worker_cleaned_at);
    assert.equal(completed.items[2].status, "done");
    assert.equal(completed.items[2].tracker_close?.status, "skipped_no_source");
    assert.ok(completed.items[2].worker_cleaned_at);
    assert.equal(h.closedTargets.length, 2);
    assert.equal(h.closedTargets[1].platform, "plane");
    assert.deepEqual(h.closedWorkers, [t1, t2, t3]);
    assert.equal(h.events.filter((e) => e.kind === "plan-completed").length, 1);

    // keep: novo PlanDagRunner sobre o mesmo estado em disco comprova idempotência após restart.
    const hRestart = createLoopHarness(dir, {
      worktreeState: () => ({ path: join(dir, "wt"), head: SHA_B, dirty: false, pushed: true, unpushed: 0 }),
      prMerged: () => true,
      prUrls,
    });
    hRestart.planStore.show("p-loop");
    await hRestart.runner.reconcilePlans();
    assert.equal(hRestart.delegated.length, 0);
    assert.equal(hRestart.closedTargets.length, 0);
    assert.equal(hRestart.closedWorkers.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#311 preserva worktree suja ou com commit local sem apagar código e limpa quando fica limpa", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-dirty-311-"));
  try {
    let dirty = true;
    const h = createLoopHarness(dir, {
      worktreeState: (task) => ({
        path: join(dir, "wt", task.task_id),
        head: SHA_A,
        dirty,
        pushed: !dirty,
        unpushed: dirty ? 1 : 0,
      }),
    });
    approveLoopPlan(h.planStore, "p-dirty", [
      { title: "Dirty check", delegate: { project_path: h.proj, request: "req", objective: "obj", mode: "report" } },
    ]);
    await h.runner.reconcilePlans();
    const taskId = h.planStore.show("p-dirty").items[0].task_id!;
    h.store.mutate((s) => {
      s.tasks[taskId].status = "done";
      s.tasks[taskId].verification = { verdict: "not_applicable", reason: "ok" };
    });
    await h.runner.reconcilePlans();
    h.planStore.recordScope(taskId, "aligned", "ok");
    await h.runner.reconcilePlans();

    const preserved = h.planStore.show("p-dirty");
    assert.equal(preserved.items[0].status, "done");
    assert.equal(preserved.items[0].worker_cleaned_at, null);
    assert.match(preserved.items[0].cleanup_note ?? "", /preservada/);
    assert.equal(h.closedWorkers.length, 0);

    dirty = false;
    await h.runner.reconcilePlans();
    const cleaned = h.planStore.show("p-dirty");
    assert.ok(cleaned.items[0].worker_cleaned_at);
    assert.deepEqual(h.closedWorkers, [taskId]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#311 falha de painel trocado não derruba reconciliação e mantém resto do DAG avançando", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-pane-mismatch-311-"));
  try {
    const closed: string[] = [];
    const h = createLoopHarness(dir, {
      closeWorker: (taskId) => {
        if (taskId === "t-00000001") {
          return Promise.reject(new Error(`tab tab-1 não corresponde mais à tarefa ${taskId}; nada foi fechado`));
        }
        closed.push(taskId);
        return Promise.resolve({ closed: true, reason: null });
      },
    });
    approveLoopPlan(h.planStore, "p-pane", [
      { title: "Pane trocada", delegate: { project_path: h.proj, request: "r1", objective: "o1", mode: "report" } },
      { title: "Pane normal", delegate: { project_path: h.proj, request: "r2", objective: "o2", mode: "report" } },
    ]);
    await h.runner.reconcilePlans();
    h.store.mutate((s) => {
      s.tasks["t-00000001"].status = "done";
      s.tasks["t-00000001"].verification = { verdict: "not_applicable", reason: "ok" };
      s.tasks["t-00000002"].status = "done";
      s.tasks["t-00000002"].verification = { verdict: "not_applicable", reason: "ok" };
    });
    await h.runner.reconcilePlans();
    h.planStore.recordScope("t-00000001", "aligned", "ok");
    h.planStore.recordScope("t-00000002", "aligned", "ok");
    await h.runner.reconcilePlans();

    const plan = h.planStore.show("p-pane");
    assert.equal(plan.items[0].worker_cleaned_at, null);
    assert.match(plan.items[0].cleanup_note ?? "", /não corresponde mais/);
    assert.ok(plan.items[1].worker_cleaned_at);
    assert.deepEqual(closed, ["t-00000002"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#311 bloqueio isola dependentes enquanto ramo independente conclui, e plano pausado ou cancelado não avança", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-isolate-311-"));
  try {
    const h = createLoopHarness(dir);
    approveLoopPlan(h.planStore, "p-iso", [
      { title: "Base falha", delegate: { project_path: h.proj, request: "r1", objective: "o1", mode: "report" } },
      {
        title: "Dependente",
        depends_on: ["1"],
        delegate: { project_path: h.proj, request: "r2", objective: "o2", mode: "report" },
      },
      { title: "Independente", delegate: { project_path: h.proj, request: "r3", objective: "o3", mode: "report" } },
    ]);
    await h.runner.reconcilePlans();
    h.store.mutate((s) => {
      s.tasks["t-00000001"].status = "failed";
      s.tasks["t-00000001"].error = "erro fatal";
      s.tasks["t-00000002"].status = "done";
      s.tasks["t-00000002"].verification = { verdict: "not_applicable", reason: "ok" };
    });
    await h.runner.reconcilePlans();
    h.planStore.recordScope("t-00000002", "aligned", "ok");
    await h.runner.reconcilePlans();

    const iso = h.planStore.show("p-iso");
    assert.equal(iso.items[0].status, "blocked");
    assert.equal(iso.items[1].status, "blocked_by_dependency");
    assert.equal(iso.items[1].blocked_by, "1");
    assert.equal(iso.items[2].status, "done");

    approveLoopPlan(h.planStore, "p-paused", [
      {
        title: "Não lançar pausado",
        delegate: { project_path: h.proj, request: "rp", objective: "op", mode: "report" },
      },
    ]);
    h.planStore.act("p-paused", "pause");
    approveLoopPlan(h.planStore, "p-cancelled", [
      {
        title: "Não lançar cancelado",
        delegate: { project_path: h.proj, request: "rc", objective: "oc", mode: "report" },
      },
    ]);
    h.planStore.act("p-cancelled", "cancel");

    const beforePaused = h.delegated.length;
    await h.runner.reconcilePlans();
    assert.equal(h.delegated.length, beforePaused);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#311 effectiveRecoveryBudget limita tentativas e eventos de rotina não acordam a LLM", () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-budget-311-"));
  try {
    const planStore = new PlanStore(join(dir, "plans"));
    const p1 = approveLoopPlan(
      planStore,
      "p-b1",
      [{ title: "B1", delegate: { project_path: "/tmp/r", request: "r", objective: "o", mode: "report" } }],
      1,
    );
    const fix = new FixLoopStore(join(dir, "fix.json"), { maxAttempts: 2 });
    const b1 = effectiveRecoveryBudget(p1, 2);
    assert.equal(b1, 1);
    fix.apply("t-1", { type: "head", head_sha: SHA_A }, b1);
    assert.equal(fix.apply("t-1", { type: "ci_red", head_sha: SHA_A, checks: ["a"] }, b1).action.kind, "send_ci_fix");
    fix.apply("t-1", { type: "head", head_sha: SHA_B }, b1);
    assert.equal(fix.apply("t-1", { type: "ci_red", head_sha: SHA_B, checks: ["a"] }, b1).action.kind, "blocked");

    const p0 = approveLoopPlan(
      planStore,
      "p-b0",
      [{ title: "B0", delegate: { project_path: "/tmp/r", request: "r", objective: "o", mode: "report" } }],
      0,
    );
    const b0 = effectiveRecoveryBudget(p0, 2);
    assert.equal(b0, 0);
    fix.apply("t-2", { type: "head", head_sha: SHA_A }, b0);
    assert.equal(fix.apply("t-2", { type: "ci_red", head_sha: SHA_A, checks: ["a"] }, b0).action.kind, "blocked");

    planStore.create("p-legacy", "Legacy", [{ title: "Legacy" }], false);
    assert.equal(effectiveRecoveryBudget(planStore.show("p-legacy"), 2), 2);
    assert.equal(effectiveRecoveryBudget(null, 2), 2);
    assert.deepEqual(dependencyHandoffNotes(p1, p1.items[0]), []);

    assert.equal(EVENT_POLICY["tracker-closed"], "routine");
    assert.equal(EVENT_POLICY["worker-cleaned"], "routine");
    assert.equal(EVENT_POLICY["pr-merged-with-plan"], "routine");
    assert.equal(wakesLlm(EVENT_POLICY["tracker-closed"]), false);
    assert.equal(wakesLlm(EVENT_POLICY["worker-cleaned"]), false);
    assert.equal(wakesLlm(EVENT_POLICY["pr-merged-with-plan"]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
