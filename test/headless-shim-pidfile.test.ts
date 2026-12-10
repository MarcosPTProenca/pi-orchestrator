import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessShim } from "../src/worker/headless-shim.ts";

// keep: RED da opção B: o shim grava worker.pid na pasta do socket com o pid do pi que ele spawna, para o orquestrador conferir a vida do pi (não do bwrap nem do runner).
test("o shim grava worker.pid com o pid do pi que ele spawnou", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-pid-"));
  const sock = join(dir, "worker.sock");
  const shim = new HeadlessShim({ socketPath: sock, piArgs: ["--mode", "rpc", "--no-session"] });
  try {
    await shim.start();
    const pidFile = join(dir, "worker.pid");
    assert.equal(existsSync(pidFile), true, "worker.pid gravado ao subir o pi");
    assert.equal(Number(readFileSync(pidFile, "utf8").trim()), shim.pid(), "o arquivo tem o pid do pi spawnado");
  } finally {
    await shim.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
