import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WakeQueue } from "../src/orchestrator/wake-queue.ts";

// keep: RED da fila durável: o mesmo wake enfileirado duas vezes vira um só, mesmo depois de reabrir a fila (restart).
test("mesmo lifecycle_id enfileirado duas vezes vira um aviso, inclusive após reabrir a fila", () => {
  const dir = mkdtempSync(join(tmpdir(), "wq-"));
  try {
    const file = join(dir, "wakes.json");
    const a = new WakeQueue(file);
    a.enqueue({ lifecycle_id: "lc-1", kind: "worker_stalled", task_id: "t-1" });
    a.enqueue({ lifecycle_id: "lc-1", kind: "worker_stalled", task_id: "t-1" });
    assert.equal(a.pending().length, 1, "dedup na mesma instância");
    const b = new WakeQueue(file);
    b.enqueue({ lifecycle_id: "lc-1", kind: "worker_stalled", task_id: "t-1" });
    assert.equal(b.pending().length, 1, "dedup depois de reabrir (restart)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
