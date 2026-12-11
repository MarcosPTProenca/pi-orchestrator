import { test } from "node:test";
import assert from "node:assert/strict";
import { workerLooksActive } from "../src/orchestrator/stall-classifier.ts";

const MIN = 60_000;
const AFTER = 10 * MIN;

// keep: fixture de sessão real (firstmate, 2026-11-16 14:25): tool bash de 9 min sem nenhuma saída no stream. Pelo corte de tempo, parece travado; não está.
test("bash longo sem saída com processo filho vivo não é travamento", () => {
  const v = workerLooksActive({ childAlive: true, worktreeAgeMs: null }, AFTER);
  assert.equal(v.active, true);
  assert.match(v.reason, /processo filho/);
});

// keep: fixture de sessão real (firstmate, 2026-11-16 14:34): tool de 8 min sem saída; a worktree foi gravada há pouco.
test("worktree gravada dentro da janela conta como atividade", () => {
  const v = workerLooksActive({ childAlive: false, worktreeAgeMs: 2 * MIN }, AFTER);
  assert.equal(v.active, true);
  assert.match(v.reason, /worktree/);
});

test("sem processo filho e worktree parada além da janela é travamento", () => {
  assert.equal(workerLooksActive({ childAlive: false, worktreeAgeMs: 30 * MIN }, AFTER).active, false);
});

test("sem nenhum sinal (worktree ausente) é travamento, não atividade", () => {
  assert.equal(workerLooksActive({ childAlive: false, worktreeAgeMs: null }, AFTER).active, false);
});
