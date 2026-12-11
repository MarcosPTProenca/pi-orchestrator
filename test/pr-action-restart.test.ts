import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrActionWatch } from "../src/orchestrator/pr-watch.ts";

// keep: RED: depois de restart, uma ação de PR já enviada para o mesmo head não pode ser enviada de novo.
test("ação já enviada para o mesmo head não se repete depois de reiniciar", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-restart-"));
  try {
    const file = join(dir, "pr-actions.json");
    const before = new PrActionWatch(file);
    assert.equal(before.shouldAct("t1", "abc", true, "ci"), true);
    before.markActed("t1", "abc", "ci");

    const after = new PrActionWatch(file);
    assert.equal(after.shouldAct("t1", "abc", true, "ci"), false, "o restart não pode repetir a ação");
    assert.equal(after.shouldAct("t1", "novo", true, "ci"), true, "novo head volta a agir");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PR inativa limpa a marca persistida: nova ocorrência age depois do restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-restart-"));
  try {
    const file = join(dir, "pr-actions.json");
    const w = new PrActionWatch(file);
    w.markActed("t1", "abc", "ci");
    w.shouldAct("t1", "abc", false, "ci");
    const after = new PrActionWatch(file);
    assert.equal(after.shouldAct("t1", "abc", true, "ci"), true, "inativa limpou a marca");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
