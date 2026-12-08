import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import orchestratorExtension, { type PrGateway } from "../src/orchestrator/extension.ts";
import { prSessionFixture, recordingGateway, startPrSession, type CapturedTool } from "./fixtures/pr-session.ts";

// keep: caracterização do enrichSource (233): delegar com source de PR consulta a PR pelo gateway antes da validação de contrato.
test("CARACTERIZAÇÃO: delegar com source de PR consulta o estado da PR pelo gateway antes da validação", async () => {
  const { root, stateDir, project } = prSessionFixture(200);
  const calls: string[] = [];
  const state = (n: number) => ({
    number: n,
    state: "OPEN" as const,
    mergeable: "CONFLICTING",
    mergeStateStatus: "DIRTY",
    headRefOid: "a".repeat(40),
    checks: [],
  });
  const gateway: PrGateway = recordingGateway(calls, (n) => Promise.resolve(state(n)));
  const session = startPrSession(stateDir);
  try {
    orchestratorExtension(session.pi, { github: gateway });
    await session.startSession(project);
    const tools = session.tools();
    const delegate: CapturedTool | undefined = tools.get("orch_delegate");
    if (!delegate) throw new Error("orch_delegate deve estar registrado");
    // keep: a entrada pode ser recusada pelo contrato depois do enrichSource; a asserção só confere a consulta anterior.
    await Promise.resolve()
      .then(() =>
        delegate.execute("e2e", {
          tasks: [
            {
              project_path: project,
              role: "worker",
              request: "corrigir a PR",
              objective: "fechar a PR",
              mode: "direct-pr",
              source: "https://github.com/acme/app/pull/200",
            },
          ],
        }),
      )
      .catch(() => undefined);
    assert.ok(
      calls.includes("fetchAt:200"),
      `o lançamento deve consultar a PR pelo gateway; chamadas: ${calls.join(",") || "nenhuma"}`,
    );
  } finally {
    await session.endSession();
    session.restore();
    rmSync(root, { recursive: true, force: true });
  }
});
