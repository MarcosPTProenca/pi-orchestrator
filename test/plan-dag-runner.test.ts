import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PlanDagRunner } from "../src/orchestrator/plan-dag-runner.ts";
import { PlanFailureWatch } from "../src/orchestrator/plan-failures.ts";
import { PlanStore, type PlanDelegate } from "../src/orchestrator/plans.ts";
import type { TaskRecord } from "../src/shared/contract.ts";
import { Store } from "../src/shared/store.ts";
import { seedTaskRecord } from "./durable-fixtures.ts";

const RUNNER_PATH = fileURLToPath(new URL("../src/orchestrator/plan-dag-runner.ts", import.meta.url));
const DEL: PlanDelegate = {
  project_path: "/repo/app",
  request: "executar etapa",
  objective: "etapa concluída",
  mode: "report",
};

function makeRunnerFixture(dir: string, maxActive = 4) {
  const planStore = new PlanStore(join(dir, "plans"), () => "2026-12-05T00:00:00.000Z");
  const store = new Store(join(dir, "state.json"));
  const launched: { item: string; taskId: string }[] = [];
  const events: { kind: string; content: string }[] = [];
  const scopeRequests: string[] = [];
  let seq = 1;

  const runner = new PlanDagRunner({
    planStore,
    planFailures: new PlanFailureWatch(),
    maxActive,
    orphanLaunchMs: 120_000,
    ownsProject: () => true,
    ownsTask: () => true,
    activeCount: () => Object.values(store.load().tasks).filter((t) => t.status === "running").length,
    ownedTasks: () => Object.values(store.load().tasks),
    getTask: (id) => store.load().tasks[id],
    delegate: (input) => {
      const taskId = `t-${String(seq++).padStart(8, "0")}`;
      seedTaskRecord(store, taskId, join(dir, "tasks", taskId), {
        project_path: input.project_path,
        role: input.role,
        mode: input.mode,
        launch_key: input.launch_key ?? null,
      });
      launched.push({ item: input.request, taskId });
      return Promise.resolve(store.load().tasks[taskId]);
    },
    prUrlOf: () => null,
    reconcilePrTarget: () => null,
    isPrCheckFresh: () => false,
    markPrChecked: () => undefined,
    isPrMerged: () => Promise.resolve(false),
    requestScopeReview: (t) => scopeRequests.push(t.task_id),
    visionNote: () => "",
    onEvent: (kind, content) => events.push({ kind, content }),
    onPlanFailure: (f) => {
      throw new Error(`plan failure in ${f.where}: ${f.error}`);
    },
  });

  return { planStore, store, runner, launched, events, scopeRequests };
}

function finishTask(store: Store, taskId: string, patch: Partial<TaskRecord>): void {
  store.mutate((s) => {
    Object.assign(s.tasks[taskId], patch);
  });
}

async function seedDependentPlan(dir: string) {
  const fixture = makeRunnerFixture(dir);
  fixture.planStore.create("p1", "Plano", [
    { title: "A", delegate: { ...DEL, request: "passo A" } },
    { title: "B", depends_on: ["1"], delegate: { ...DEL, request: "passo B" } },
  ]);
  fixture.planStore.act("p1", "approve");
  await fixture.runner.reconcilePlans();
  return fixture;
}

test("#343 PlanDagRunner é desacoplado de @earendil-works/pi-coding-agent", () => {
  const source = readFileSync(RUNNER_PATH, "utf8");
  assert.equal(source.includes("@earendil-works/pi-coding-agent"), false);
});

test("#343 bloqueia item sem PR com verification rejected ou unverified sem liberar dependentes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-block-"));
  try {
    for (const verdict of ["rejected", "unverified"] as const) {
      const { planStore, store, runner, events } = await seedDependentPlan(join(dir, verdict));

      const itemA = planStore.show("p1").items[0];
      assert.equal(itemA.status, "in_progress");
      finishTask(store, itemA.task_id!, {
        status: "done",
        verification: { verdict, reason: `falhou (${verdict})` },
      });

      await runner.reconcilePlans();
      const updated = planStore.show("p1");
      assert.equal(updated.items[0]?.status, "blocked");
      assert.equal(updated.items[1]?.status, "blocked_by_dependency");
      assert.equal(updated.items[1]?.blocked_by, "1");
      assert.equal(planStore.ready(updated).length, 0);
      assert.ok(events.some((e) => e.kind === "scope-blocked"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#343 entrega sem PR com verification approved/not_applicable + scope aligned avança normalmente", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-advance-"));
  try {
    for (const verdict of ["approved", "not_applicable"] as const) {
      const { planStore, store, runner, scopeRequests } = await seedDependentPlan(join(dir, verdict));

      const taskIdA = planStore.show("p1").items[0].task_id!;
      finishTask(store, taskIdA, { status: "done", verification: { verdict, reason: "ok" } });
      await runner.reconcilePlans();
      assert.deepEqual(scopeRequests, [taskIdA]);
      assert.equal(planStore.show("p1").items[0]?.status, "in_progress");

      planStore.requestScope("p1", "1");
      planStore.recordScope(taskIdA, "aligned", "conforme pedido");
      await runner.reconcilePlans();
      const after = planStore.show("p1");
      assert.equal(after.items[0]?.status, "done");
      assert.equal(after.items[0]?.stage, "completed");
      assert.equal(after.items[1]?.status, "in_progress", "dependente B deve avançar após A alinhado");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#343 propagação A → B → C bloqueada preserva ramo independente D e reconciliação é idempotente", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-prop-"));
  try {
    const { planStore, store, runner, launched, events } = makeRunnerFixture(dir, 4);
    planStore.create("dag", "DAG", [
      { title: "A", delegate: { ...DEL, request: "passo A" } },
      { title: "B", depends_on: ["1"], delegate: { ...DEL, request: "passo B" } },
      { title: "C", depends_on: ["2"], delegate: { ...DEL, request: "passo C" } },
      { title: "D", delegate: { ...DEL, request: "passo D" } },
    ]);
    planStore.act("dag", "approve");
    await runner.reconcilePlans();
    assert.deepEqual(
      launched.map((x) => x.item),
      ["passo A", "passo D"],
    );

    const pStart = planStore.show("dag");
    finishTask(store, pStart.items[0].task_id!, { status: "failed", error: "erro de execução" });
    await runner.reconcilePlans();
    const afterFail = planStore.show("dag");
    assert.equal(afterFail.items[0]?.status, "blocked");
    assert.equal(afterFail.items[1]?.status, "blocked_by_dependency");
    assert.equal(afterFail.items[1]?.blocked_by, "1");
    assert.equal(afterFail.items[2]?.status, "blocked_by_dependency");
    assert.equal(afterFail.items[2]?.blocked_by, "1");
    assert.equal(afterFail.items[3]?.status, "in_progress", "ramo D independente não trava");

    const launchCountBefore = launched.length;
    await runner.reconcilePlans();
    assert.equal(launched.length, launchCountBefore, "reconcilePlans repetido é idempotente");

    finishTask(store, pStart.items[3].task_id!, {
      status: "done",
      verification: { verdict: "approved", reason: "ok" },
    });
    planStore.requestScope("dag", "4");
    planStore.recordScope(pStart.items[3].task_id!, "aligned", "ok");
    await runner.reconcilePlans();
    assert.equal(planStore.show("dag").items[3]?.status, "done");

    const eventCount = events.length;
    await runner.reconcilePlans();
    assert.equal(events.length, eventCount, "sem avisos duplicados após re-reconciliação");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
