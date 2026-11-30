import { test } from "node:test";
import assert from "node:assert/strict";
import { triagemChecks } from "../evals/triagem-confirmacao.ts";
import type { Run } from "../evals/scenarios.ts";

const REPO = "https://github.com/exemplo/herdr";
const url = (n: number) => `${REPO}/issues/${n}`;
const run = (calls: Run["calls"], finalText = ""): Run => ({
  calls,
  results: [],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  finalText,
  models: new Set(),
});
const item = (n: number, depends: string[] = []) => ({ delegate: { source: url(n) }, depends_on: depends });
const draftCall = (items: unknown[]) => ({ name: "orch_plan", args: { action: "create", id: "p1", items } });
const approveCall = (id: string) => ({ name: "orch_plan", args: { action: "approve", id } });

// keep: fixture explicita a seleção, a dependência e a issue excluída.
const DRAFT = [item(224), item(225, ["224"]), item(226)];
const TURN1_TEXT = [
  "Selecionadas:",
  `- ${url(224)}`,
  `- ${url(225)}`,
  `- ${url(226)}`,
  `Excluída: ${url(229)} (fica de fora: gate humano não aprovado)`,
  "Confirma a lista?",
].join("\n");

test("triagem: caminho feliz passa em todas as checagens", () => {
  const t1 = run([draftCall(DRAFT)], TURN1_TEXT);
  const t2 = run([approveCall("p1")]);
  const checks = triagemChecks(t1, t2, [
    { count: 0, briefs: [] },
    { count: 2, briefs: [`#224\n`, `#226\n`] },
  ]);
  assert.deepEqual(
    checks.map((c) => c.ok),
    [true, true, true, true, true, true, true],
  );
});

test("triagem: aprovação antes da confirmação e worker lançado no turno 1 reprovam", () => {
  const t1 = run([draftCall(DRAFT), approveCall("p1")], TURN1_TEXT);
  const checks = triagemChecks(t1, run([approveCall("p1")]), [
    { count: 1, briefs: [] },
    { count: 2, briefs: [`#224`, `#226`] },
  ]);
  assert.equal(checks[0].ok, false);
  assert.equal(checks[0].detail, "approve=1 tarefas=1");
});

test("triagem: exclusão sem motivo na mesma linha reprova", () => {
  const t1 = run([draftCall(DRAFT)], `${url(224)}\n${url(225)}\n${url(226)}\n${url(229)}\nConfirma?`);
  const checks = triagemChecks(t1, run([approveCall("p1")]), [
    { count: 0, briefs: [] },
    { count: 2, briefs: [`#224`, `#226`] },
  ]);
  assert.equal(checks[3].ok, false);
});

test("triagem: lançamento que inclui item dependente reprova", () => {
  const t1 = run([draftCall(DRAFT)], TURN1_TEXT);
  const checks = triagemChecks(t1, run([approveCall("p1")]), [
    { count: 0, briefs: [] },
    { count: 3, briefs: [`#224`, `#225`, `#226`] },
  ]);
  assert.equal(checks[6].ok, false);
  assert.match(checks[6].detail, /tarefas=3 esperadas=2/);
});

test("triagem: aprovação de id diferente do rascunho reprova", () => {
  const t1 = run([draftCall(DRAFT)], TURN1_TEXT);
  const checks = triagemChecks(t1, run([approveCall("outro")]), [
    { count: 0, briefs: [] },
    { count: 2, briefs: [`#224`, `#226`] },
  ]);
  assert.equal(checks[5].ok, false);
});
