import { readJson } from "./fakes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { acquireOwnership, hasLiveOwner, releaseOwnership } from "../src/shared/lock.ts";

const ROOT = process.cwd();
function childAcquire(dir: string, runtime?: "legacy" | "durable") {
  const arg = runtime ? `, ${JSON.stringify(runtime)}` : "";
  const code = `import("./src/shared/lock.ts").then(m=>{const r=m.acquireOwnership(${JSON.stringify(dir)}${arg});console.log(JSON.stringify(r));process.exit(0)})`;
  const out = spawnSync(process.execPath, ["--import", "tsx", "-e", code], { cwd: ROOT, encoding: "utf8" });
  if (out.status !== 0) throw new Error(out.stderr);
  return JSON.parse(out.stdout.trim().split("\n").pop() as string) as {
    owner: boolean;
    holder?: { pid: number; runtime?: string; proc_start_ticks?: string | null };
  };
}

test("primeira instância vira dona; segunda instância viva não é dona", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-lock-"));
  assert.equal(acquireOwnership(dir).owner, true);
  const second = childAcquire(dir);
  assert.equal(second.owner, false, "processo filho não pode ser dono enquanto o pai vive");
  assert.equal(second.holder?.pid, process.pid);
  releaseOwnership(dir);
  assert.equal(existsSync(join(dir, "owner.json")), false);
});

test("posse de processo morto é retomada", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-lock-"));
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(dead.status, 0);
  const pidMorto = 2 ** 22 - 3;
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: pidMorto, started_at: "x" }));
  assert.equal(acquireOwnership(dir).owner, true);
  assert.equal(readJson(join(dir, "owner.json")).pid, process.pid);
  releaseOwnership(dir);
});

test("arquivo de posse corrompido não trava a instância", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-lock-"));
  writeFileSync(join(dir, "owner.json"), "{não é json");
  assert.equal(acquireOwnership(dir).owner, true);
  releaseOwnership(dir);
});

test("soltar a posse não remove o arquivo de outro processo", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-lock-"));
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.ppid, started_at: "x" }));
  assert.equal(hasLiveOwner(dir), true);
  assert.equal(acquireOwnership(dir).owner, false);
  releaseOwnership(dir);
  assert.equal(existsSync(join(dir, "owner.json")), true);
});

test("#342 lock único endurecido bloqueia legacy↔durable e registra runtime + proc_start_ticks", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-lock-rt-"));
  assert.equal(acquireOwnership(dir, "durable").owner, true);
  const ownerJson = readJson<{
    pid: number;
    runtime?: string;
    proc_start_ticks?: string | null;
  }>(join(dir, "owner.json"));
  assert.equal(ownerJson.pid, process.pid);
  assert.equal(ownerJson.runtime, "durable");
  if (process.platform === "linux") assert.match(String(ownerJson.proc_start_ticks ?? ""), /^\d+$/);

  const legacySecond = childAcquire(dir, "legacy");
  assert.equal(legacySecond.owner, false, "legacy não pode assumir enquanto durable detém o lock");
  assert.equal(legacySecond.holder?.runtime, "durable");
  releaseOwnership(dir);
  assert.equal(childAcquire(dir, "legacy").owner, true, "após release, legacy retoma sem conflito");
});

test(
  "#342 detecta PID reciclado via divergência de proc_start_ticks em Linux",
  { skip: process.platform !== "linux" },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-lock-pid-"));
    writeFileSync(
      join(dir, "owner.json"),
      JSON.stringify({ pid: process.ppid, started_at: "x", proc_start_ticks: "1", runtime: "durable" }),
    );
    assert.equal(hasLiveOwner(dir), false, "proc_start_ticks divergente indica PID reciclado");
    assert.equal(acquireOwnership(dir, "legacy").owner, true, "deve retomar posse de PID reaproveitado");
    assert.equal(readJson(join(dir, "owner.json")).pid, process.pid);
    releaseOwnership(dir);
  },
);
