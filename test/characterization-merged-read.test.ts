import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import orchestratorExtension, { type PrGateway } from "../src/orchestrator/extension.ts";
import { PlanStore } from "../src/orchestrator/plans.ts";
import { noMergeWrites, prSessionFixture, startPrSession } from "./fixtures/pr-session.ts";
import { Store } from "../src/shared/store.ts";

// keep: caracterização do 504 (isPrMerged) numa tarefa sem aba; sem tab_id, a PR continua sendo lida pelo gateway (checkWatchedPrs e reconcile).
test("CARACTERIZAÇÃO: plano sem aba consulta a PR pelo gateway (isPrMerged)", async () => {
  const { root, stateDir, project } = prSessionFixture(200);
  new Store(join(stateDir, "state.json")).mutate((s) => {
    const t = s.tasks["t-abcd1234"];
    if (t) t.tab_id = "";
  });
  const planStore = new PlanStore(join(stateDir, "plans"));
  planStore.create("entrega", "Entrega", [
    { title: "A", delegate: { project_path: project, request: "r", objective: "o", mode: "direct-pr" } },
  ]);
  planStore.act("entrega", "approve");
  planStore.launched("entrega", "1", "t-abcd1234");

  const calls: string[] = [];
  const state = (number: number, s: "OPEN" | "MERGED") => ({
    number,
    state: s,
    mergeable: "UNKNOWN",
    mergeStateStatus: "UNKNOWN",
    headRefOid: "a".repeat(40),
    checks: [],
  });
  const gateway: PrGateway = {
    fetchPrState: (_r, n) => {
      calls.push(`fetch:${n}`);
      return Promise.resolve(state(n, "OPEN"));
    },
    fetchPrStateAt: (_p, pr) => {
      calls.push(`fetchAt:${pr.number}`);
      return Promise.resolve(state(pr.number, "MERGED"));
    },
    ...noMergeWrites,
  };

  const session = startPrSession(stateDir);
  try {
    orchestratorExtension(session.pi, { github: gateway });
    await session.startSession(project);
    assert.ok(
      calls.includes("fetchAt:200") || calls.includes("fetch:200"),
      `a PR deve ser lida pelo gateway; chamadas: ${calls.join(",") || "nenhuma"}`,
    );
  } finally {
    await session.endSession();
    session.restore();
    rmSync(root, { recursive: true, force: true });
  }
});
