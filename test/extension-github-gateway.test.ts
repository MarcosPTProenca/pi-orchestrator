import { rmSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import orchestratorExtension, { type PrGateway } from "../src/orchestrator/extension.ts";
import { prSessionFixture, startPrSession } from "./fixtures/pr-session.ts";

// keep: RED do gateway de GitHub: com um gateway injetado, a consulta de PR deve usar o gateway e não o gh do PATH.
test("gateway injetado substitui o gh na consulta de PR da sessão", async () => {
  const { root, stateDir, project } = prSessionFixture(200);

  const calls: string[] = [];
  const stateOf = (number: number) =>
    Promise.resolve({
      number,
      state: "OPEN" as const,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      headRefOid: "a".repeat(40),
      checks: [],
    });
  const gateway: PrGateway = {
    fetchPrState: (_remote, number) => {
      calls.push(`fetch:${number}`);
      return stateOf(number);
    },
    fetchPrStateAt: (_projectPath, pr) => {
      calls.push(`fetchAt:${pr.number}`);
      return stateOf(pr.number);
    },
  };

  // keep: herdr falso mantém a aba viva; sem ele forgetDeadTabs zera o tab_id e a PR nunca é consultada.
  const session = startPrSession(stateDir);
  try {
    orchestratorExtension(session.pi, { github: gateway });
    await session.startSession(project);
    assert.deepEqual(calls, ["fetch:200"], "a consulta da PR deve passar pelo gateway injetado");
  } finally {
    await session.endSession();
    session.restore();
    rmSync(root, { recursive: true, force: true });
  }
});
