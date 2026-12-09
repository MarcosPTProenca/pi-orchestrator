import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";

// keep: caminho real (não dry-run) do backend headless: sobe o shim com o pi de verdade e grava o pid vivo do pi.
test("backend headless real grava o pid do pi e o pid está vivo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hb-real-"));
  const backend = new HeadlessWorkerBackend(false);
  try {
    const handle = await backend.launch({
      taskId: "t-real",
      taskDir: dir,
      command: [],
      piArgs: ["--mode", "rpc", "--no-session"],
    });
    assert.equal(handle.backend, "headless");
    assert.equal(typeof handle.pid, "number", "um lançamento real grava o pid do pi");
    assert.doesNotThrow(() => process.kill(handle.pid as number, 0), "o pid gravado deve estar vivo");
  } finally {
    await backend.stop("t-real");
    rmSync(dir, { recursive: true, force: true });
  }
});
