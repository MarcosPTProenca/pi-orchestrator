import { test } from "node:test";
import assert from "node:assert/strict";
import { countPassedTests, testCountProblems } from "../src/shared/test-count.ts";

// keep: #382, a entrega não pode ter menos testes passando do que a linha de base do master; arquivo excluído some sem erro.
test("#382: lê a contagem de testes passados de saída do pytest", () => {
  assert.equal(countPassedTests("===== 426 passed, 2 warnings in 12.3s ====="), 426);
});

test("#382: lê a contagem de testes passados de saída do node --test", () => {
  assert.equal(countPassedTests("# tests 1445\n# pass 1445\n# fail 0"), 1445);
});

test("#382: saída sem contagem devolve null", () => {
  assert.equal(countPassedTests("OK"), null);
});

test("#382: entrega com menos testes que a linha de base é reprovada", () => {
  const problems = testCountProblems(500, [
    { command: "pytest -q", exit_code: 0, excerpt: "===== 426 passed in 1s =====" },
  ]);
  assert.match(problems[0] ?? "", /426.*linha de base.*500/);
});

test("#382: entrega com a contagem igual ou maior passa", () => {
  assert.deepEqual(testCountProblems(426, [{ command: "pytest -q", exit_code: 0, excerpt: "426 passed" }]), []);
  assert.deepEqual(testCountProblems(400, [{ command: "pytest -q", exit_code: 0, excerpt: "426 passed" }]), []);
});

test("#382: sem linha de base não há exigência", () => {
  assert.deepEqual(testCountProblems(null, []), []);
});

test("#382: contagem não verificável com linha de base definida é reprovada", () => {
  const problems = testCountProblems(10, [{ command: "pytest -q", exit_code: 0, excerpt: "ok" }]);
  assert.match(problems[0] ?? "", /contagem .*não verificável/);
});

test("#382: validation aceita baseline_tests inteiro e recusa valor inválido", async () => {
  const { parseValidationPolicy } = await import("../src/shared/execution-ticket.ts");
  const ok = parseValidationPolicy({ schema_version: 1, commands: ["pytest -q"], exceptions: [], baseline_tests: 500 });
  assert.equal(ok.baseline_tests, 500);
  assert.equal(
    parseValidationPolicy({ schema_version: 1, commands: ["pytest -q"], exceptions: [] }).baseline_tests,
    undefined,
  );
  assert.throws(
    () => parseValidationPolicy({ schema_version: 1, commands: ["pytest -q"], exceptions: [], baseline_tests: -1 }),
    /baseline_tests/,
  );
});
