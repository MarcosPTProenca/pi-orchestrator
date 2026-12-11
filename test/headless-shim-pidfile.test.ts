import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// keep: o shim grava os eventos de turno (agent_start, agent_settled) em turns.jsonl. Usa um pi falso que emite essas linhas, para não depender de credencial de modelo.
test("o shim grava agent_start e agent_settled em turns.jsonl (pi falso, sem LLM)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-turns-"));
  const sock = join(dir, "worker.sock");
  const fake = join(dir, "fake-pi.mjs");
  writeFileSync(
    fake,
    'process.stdout.write(JSON.stringify({type:"agent_start"})+"\\n"); process.stdout.write(JSON.stringify({type:"agent_settled"})+"\\n"); setInterval(()=>{}, 1000);\n',
  );
  const shim = new HeadlessShim({ socketPath: sock, piArgs: [], piCommand: process.execPath, piCommandArgs: [fake] });
  try {
    await shim.start();
    const turns = join(dir, "turns.jsonl");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(existsSync(turns) && readFileSync(turns, "utf8").includes("agent_settled"))) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(existsSync(turns), true, "turns.jsonl gravado");
    assert.match(readFileSync(turns, "utf8"), /agent_start/);
    assert.match(readFileSync(turns, "utf8"), /agent_settled/);
  } finally {
    await shim.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// keep: RED do passo 7: o shim sai quando o pi sai; sem isso o runner e o sandbox ficam vivos depois do pi morrer (vazamento).
test("o shim termina quando o pi termina", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-exit-"));
  const sock = join(dir, "worker.sock");
  const shim = new HeadlessShim({
    socketPath: sock,
    piArgs: ["--mode", "rpc"],
    piCommand: process.execPath,
    piCommandArgs: ["-e", "setTimeout(()=>{}, 300)"],
  });
  let exited = false;
  shim.onExit(() => {
    exited = true;
  });
  try {
    await shim.start();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !exited) await new Promise((r) => setTimeout(r, 100));
    assert.equal(exited, true, "o shim sinaliza saída quando o pi termina");
  } finally {
    await shim.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
