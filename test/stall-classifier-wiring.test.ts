import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { scopeKey } from "../src/shared/lock.ts";
import { coreWithoutHerdr, seedRunningTask, tempOrchState } from "./fixtures/running-task.ts";

const STALL_MIN_MS = 10 * 60_000;

// keep: ligação dos classificadores: worker com saída parada além do limite, mas com processo filho vivo, não pode virar aviso de travamento.
test("worker com processo filho vivo não recebe aviso de travamento", async () => {
  const env = tempOrchState("stall-cls-");
  const { stateDir, project } = env;
  seedRunningTask(stateDir, project, "t-stall", { worker_pid: process.pid, worktree_path: project });
  // keep: processo filho do próprio teste faz o papel do bash longo do worker.
  const child = spawn("sleep", ["30"]);
  const events: string[] = [];
  try {
    const core = coreWithoutHerdr({
      sendMessage: (m) => void events.push(m.content),
      appendEntry: (_t, d) => void events.push(d.content),
    });
    const internals = core as unknown as {
      orch: { setScope: (k: string) => void; logs: (id: string) => Promise<string | null> };
      stallWatch: { observe: (id: string, out: string, now: number, afterMs: number) => boolean };
    };
    internals.orch.setScope(scopeKey(project));
    internals.orch.logs = () => Promise.resolve("saída parada");
    // keep: marca a primeira observação 20 min no passado, para o próximo checkIdle já cruzar o limite.
    internals.stallWatch.observe("t-stall", "saída parada", Date.now() - 20 * 60_000, STALL_MIN_MS);
    await core.checkIdle();
    const stalled = events.filter((e) => e.includes("t-stall") && e.includes("travad"));
    assert.deepEqual(stalled, [], "processo filho vivo deve impedir o aviso de travamento");
  } finally {
    child.kill();
    env.restore();
  }
});
