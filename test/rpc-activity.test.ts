import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markRpcActivity, rpcSilenceMs } from "../src/shared/rpc-activity.ts";

test("sem marca de atividade, o silêncio RPC é desconhecido (null)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rpc-act-"));
  try {
    assert.equal(rpcSilenceMs(dir, Date.now()), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markRpcActivity grava a hora e rpcSilenceMs mede o tempo desde a última linha", () => {
  const dir = mkdtempSync(join(tmpdir(), "rpc-act-"));
  try {
    markRpcActivity(dir, 1_000_000);
    assert.equal(rpcSilenceMs(dir, 1_000_000 + 4 * 60_000), 4 * 60_000);
    assert.equal(readFileSync(join(dir, "rpc-activity"), "utf8").trim(), "1000000");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markRpcActivity limita a escrita: no máximo uma gravação por segundo", () => {
  const dir = mkdtempSync(join(tmpdir(), "rpc-act-"));
  try {
    markRpcActivity(dir, 5_000);
    markRpcActivity(dir, 5_400);
    assert.equal(readFileSync(join(dir, "rpc-activity"), "utf8").trim(), "5000");
    markRpcActivity(dir, 6_100);
    assert.equal(readFileSync(join(dir, "rpc-activity"), "utf8").trim(), "6100");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// keep: telemetria best-effort: pasta sumida (tarefa encerrada) não pode lançar dentro do handler de dados do shim.
test("markRpcActivity com pasta inexistente não lança", () => {
  const gone = join(tmpdir(), `rpc-gone-${Date.now()}`);
  assert.doesNotThrow(() => markRpcActivity(gone, Date.now()));
});
