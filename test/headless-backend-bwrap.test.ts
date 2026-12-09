import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";

// keep: RED do lançamento real: o backend executa o comando do orquestrador e grava o pid do processo de dentro (não do bwrap, que deixa o filho órfão no SIGTERM).
// keep: teste com comando de teste (sleep) no lugar do bwrap; o bwrap real é coberto pelo E2E.
test("lançamento real executa o comando e grava o pid do processo que ele sobe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hb-bwrap-"));
  const backend = new HeadlessWorkerBackend(false);
  try {
    const handle = await backend.launch({
      taskId: "t-bw",
      taskDir: dir,
      command: ["sleep", "30"],
      piArgs: ["--mode", "rpc", "--no-session"],
    });
    assert.equal(typeof handle.pid, "number", "um lançamento real grava o pid do processo lançado");
    const cmdLine = execFileSync("ps", ["-o", "args=", "-p", String(handle.pid)], { encoding: "utf8" });
    assert.match(cmdLine, /sleep 30/, "o pid deve ser do comando lançado, não do pi");
  } finally {
    await backend.stop("t-bw");
    rmSync(dir, { recursive: true, force: true });
  }
});
