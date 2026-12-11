import { test } from "node:test";
import assert from "node:assert/strict";
import { scopeKey } from "../src/shared/lock.ts";
import { coreWithoutHerdr, seedRunningTask, tempOrchState } from "./fixtures/running-task.ts";

// keep: RED do minor: com o Herdr ausente, checkIdle ainda precisa verificar os workers em execução quanto a travamento.
test("checkIdle sem Herdr verifica os workers em execução (não lista vazia)", async () => {
  const env = tempOrchState("stall-nh-");
  const { stateDir, project } = env;
  seedRunningTask(stateDir, project, "t-run");
  try {
    const core = coreWithoutHerdr();
    const seen: string[] = [];
    const orch = (
      core as unknown as { orch: { logs: (id: string) => Promise<string | null>; setScope: (k: string) => void } }
    ).orch;
    orch.setScope(scopeKey(project));
    orch.logs = (id: string) => {
      seen.push(id);
      return Promise.resolve(null);
    };
    await core.checkIdle();
    assert.deepEqual(seen, ["t-run"], "o worker em execução deve ser verificado mesmo sem Herdr");
  } finally {
    env.restore();
  }
});
