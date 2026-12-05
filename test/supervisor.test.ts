import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { postToHook } from "../src/shared/hook.ts";
import type { WatchEvent } from "../src/shared/task.ts";
import { Store } from "../src/shared/store.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { OrchestratorSupervisor } from "../src/orchestrator/supervisor.ts";
import { FakeHerdr } from "./fakes.ts";
import { fakeDoneWatchEvent, seedTaskRecord } from "./durable-fixtures.ts";

const SUPERVISOR_PATH = fileURLToPath(new URL("../src/orchestrator/supervisor.ts", import.meta.url));

function makeOrchestrator(dir: string) {
  const store = new Store(join(dir, "state.json"));
  const herdr = new FakeHerdr();
  const orch = new Orchestrator({
    leaseWorktree: () => "/wt",
    releaseWorktree: () => "ok",
    herdr,
    store,
    tasksDir: join(dir, "tasks"),
    workerExtPath: "/tmp/w.ts",
    now: () => 1_000_000,
    newHex: () => "abcd",
    availableModels: () => ["openai-codex/gpt-6-luna"],
    dryRun: false,
  });
  return { store, orch };
}

test("#342 supervisor é desacoplado de @earendil-works/pi-coding-agent", () => {
  const source = readFileSync(SUPERVISOR_PATH, "utf8");
  assert.equal(source.includes("@earendil-works/pi-coding-agent"), false);
});

test("#342 30+ ciclos ociosos geram zero turnos de LLM e catchUp não duplica na reabertura", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sup-idle-"));
  try {
    const { store, orch } = makeOrchestrator(dir);
    seedTaskRecord(store, "t-pending", join(dir, "tasks", "t-pending"), {
      status: "done",
      notified: false,
      result: "concluído",
    });

    const delivered: WatchEvent[] = [];
    const caughtUp: WatchEvent[] = [];
    let idleCount = 0;

    const supervisor = new OrchestratorSupervisor({
      hookToken: "tok-idle",
      sweep: () => orch.sweep(),
      noticeFor: (id) => orch.noticeFor(id),
      pendingNotices: () => orch.pendingNotices(),
      onNotice: (ev) => {
        delivered.push(ev);
        return Promise.resolve();
      },
      onCatchUp: (events) => {
        caughtUp.push(...events);
        for (const ev of events) orch.markEventDelivered(ev);
      },
      setHook: (url, token) => orch.setHook(url, token),
      reconcile: () => orch.reconcile(),
      checkIdle: () => {
        idleCount++;
        return Promise.resolve();
      },
      reapOrphans: () => Promise.resolve(),
    });

    try {
      await supervisor.catchUp();
      await supervisor.catchUp();
      assert.equal(caughtUp.length, 1, "segundo catchUp não pode reentregar o que já foi marcado");

      for (let i = 0; i < 32; i++) {
        await supervisor.runSweep();
        await supervisor.runIdle();
      }
      const stats = supervisor.stats();
      assert.equal(stats.sweepRuns, 32);
      assert.equal(stats.idleRuns, 32);
      assert.equal(idleCount, 32);
      assert.equal(delivered.length, 0);
      assert.equal(stats.llmWakeups, 0, "ciclo ocioso não pode acordar o modelo");
    } finally {
      supervisor.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#342 webhook acorda o supervisor imediatamente sem esperar timer de sweep e stop limpa recursos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sup-hook-"));
  let supervisor: OrchestratorSupervisor | undefined;
  try {
    const { orch } = makeOrchestrator(dir);
    const delivered: WatchEvent[] = [];
    let wakeResolve: (() => void) | undefined;

    supervisor = new OrchestratorSupervisor({
      hookToken: "tok-hook",
      sweepIntervalMs: 60_000,
      idleIntervalMs: 60_000,
      reapIntervalMs: 60_000,
      sweep: () => Promise.resolve([]),
      noticeFor: (id) => Promise.resolve(fakeDoneWatchEvent(id)),
      pendingNotices: () => Promise.resolve([]),
      onNotice: (ev) => {
        delivered.push(ev);
        wakeResolve?.();
        return Promise.resolve();
      },
      onCatchUp: () => undefined,
      setHook: (url, token) => orch.setHook(url, token),
      reconcile: () => Promise.resolve(),
      checkIdle: () => Promise.resolve(),
      reapOrphans: () => Promise.resolve(),
    });

    await supervisor.start();
    const hookUrl = supervisor.hookUrl;
    assert.ok(hookUrl);

    const woken = new Promise<void>((r) => {
      wakeResolve = r;
    });
    const t0 = performance.now();
    const ok = await postToHook(hookUrl, "tok-hook", "t-w");
    assert.equal(ok, true);
    await woken;
    const elapsed = performance.now() - t0;

    assert.equal(elapsed < 2_000, true, `esperado despertar imediato << sweep (60s), levou ${elapsed.toFixed(1)}ms`);
    assert.equal(supervisor.stats().sweepRuns, 0);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.task_id, "t-w");
    assert.equal(supervisor.stats().webhookWakes, 1);
    assert.equal(supervisor.stats().llmWakeups, 1);

    supervisor.stop();
    assert.equal(supervisor.hookUrl, undefined);
    const afterStop = await postToHook(hookUrl, "tok-hook", "t-w");
    assert.equal(afterStop, false);
  } finally {
    supervisor?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
