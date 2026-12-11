import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnEndBackstop } from "../src/orchestrator/turn-end-backstop.ts";

// keep: aviso pendente só recebe nudge se continuou pendente através de um fim de turno inteiro, para dar tempo à entrega normal.
const a = { key: "t1:status:done" };
const b = { key: "t2:ask:q" };

test("aviso recém-pendente não recebe nudge no primeiro fim de turno", () => {
  const bs = new TurnEndBackstop();
  assert.deepEqual(bs.onTurnEnd([a]), []);
});

test("aviso que sobrevive a um fim de turno inteiro recebe nudge", () => {
  const bs = new TurnEndBackstop();
  bs.onTurnEnd([a]);
  assert.deepEqual(bs.onTurnEnd([a]), [a]);
});

test("no máximo 2 nudges seguidos; o terceiro não sai até o operador falar", () => {
  const bs = new TurnEndBackstop();
  bs.onTurnEnd([a]);
  assert.deepEqual(bs.onTurnEnd([a]), [a]);
  assert.deepEqual(bs.onTurnEnd([a]), [a]);
  assert.deepEqual(bs.onTurnEnd([a]), [], "o teto de 2 nudges segura o terceiro");
  bs.onUserInput();
  bs.onTurnEnd([a]);
  assert.deepEqual(bs.onTurnEnd([a]), [a], "entrada do operador zera o teto");
});

test("fila vazia zera o contador de nudges", () => {
  const bs = new TurnEndBackstop();
  bs.onTurnEnd([a]);
  bs.onTurnEnd([a]);
  bs.onTurnEnd([a]);
  bs.onTurnEnd([]);
  bs.onTurnEnd([a]);
  assert.deepEqual(bs.onTurnEnd([a]), [a]);
});

test("só o aviso que persistiu recebe nudge; o novo espera o próximo fim de turno", () => {
  const bs = new TurnEndBackstop();
  bs.onTurnEnd([a]);
  assert.deepEqual(bs.onTurnEnd([a, b]), [a], "b acabou de aparecer e não é nudgeado");
});
