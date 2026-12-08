import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerSandboxArgs } from "../src/shared/worker-sandbox.ts";

// keep: sonda do bwrap em um PATH controlado: um bwrap de teste que responde devagar (ou não existe), para separar lentidão de ausência.
// keep: este arquivo NÃO é o E2E com bwrap real; só testa a decisão de aceitar ou recusar a sonda.
function workspace(): { root: string; state: string; task: string } {
  const root = mkdtempSync(join(tmpdir(), "sandbox-probe-"));
  const state = join(root, "state");
  const task = join(state, "tasks", "t-1");
  mkdirSync(task, { recursive: true });
  return { root, state, task };
}

function fakeBwrap(dir: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bwrap"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "bwrap"), 0o755);
}

test("sonda do bwrap lenta mas funcional é aceita (não vira 'bwrap obrigatório')", () => {
  const ws = workspace();
  const bin = join(ws.root, "bin");
  // keep: 6 s passa do timeout atual da sonda (5 s); um bwrap que responde com exit 0 é funcional.
  fakeBwrap(bin, "sleep 6\nexit 0");
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    const args = workerSandboxArgs(ws.state, ws.task, ["pi"]);
    assert.equal(args[0], "bwrap");
  } finally {
    process.env.PATH = saved;
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test("CARACTERIZAÇÃO: sem bwrap no PATH, a sonda recusa com a mensagem de ausência", () => {
  const ws = workspace();
  const empty = join(ws.root, "empty");
  mkdirSync(empty);
  const saved = process.env.PATH;
  process.env.PATH = empty;
  try {
    assert.throws(() => workerSandboxArgs(ws.state, ws.task, ["pi"]), /bubblewrap \(bwrap\) é obrigatório/);
  } finally {
    process.env.PATH = saved;
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test("sonda que estoura o tempo diz 'estourou <timeout> s', não 'falhou'", () => {
  const ws = workspace();
  const bin = join(ws.root, "bin");
  // keep: bwrap de teste dorme 3 s; com timeout de 200 ms a sonda estoura (ETIMEDOUT). Usa a fatia injetável da sonda.
  fakeBwrap(bin, "sleep 3\nexit 0");
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    assert.throws(
      () => workerSandboxArgs(ws.state, ws.task, ["pi"], { probeTimeoutMs: 200 }),
      /bubblewrap \(bwrap\) é obrigatório.*estourou 0.2 s/,
    );
  } finally {
    process.env.PATH = saved;
    rmSync(ws.root, { recursive: true, force: true });
  }
});
