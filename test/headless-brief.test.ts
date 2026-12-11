import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { spawn } from "node:child_process";
import { makeHarness, writeReport } from "./fakes.ts";
import { processGone, launcherWithSocket } from "./fixtures/headless-worker.ts";
import { tmpdir } from "node:os";

// keep: lança um worker headless cujo socket aceita todo prompt e devolve as mensagens recebidas, na ordem.
async function launchAndCapturePrompts(): Promise<string[]> {
  const seen: string[] = [];
  const launcher = launcherWithSocket((rec, reply) => {
    seen.push(rec.message ?? "");
    reply({ id: rec.id, type: "response", command: "prompt", success: true });
  });
  const h = makeHarness({ extra: { launcher } });
  await h.orch.delegate({ project_path: h.project, role: "impl", request: "x", objective: "x", mode: "report" });
  await launcher.stop("");
  return seen;
}

// keep: RED do passo 7: o lançamento headless manda o brief por prompt no socket do worker; o argumento posicional do pi em rpc é descartado e nenhum turno começa.
test("lançamento headless manda o brief pelo socket do worker", async () => {
  const seen = await launchAndCapturePrompts();
  assert.equal(seen.length, 1, "um prompt de brief chega ao worker");
  assert.match(seen[0], /brief\.md/, "o prompt aponta o brief");
});

test("brief recusado pelo worker falha a tarefa, sem deixá-la running", async () => {
  const launcher = launcherWithSocket((rec, reply) =>
    reply({ id: rec.id, type: "response", command: "prompt", success: false, error: "No API key" }),
  );
  const h = makeHarness({ extra: { launcher } });
  try {
    await assert.rejects(() =>
      h.orch.delegate({ project_path: h.project, role: "impl", request: "x", objective: "x", mode: "report" }),
    );
    const failed = h.orch.owned().find((x) => x.backend === "headless");
    assert.equal(failed?.status, "failed", "brief recusado deixa a tarefa failed, não running");
    assert.match(failed?.error ?? "", /recusou o envio/, "o motivo é a recusa do brief");
  } finally {
    await launcher.stop("");
  }
});

// keep: RED do passo 7: o pi real leva ~10 s para responder ao primeiro comando (medido); o envio do brief tem que aceitar esse worker lento.
test("brief é aceito por worker que leva ~20 s para responder (pi carrega extensões)", async () => {
  const { sendPromptToWorker } = await import("../src/orchestrator/headless-send.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "slow-"));
  const server = createServer((c) => {
    c.on("data", (d) => {
      const rec = JSON.parse(d.toString().split("\n")[0]) as { id: string; type: string };
      setTimeout(() => {
        c.write(JSON.stringify({ id: rec.id, type: "response", command: rec.type, success: true }) + "\n");
      }, 20_000);
    });
  });
  await new Promise<void>((r) => server.listen(join(dir, "worker.sock"), () => r()));
  try {
    await sendPromptToWorker(dir, "brief");
  } finally {
    server.close();
  }
});

// keep: RED do passo 7 (corrida): o worker.pid é gravado antes do socket estar de pé; o brief não pode ser enviado nessa janela.
test("brief não é enviado antes do socket do worker aceitar conexão", async () => {
  const { sendPromptToWorker } = await import("../src/orchestrator/headless-send.ts");
  const { mkdtempSync, writeFileSync: wf } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "race-"));
  // keep: o pid existe, o socket só sobe 2 s depois (a janela real do shim).
  wf(join(dir, "worker.pid"), `${process.pid}\n`);
  setTimeout(() => {
    const server = createServer((c) => {
      c.on("data", (d) => {
        const rec = JSON.parse(d.toString().split("\n")[0]) as { id: string; type: string };
        c.write(JSON.stringify({ id: rec.id, type: "response", command: rec.type, success: true }) + "\n");
      });
    });
    server.listen(join(dir, "worker.sock"));
    setTimeout(() => server.close(), 15_000);
  }, 2000);
  await sendPromptToWorker(dir, "brief");
});

// keep: o brief não pode ser entregue duas vezes: se a conexão cai depois do envio, o cliente não reenvia (duplicaria o turno).
test("brief não é reenviado quando a conexão cai depois do envio", async () => {
  const { sendPromptToWorker } = await import("../src/orchestrator/headless-send.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "dup-"));
  let received = 0;
  const server = createServer((c) => {
    c.on("data", () => {
      received++;
      c.destroy(); // keep: fecha depois de receber, sem responder; o cliente não pode reenviar.
    });
  });
  await new Promise<void>((r) => server.listen(join(dir, "worker.sock"), () => r()));
  try {
    await assert.rejects(() => sendPromptToWorker(dir, "brief"));
    assert.equal(received, 1, "o brief chega uma vez, nunca duplicado");
  } finally {
    server.close();
  }
});

// keep: RED do passo 7: o pi do worker headless tem que subir em modo RPC; sem --mode rpc ele vira conversa interativa e nenhum comando JSONL é respondido.
test("o comando do worker headless sobe o pi em modo rpc", async () => {
  const { headlessLaunchCommand } = await import("../src/orchestrator/orchestrator.ts");
  const { mkdtempSync } = await import("node:fs");
  const state = mkdtempSync(join(tmpdir(), "rpc-state-"));
  const task = join(state, "tasks", "t-rpc");
  mkdirSync(task, { recursive: true });
  const cmd = headlessLaunchCommand({
    taskId: "t-rpc",
    taskDir: task,
    worktree: task,
    piArgs: ["-e", "x.ts"],
    stateDir: state,
    toolPolicy: "{}",
  });
  const piAt = cmd.indexOf("pi");
  assert.ok(piAt >= 0, "o comando chama o pi");
  assert.equal(cmd[piAt + 1], "--mode", "o pi sobe com --mode");
  assert.equal(cmd[piAt + 2], "rpc", "o modo é rpc");
});

// keep: RED do passo 7: o worker headless tem que rodar com cwd na worktree da tarefa; sem isso o pi herda o cwd do orquestrador (o repo), e a verificação de isolamento do worker recusa a tarefa.
test("o lançamento headless roda o worker com cwd na worktree da tarefa", async () => {
  const { HeadlessWorkerBackend } = await import("../src/worker/headless-backend.ts");
  const { mkdtempSync, writeFileSync: wf } = await import("node:fs");
  const state = mkdtempSync(join(tmpdir(), "cwd-state-"));
  const task = join(state, "tasks", "t-cwd");
  const wt = join(state, "wt");
  mkdirSync(task, { recursive: true });
  mkdirSync(wt, { recursive: true });
  const backend = new HeadlessWorkerBackend(false);
  const probe = join(task, "cwd.txt");
  const handle = await backend.launch({
    taskId: "t-cwd",
    taskDir: task,
    cwd: wt,
    piArgs: [],
    command: ["sh", "-c", `pwd -P > ${probe}; sleep 5`],
  });
  void wf;
  for (let i = 0; i < 40 && !existsSync(probe); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(readFileSync(probe, "utf8").trim(), wt, "o worker roda na worktree da tarefa");
  await backend.stop("t-cwd");
  void handle;
});

// keep: RED do passo 7: o runner tem que achar o tsx pelo caminho do projeto; resolver "tsx" a partir do cwd quebra quando o cwd é a worktree (sem node_modules).
test("o comando headless importa o tsx pelo caminho do projeto, não pelo nome", async () => {
  const { headlessLaunchCommand } = await import("../src/orchestrator/orchestrator.ts");
  const { mkdtempSync } = await import("node:fs");
  const state = mkdtempSync(join(tmpdir(), "tsx-state-"));
  const task = join(state, "tasks", "t-tsx");
  mkdirSync(task, { recursive: true });
  const cmd = headlessLaunchCommand({
    taskId: "t-tsx",
    taskDir: task,
    worktree: task,
    piArgs: [],
    stateDir: state,
    toolPolicy: "{}",
  });
  const i = cmd.indexOf("--import");
  assert.ok(i >= 0);
  assert.notEqual(cmd[i + 1], "tsx", "o tsx não pode ser resolvido pelo nome a partir do cwd");
  assert.match(cmd[i + 1], /node_modules\/tsx\//, "o tsx vem do node_modules do projeto");
});

// keep: RED do passo 7: o brief de lançamento headless leva o marcador [action_id:...]; sem ele a extensão não grava ack e o lançamento não fica confirmado.
test("o brief de lançamento headless carrega o marcador action_id", async () => {
  const [got] = await launchAndCapturePrompts();
  assert.match(got, /^\[action_id:[^\]]+\]/, "o brief de lançamento carrega o marcador action_id");
});

// keep: RED do passo 7: o marcador tem que carregar o id da ação, não o texto do brief (ordem dos argumentos de formatActionBody).
test("o marcador action_id carrega o id da ação, não o texto do brief", async () => {
  const [got] = await launchAndCapturePrompts();
  const id = /^\[action_id:([^\]]+)\]/.exec(got)?.[1] ?? "";
  assert.match(id, /^send:/, "o id do marcador é o id da ação (send:...)");
});

// keep: RED do passo 7: um worker headless concluído (done) cujo pi continua vivo precisa ser encerrado pelo cancel; o status não basta, o processo importa.
test("cancelar worker headless done com pi ainda vivo encerra o processo", async () => {
  const worker = spawn("sleep", ["60"], { stdio: "ignore" });
  let server: Server | null = null;
  const h = makeHarness({
    extra: {
      launcher: {
        stop: () => Promise.resolve(),
        launch: (input: { taskDir: string }) => {
          mkdirSync(input.taskDir, { recursive: true });
          writeFileSync(join(input.taskDir, "worker.pid"), `${worker.pid}\n`);
          server = createServer((c) => {
            c.on("data", (d) => {
              const rec = JSON.parse(d.toString().split("\n")[0]) as { id: string };
              c.write(JSON.stringify({ id: rec.id, type: "response", command: "prompt", success: true }) + "\n");
            });
          });
          return new Promise((resolve) => {
            server!.listen(join(input.taskDir, "worker.sock"), () =>
              resolve({ backend: "headless" as const, task_id: "x", pid: worker.pid ?? null, proc_start_ticks: null }),
            );
          });
        },
      },
    },
  });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "x",
    objective: "x",
    mode: "report",
  });
  writeReport(t.task_dir, t.task_id, { status: "done", result: "ok" }, "1");
  await h.orch.refresh(t.task_id);
  assert.equal(h.orch.get(t.task_id).status, "done");
  await h.orch.cancel(t.task_id);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(processGone(worker.pid!), true, "o pi de um worker done ainda vivo deve ser encerrado pelo cancel");
  (server as Server | null)?.close();
});

// keep: RED da revisão: `error` e `close` da mesma tentativa agendavam uma nova tentativa cada; as tentativas dobravam a cada 200 ms enquanto o socket não existia.
test("espera pelo socket sem multiplicar tentativas de conexão", async () => {
  const { sendPromptToWorker } = await import("../src/orchestrator/headless-send.ts");
  const dir = mkdtempSync(join(tmpdir(), "retry-"));
  const server = createServer((c) => {
    c.once("data", (d) => {
      const { id } = JSON.parse(String(d).trim()) as { id: string };
      c.end(`${JSON.stringify({ id, type: "response", success: true })}\n`);
    });
  });
  const sent = sendPromptToWorker(dir, "brief");
  try {
    await new Promise((r) => setTimeout(r, 3500));
    const handles = (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles().length;
    assert.ok(handles < 50, `${handles} handles ativos: tentativas se multiplicaram`);
  } finally {
    await new Promise<void>((r) => server.listen(join(dir, "worker.sock"), () => r()));
    await sent;
    server.close();
  }
});
