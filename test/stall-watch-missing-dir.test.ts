import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StallWatch } from "../src/orchestrator/stall.ts";

// keep: RED do diretório pai: no primeiro uso o diretório de estado ainda não existe; observe precisa criá-lo e gravar sem lançar.
test("primeira observação grava o estado mesmo sem o diretório pai existir", () => {
  const root = mkdtempSync(join(tmpdir(), "stall-nodir-"));
  try {
    const file = join(root, "state", "stall-watch.json");
    const w = new StallWatch(file);
    assert.doesNotThrow(() => w.observe("t1", "saida parada", 0, 60_000), "não pode lançar ENOENT");
    assert.equal(existsSync(file), true, "o arquivo de estado é criado");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
