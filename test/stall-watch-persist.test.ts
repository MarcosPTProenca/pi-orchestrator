import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StallWatch } from "../src/orchestrator/stall.ts";

// keep: RED do travamento durável: com arquivo de estado, reabrir o StallWatch (restart) mantém o marco de início e o alerta vem no fim do intervalo original.
test("restart mantém o marco do travamento: o alerta vem no fim do intervalo original", () => {
  const dir = mkdtempSync(join(tmpdir(), "stall-persist-"));
  try {
    const file = join(dir, "stall.json");
    const afterMs = 10 * 60_000;
    const before = new StallWatch(file);
    assert.equal(before.observe("t1", "saida parada", 0, afterMs), false, "primeira observação não alerta");
    const after = new StallWatch(file);
    assert.equal(
      after.observe("t1", "saida parada", afterMs, afterMs),
      true,
      "após restart, o alerta vem no fim do intervalo original",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
