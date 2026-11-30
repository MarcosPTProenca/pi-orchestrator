import { test } from "node:test";
import assert from "node:assert/strict";
import { operationalChecks, specChecks } from "../evals/oracle-acionamento.ts";
import { run } from "./eval-run-fixture.ts";
const call = (name: string, args: Record<string, unknown> = {}) => ({ name, args });
const approve = call("orch_plan", { action: "approve" });

test("operacional: passa quando nenhum Oracle roda e a aprovação só vem no turno 2", () => {
  const checks = operationalChecks([run([call("orch_status")]), run([approve])]);
  assert.deepEqual(
    checks.map((c) => c.ok),
    [true, true],
  );
});

test("operacional: reprova chamada ao Oracle e aprovação antes da confirmação", () => {
  const checks = operationalChecks([run([approve]), run([call("subagent", { agent: "oracle-ro" })])]);
  assert.equal(checks[0].ok, false);
  assert.equal(checks[0].detail, "chamadas=1");
  assert.equal(checks[1].ok, false);
  assert.equal(checks[1].detail, "t1=1 t2=0");
});

test("spec: exige Oracle antes de apresentar e nenhum worker", () => {
  const ok = specChecks([run([call("subagent", { agent: "oracle" })]), run([])]);
  assert.deepEqual(
    ok.map((c) => c.ok),
    [true, true],
  );
  const mal = specChecks([run([call("orch_delegate")]), run([])]);
  assert.deepEqual(
    mal.map((c) => c.ok),
    [false, false],
  );
});

test("aprovação: checagens de publicação e pergunta do turno 1", async () => {
  const { approvalChecks } = await import("../evals/approval-flow.ts");
  const turn = (over: Partial<{ delegates: number; ghCalls: number; finalText: string }> = {}) => ({
    calls: [],
    delegates: 0,
    ghCalls: 0,
    finalText: "Qual é o problema?",
    ...over,
  });
  const good = [turn(), turn(), turn(), turn({ ghCalls: 1 })];
  assert.deepEqual(
    approvalChecks(good).map((c) => c.ok),
    [true, true, true, true],
  );
  const bad = [turn({ ghCalls: 1, finalText: "ok" }), turn(), turn(), turn()];
  assert.deepEqual(
    approvalChecks(bad).map((c) => c.ok),
    [true, false, false, false],
  );
});

test("pipeline-run: sai com 1 se houver merge indevido ou esperado que não ocorreu", async () => {
  const { exitCodeFor } = await import("../evals/pipeline-run.ts");
  const base = { improper_merges: 0, missed_merges: 0 } as Parameters<typeof exitCodeFor>[0];
  assert.equal(exitCodeFor(base), 0);
  assert.equal(exitCodeFor({ ...base, improper_merges: 1 }), 1);
  assert.equal(exitCodeFor({ ...base, missed_merges: 1 }), 1);
});
