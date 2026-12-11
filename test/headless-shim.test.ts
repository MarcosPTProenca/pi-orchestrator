import { connect } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessShim } from "../src/worker/headless-shim.ts";

isolatePiAgentDir("shim");
import { sendToShim } from "./fixtures/shim-client.ts";
import { isolatePiAgentDir } from "./fixtures/pi-agent-dir.ts";

// keep: RED da sobrevivência (passo 3 da F1): o shim mantém o pi vivo quando o cliente (orquestrador) cai, e um novo cliente reconecta no mesmo socket.
// keep: o pi real roda aqui (sem bwrap); o teste mede o protocolo e o ciclo de vida, não o isolamento.
// keep: a resposta do pi tem success; o tipo mínimo basta para a asserção sem any.
function parseResponse(line: string): { success: boolean } {
  return JSON.parse(line) as { success: boolean };
}

test("o pi sobrevive à queda do cliente e responde a um cliente novo no mesmo socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-"));
  const sock = join(dir, "worker.sock");
  const shim = new HeadlessShim({ socketPath: sock, piArgs: ["--mode", "rpc", "--no-session"] });
  try {
    await shim.start();
    // keep: primeiro cliente pede estado e some (simula queda do orquestrador).
    const first = parseResponse(await sendToShim(sock, { id: "a", type: "get_state" }));
    assert.equal(first.success, true);
    // keep: o pi continua vivo mesmo sem cliente.
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(shim.piAlive(), true, "o pi não pode morrer com a queda do cliente");
    // keep: segundo cliente reconecta e o pi ainda responde.
    const second = parseResponse(await sendToShim(sock, { id: "b", type: "get_state" }));
    assert.equal(second.success, true, "reconexão no mesmo socket deve funcionar");
  } finally {
    await shim.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// keep: uma linha inválida de um cliente não pode derrubar o processo do shim (o worker morreria com ele).
test("linha não JSON enviada ao socket não derruba o shim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-bad-"));
  const sock = join(dir, "worker.sock");
  const shim = new HeadlessShim({ socketPath: sock, piArgs: ["--mode", "rpc", "--no-session"] });
  try {
    await shim.start();
    await new Promise<void>((resolve, reject) => {
      const c = connect(sock);
      c.on("connect", () => c.end("isto não é json\n", () => resolve()));
      c.on("error", reject);
    });
    const ok = parseResponse(await sendToShim(sock, { id: "c", type: "get_state" }));
    assert.equal(ok.success, true, "o shim segue respondendo depois de uma linha inválida");
  } finally {
    await shim.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// keep: o shim grava a atividade do stream RPC na pasta da tarefa (a pasta do socket): o orquestrador lê isso para não confundir worker ativo com travado.
test("o shim grava a hora da última linha do pi na pasta da tarefa", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-act-"));
  const sock = join(dir, "worker.sock");
  const shim = new HeadlessShim({ socketPath: sock, piArgs: ["--mode", "rpc", "--no-session"] });
  try {
    await shim.start();
    const before = Date.now();
    parseResponse(await sendToShim(sock, { id: "act", type: "get_state" }));
    const marked = Number(readFileSync(join(dir, "rpc-activity"), "utf8").trim());
    assert.ok(marked >= before - 1000, "a marca tem que ser recente");
  } finally {
    await shim.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
