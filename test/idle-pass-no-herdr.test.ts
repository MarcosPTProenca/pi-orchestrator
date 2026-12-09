import { test } from "node:test";
import assert from "node:assert/strict";
import { runIdlePass } from "../src/orchestrator/factory-core.ts";

// keep: RED do passo 4: sem Herdr, o ciclo não pode parar; os passos que não leem superfície Herdr (PR, planos) continuam.
test("sem Herdr, os passos que não dependem dele continuam rodando", async () => {
  const ran: string[] = [];
  let failed = 0;
  await runIdlePass({
    readLive: () => Promise.reject(new Error("spawn herdr ENOENT")),
    onHerdrFailure: () => {
      failed++;
    },
    onLive: () => undefined,
    steps: [
      () => Promise.resolve(void ran.push("checkWatchedPrs")),
      () => Promise.resolve(void ran.push("reconcilePlans")),
    ],
  });
  assert.equal(failed, 1, "a falha do Herdr é reportada");
  assert.deepEqual(ran, ["checkWatchedPrs", "reconcilePlans"], "PR e planos não podem parar por falta de Herdr");
});
