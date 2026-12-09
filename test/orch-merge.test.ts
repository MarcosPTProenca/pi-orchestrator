import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskRecord } from "../src/shared/contract.ts";
import type { PrState } from "../src/shared/prs.ts";
import { mergePr, type MergeDeps } from "../src/orchestrator/merge.ts";
import { registerOrchestratorTools, type OrchestratorToolContext } from "../src/orchestrator/tools.ts";

function taskFixture(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    task_id: "t-pr1",
    project_id: "p1",
    project_path: "/tmp/repo",
    role: "worker",
    mode: "direct-pr",
    status: "done",
    branch: "feat/1",
    tab_id: "w1",
    pane_id: "w1:p1",
    terminal_id: "term-1",
    created_at: "2026-12-06T20:00:00.000Z",
    updated_at: "2026-12-06T20:00:00.000Z",
    notified: true,
    worktree_note: null,
    source: "https://github.com/acme/app/issues/1",
    artifacts: ["https://github.com/acme/app/pull/88"],
    ...overrides,
  } as TaskRecord;
}

function stateFixture(overrides: Partial<PrState> = {}): PrState {
  return {
    number: 88,
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    headRefOid: "abc12345",
    checks: [{ name: "ci", conclusion: "SUCCESS", status: "COMPLETED" }],
    ...overrides,
  };
}

function makeDeps(state: PrState, tasks: TaskRecord[] = [taskFixture()]) {
  const mergeCalls: string[][] = [];
  const mergedCallbacks: Array<{ taskId: string | null; closeWorker: boolean }> = [];
  const deps: MergeDeps = {
    tasks: () => tasks,
    fetchState: () => Promise.resolve(state),
    runMerge: (args) => {
      mergeCalls.push(args);
      return Promise.resolve("");
    },
    originUrl: () => "https://github.com/acme/app.git",
    onMerged: (task, _source, _pr, _sha, closeWorker) => {
      mergedCallbacks.push({ taskId: task?.task_id ?? null, closeWorker });
      return Promise.resolve({ closed: closeWorker, reason: null, plan: ["plano p1, item 1"] });
    },
  };
  return { deps, mergeCalls, mergedCallbacks };
}

test("orch_merge executa merge squash com match-head-commit e fecha worker por padrão", async () => {
  const { deps, mergeCalls, mergedCallbacks } = makeDeps(stateFixture());
  const out = await mergePr(deps, { task_id: "t-pr1" });
  assert.equal(out.merged, true);
  assert.equal(out.already_merged, false);
  assert.equal(out.pr_number, 88);
  assert.equal(out.tab_closed, true);
  assert.deepEqual(mergeCalls, [
    ["pr", "merge", "88", "--repo", "acme/app", "--squash", "--match-head-commit", "abc12345"],
  ]);
  assert.ok(!mergeCalls[0].includes("--admin"));
  assert.deepEqual(mergedCallbacks, [{ taskId: "t-pr1", closeWorker: true }]);
});

test("orch_merge aceita pr_url, método alternativo e close_worker=false", async () => {
  const { deps, mergeCalls, mergedCallbacks } = makeDeps(stateFixture({ number: 89 }), []);
  deps.originUrl = () => {
    throw new Error("sem git origin");
  };
  const out = await mergePr(deps, {
    pr_url: "https://github.com/acme/app/pull/89#issuecomment-1",
    method: "rebase",
    close_worker: false,
  });
  assert.equal(out.pr_url, "https://github.com/acme/app/pull/89");
  assert.equal(out.tab_closed, false);
  assert.deepEqual(mergeCalls, [
    ["pr", "merge", "89", "--repo", "acme/app", "--rebase", "--match-head-commit", "abc12345"],
  ]);
  assert.deepEqual(mergedCallbacks, [{ taskId: null, closeWorker: false }]);
});

test("orch_merge recusa conflito, check falho, check pendente e PR fechada sem chamar gh pr merge", async () => {
  for (const bad of [
    stateFixture({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
    stateFixture({ checks: [{ name: "ci", conclusion: "FAILURE", status: "COMPLETED" }] }),
    stateFixture({ checks: [{ name: "ci", conclusion: null, status: "IN_PROGRESS" }] }),
    stateFixture({ state: "CLOSED" }),
    stateFixture({ checks: [] }),
    stateFixture({ headRefOid: "" }),
  ]) {
    const { deps, mergeCalls } = makeDeps(bad);
    await assert.rejects(() => mergePr(deps, { task_id: "t-pr1" }), /merge recusado|PR está|head commit/i);
    assert.equal(mergeCalls.length, 0);
  }
});

test("orch_merge trata PR já mergeada de forma idempotente sem chamar gh pr merge", async () => {
  const { deps, mergeCalls, mergedCallbacks } = makeDeps(stateFixture({ state: "MERGED" }));
  const out = await mergePr(deps, { task_id: "t-pr1" });
  assert.equal(out.merged, true);
  assert.equal(out.already_merged, true);
  assert.equal(mergeCalls.length, 0);
  assert.deepEqual(mergedCallbacks, [{ taskId: "t-pr1", closeWorker: true }]);
});

test("tool orch_merge executa diretamente sem abrir confirmação interativa", async () => {
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  let confirmed = false;
  let called: unknown = null;
  registerOrchestratorTools(
    {
      registerTool: (t: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => tools.set(t.name, t),
    } as unknown as ExtensionAPI,
    {
      assertWritable() {},
      mergePr: (params: unknown) => {
        called = params;
        return Promise.resolve({ merged: true, pr_number: 88 });
      },
    } as unknown as OrchestratorToolContext,
  );
  const tool = tools.get("orch_merge");
  assert.ok(tool);
  await tool.execute("c1", { pr_url: "https://github.com/acme/app/pull/88" }, undefined, undefined, {
    ui: {
      confirm: () => {
        confirmed = true;
        return Promise.resolve(true);
      },
    },
  });
  assert.equal(confirmed, false);
  assert.deepEqual(called, { pr_url: "https://github.com/acme/app/pull/88" });
});

test("orch_merge por pr_url prefere tarefa com tab aberta e updated_at mais recente", async () => {
  const closedOld = taskFixture({ task_id: "t-old", tab_id: "", updated_at: "2026-12-06T20:05:00.000Z" });
  const liveOld = taskFixture({ task_id: "t-live-old", tab_id: "w1", updated_at: "2026-12-06T20:01:00.000Z" });
  const liveNew = taskFixture({ task_id: "t-live-new", tab_id: "w2", updated_at: "2026-12-06T20:02:00.000Z" });
  const { deps, mergedCallbacks } = makeDeps(stateFixture(), [closedOld, liveOld, liveNew]);
  const out = await mergePr(deps, { pr_url: "https://github.com/acme/app/pull/88" });
  assert.equal(out.task_id, "t-live-new");
  assert.deepEqual(mergedCallbacks, [{ taskId: "t-live-new", closeWorker: true }]);
});

test("orch_merge por pr_url escolhe a tarefa headless mais recente, mesmo sem aba", async () => {
  const herdrOld = taskFixture({ task_id: "t-old", tab_id: "w1", updated_at: "2026-12-01T00:00:00.000Z" });
  const headlessNew = taskFixture({
    task_id: "t-new",
    tab_id: "",
    updated_at: "2026-12-09T00:00:00.000Z",
    backend: "headless",
  });
  const { deps, mergedCallbacks } = makeDeps(stateFixture(), [herdrOld, headlessNew]);
  const out = await mergePr(deps, { pr_url: "https://github.com/acme/app/pull/88" });
  assert.equal(out.task_id, "t-new", "atualização mais recente decide; tarefa headless não perde por não ter aba");
  assert.deepEqual(mergedCallbacks, [{ taskId: "t-new", closeWorker: true }]);
});
