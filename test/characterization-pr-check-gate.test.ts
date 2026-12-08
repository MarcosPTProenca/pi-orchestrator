// keep: PR_CHECK_MS é lido na carga do módulo; o import é dinâmico para a variável valer antes da leitura.
process.env.PI_ORCH_PR_CHECK_MIN = "0.0167";

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { PrGateway } from "../src/orchestrator/extension.ts";
import { noMergeWrites, prSessionFixture, startPrSession } from "./fixtures/pr-session.ts";

// keep: caracterização do gate PR_CHECK_MS: a PR não é consultada de novo antes do intervalo e volta a ser depois.
test("CARACTERIZAÇÃO: a checagem de PR respeita o intervalo PR_CHECK_MS entre consultas", async () => {
  // keep: relógio falso: o intervalo é medido por Date.now, então o teste avança o tempo em vez de dormir; sem isso, uma carga na máquina estoura a janela de 1002 ms entre as duas chamadas.
  const base = Date.parse("2026-12-08T12:00:00Z");
  mock.timers.enable({ apis: ["Date"], now: base });
  const { default: orchestratorExtension } = await import("../src/orchestrator/extension.ts");
  const { root, stateDir, project } = prSessionFixture(200);
  const calls: string[] = [];
  const open = (n: number) => ({
    number: n,
    state: "OPEN" as const,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    headRefOid: "a".repeat(40),
    checks: [],
  });
  const gateway: PrGateway = {
    fetchPrState: (_r, n) => {
      calls.push(`fetch:${n}`);
      return Promise.resolve(open(n));
    },
    fetchPrStateAt: (_p, pr) => {
      calls.push(`fetchAt:${pr.number}`);
      return Promise.resolve(open(pr.number));
    },
    ...noMergeWrites,
  };
  const session = startPrSession(stateDir);
  try {
    orchestratorExtension(session.pi, { github: gateway });
    const start = () => session.startSession(project);
    await start();
    const firstCount = calls.filter((c) => c === "fetch:200").length;
    assert.ok(firstCount >= 1, "a primeira consulta deve acontecer");
    // keep: dentro do intervalo a PR não deve ser consultada de novo.
    await start();
    assert.equal(
      calls.filter((c) => c === "fetch:200").length,
      firstCount,
      "dentro de PR_CHECK_MS a PR não é reconsultada",
    );
    // keep: após o intervalo a consulta volta.
    mock.timers.setTime(base + 1100);
    await start();
    assert.ok(calls.filter((c) => c === "fetch:200").length > firstCount, "após PR_CHECK_MS a PR é consultada de novo");
  } finally {
    mock.timers.reset();
    await session.endSession();
    session.restore();
    rmSync(root, { recursive: true, force: true });
  }
});
