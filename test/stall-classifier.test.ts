import { test } from "node:test";
import assert from "node:assert/strict";
import { workerLooksActive } from "../src/orchestrator/stall-classifier.ts";

const MIN = 60_000;
const AFTER = 10 * MIN;

// keep: fixture de sessão real (firstmate, 2026-11-16 14:25): tool bash de 9 min sem nenhuma saída no stream. Pelo corte de tempo, parece travado; não está.
test("bash longo sem saída com processo filho vivo não é travamento", () => {
  const v = workerLooksActive({ childAlive: true, worktreeAgeMs: null, rpcSilenceMs: null }, AFTER);
  assert.equal(v.active, true);
  assert.match(v.reason, /processo filho/);
});

// keep: fixture de sessão real (firstmate, 2026-11-16 14:34): tool de 8 min sem saída; a worktree foi gravada há pouco.
test("worktree gravada dentro da janela conta como atividade", () => {
  const v = workerLooksActive({ childAlive: false, worktreeAgeMs: 2 * MIN, rpcSilenceMs: null }, AFTER);
  assert.equal(v.active, true);
  assert.match(v.reason, /worktree/);
});

test("sem processo filho e worktree parada além da janela é travamento", () => {
  assert.equal(
    workerLooksActive({ childAlive: false, worktreeAgeMs: 30 * MIN, rpcSilenceMs: null }, AFTER).active,
    false,
  );
});

test("sem nenhum sinal (worktree ausente) é travamento, não atividade", () => {
  assert.equal(workerLooksActive({ childAlive: false, worktreeAgeMs: null, rpcSilenceMs: null }, AFTER).active, false);
});

// keep: stream RPC do worker headless: o pi está emitindo (modelo pensando ou respondendo) mesmo sem saída de bash; conta como atividade.
test("stream RPC recente conta como atividade mesmo sem filho e worktree parada", () => {
  const v = workerLooksActive({ childAlive: false, worktreeAgeMs: 30 * MIN, rpcSilenceMs: 2 * MIN }, AFTER);
  assert.equal(v.active, true);
  assert.match(v.reason, /stream RPC/);
});

test("stream RPC silencioso além da janela, sem outros sinais, é travamento", () => {
  assert.equal(
    workerLooksActive({ childAlive: false, worktreeAgeMs: 30 * MIN, rpcSilenceMs: 30 * MIN }, AFTER).active,
    false,
  );
});
