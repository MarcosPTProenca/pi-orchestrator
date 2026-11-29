import { test } from "node:test";
import assert from "node:assert/strict";
import { workerPresentation } from "../src/shared/presentation.ts";

test("#225 status de worker vira rótulo de apresentação curto", () => {
  assert.equal(workerPresentation("running"), "executando");
  assert.equal(workerPresentation("blocked"), "bloqueado");
  assert.equal(workerPresentation("done"), "concluido");
  for (const s of ["failed", "lost", "timeout"] as const) assert.equal(workerPresentation(s), "falhou", s);
});

test("#225 status sem apresentação própria não gera rótulo", () => {
  for (const s of ["planned", "starting", "cancelled"] as const) assert.equal(workerPresentation(s), null, s);
});

test("#225 'revisão' nunca é inferida de executando: sem evidência canônica, o rótulo não existe", () => {
  assert.notEqual(workerPresentation("running"), "revisao");
  assert.notEqual(workerPresentation("done"), "revisao");
});
