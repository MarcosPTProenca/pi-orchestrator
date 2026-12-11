import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoticeClaims } from "../src/orchestrator/pr-watch.ts";

// keep: RED: aviso de PR mergeada reivindicado não pode ser reivindicado de novo depois de restart.
test("aviso já reivindicado não se repete depois de reiniciar", () => {
  const dir = mkdtempSync(join(tmpdir(), "claims-restart-"));
  try {
    const file = join(dir, "notice-claims.json");
    const before = new NoticeClaims(file);
    assert.equal(before.claim("t1|merged|pr|abc"), true);

    const after = new NoticeClaims(file);
    assert.equal(after.claim("t1|merged|pr|abc"), false, "o restart não pode reenviar o aviso");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release persistido libera nova tentativa depois de restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "claims-restart-"));
  try {
    const file = join(dir, "notice-claims.json");
    const w = new NoticeClaims(file);
    w.claim("k");
    w.release("k");
    assert.equal(new NoticeClaims(file).claim("k"), true, "falha liberou a chave, então pode tentar de novo");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
