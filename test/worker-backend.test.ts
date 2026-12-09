import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessWorkerBackend } from "../src/orchestrator/headless-worker-backend.ts";
import { HerdrWorkerBackend } from "../src/orchestrator/worker-backend.ts";
import type { WorkerHandle } from "../src/shared/always-on-contracts.ts";
import { Store } from "../src/shared/store.ts";
import { FakeHerdr, makeHarness, writeReport } from "./fakes.ts";

async function openHerdr() {
  const herdr = new FakeHerdr();
  const backend = new HerdrWorkerBackend(herdr);
  const handle = await backend.open({
    cwd: "/tmp/wt",
    label: "worker-1",
    projected: false,
    workspaceId: "w1",
    taskId: "t1",
  });
  return { herdr, backend, handle };
}

test("HerdrWorkerBackend abre a superfície do worker e devolve o handle com pane e tab", async () => {
  const { herdr, handle } = await openHerdr();
  assert.equal(handle.backend, "herdr");
  assert.ok(handle.pane?.pane_id);
  assert.ok(handle.pane?.tab_id);
  assert.equal(herdr.opsOf("createTab").length, 1);
});

test("HerdrWorkerBackend envia mensagem ao pane do handle", async () => {
  const { herdr, backend, handle } = await openHerdr();
  await backend.send(handle, "olá");
  assert.deepEqual(herdr.opsOf("prompt").at(-1)?.args, { target: handle.pane?.pane_id, text: "olá" });
});

test("resposta a uma tarefa bloqueada passa pelo WorkerBackend injetado", async () => {
  const sent: { handle: WorkerHandle; text: string }[] = [];
  const backend = {
    open: () => Promise.reject(new Error("não usado nesta rota")),
    send: (handle: WorkerHandle, text: string) => {
      sent.push({ handle, text });
      return Promise.resolve();
    },
  };
  const h = makeHarness({ extra: { workerBackend: backend } });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "a",
    request: "x",
    objective: "y",
    mode: "direct-pr",
  });
  writeReport(t.task_dir, t.task_id, { status: "blocked", question: "Reutilizar qual contrato?" }, "1");
  await h.orch.refresh(t.task_id);
  await h.orch.answer(t.task_id, "use o contrato v2");
  assert.equal(sent.length, 1, "a resposta passa pelo backend injetado");
  assert.equal(sent[0].text, "use o contrato v2");
  assert.equal(sent[0].handle.pane?.pane_id, t.pane_id);
});

test("HeadlessWorkerBackend sobe pi --mode rpc e responde a um comando pelo stdin", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "hw-state-"));
  const agentDir = mkdtempSync(join(tmpdir(), "hw-agent-"));
  const taskDir = join(stateDir, "tasks", "t9");
  mkdirSync(taskDir, { recursive: true });
  const backend = new HeadlessWorkerBackend();
  const handle = await backend.open({
    cwd: taskDir,
    label: "w",
    projected: false,
    workspaceId: "w",
    taskId: "t9",
    taskDir,
    stateDir,
    piArgs: ["--no-session"],
    env: { PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(handle.backend, "headless");
  assert.ok(handle.pid && handle.pid > 0, "pid do pi é gravado");
  const answer = await backend.command(handle, { type: "bash", command: "echo ola-headless" });
  assert.equal(answer.success, true);
  assert.match(String((answer.data as { output?: string }).output), /ola-headless/);
  await backend.close(handle);
});

test("HeadlessWorkerBackend.close encerra o processo do worker e o pid gravado é o do pi", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "hw-close-"));
  const agentDir = mkdtempSync(join(tmpdir(), "hw-agent-"));
  const taskDir = join(stateDir, "tasks", "t10");
  mkdirSync(taskDir, { recursive: true });
  const backend = new HeadlessWorkerBackend();
  const handle = await backend.open({
    cwd: taskDir,
    label: "w",
    projected: false,
    workspaceId: "w",
    taskId: "t10",
    taskDir,
    stateDir,
    piArgs: ["--no-session"],
    env: { PI_CODING_AGENT_DIR: agentDir },
  });
  const comm = execFileSync("ps", ["-o", "comm=", "-p", String(handle.pid)])
    .toString()
    .trim();
  assert.notEqual(comm, "bwrap", "o pid gravado é o do pi, não o do bwrap");
  await backend.close(handle);
  await new Promise((r) => setTimeout(r, 1000));
  assert.throws(() => process.kill(handle.pid!, 0), "processo do worker deve sair no close");
});

// keep: monta uma tarefa com backend headless e pid informados, direto no registro, como o lançamento headless gravará.
async function headlessTask(pid: number, procStartTicks: string | null) {
  const h = makeHarness();
  const t = await h.orch.delegate({ project_path: h.project, role: "a", request: "x", objective: "y", mode: "report" });
  new Store(join(h.stateDir, "state.json")).mutate((s) => {
    const x = s.tasks[t.task_id];
    x.worker_backend = "headless";
    x.worker_pid = pid;
    x.worker_proc_start_ticks = procStartTicks;
  });
  return { h, t };
}

test("tarefa headless viva não vira lost no refresh, mesmo sem pane no Herdr (fatia 2b)", async () => {
  const { h, t } = await headlessTask(process.pid, null);
  h.herdr.panesList = [];
  h.clock.ms += 5 * 60_000;
  await h.orch.refresh(t.task_id);
  assert.notEqual(h.orch.get(t.task_id).status, "lost", "worker headless vivo não é lost");
});

test("tarefa headless com processo morto vira lost no refresh (fatia 2b)", async () => {
  const { h, t } = await headlessTask(2_147_483_646, null);
  h.herdr.panesList = [];
  h.clock.ms += 5 * 60_000;
  await h.orch.refresh(t.task_id);
  assert.equal(h.orch.get(t.task_id).status, "lost", "processo headless morto é lost");
});

test("pid reaproveitado por outro processo não conta como worker vivo (proc_start_ticks, fatia 2b)", async () => {
  const { h, t } = await headlessTask(process.pid, "0");
  h.herdr.panesList = [];
  h.clock.ms += 5 * 60_000;
  await h.orch.refresh(t.task_id);
  assert.equal(h.orch.get(t.task_id).status, "lost", "pid vivo com start_ticks diferente é outro processo");
});

test("cancelar tarefa headless viva encerra o processo do worker (fatia 2b)", async () => {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  const { h, t } = await headlessTask(child.pid ?? 0, null);
  await h.orch.cancel(t.task_id);
  await new Promise((r) => setTimeout(r, 300));
  let alive = true;
  try {
    process.kill(child.pid!, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, "processo do worker deve ter sido encerrado pelo cancel");
});

test("saída tardia do worker após close não derruba o processo (write after end)", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "late-state-"));
  const taskDir = join(stateDir, "tasks", "t-late");
  mkdirSync(taskDir, { recursive: true });
  const backend = new HeadlessWorkerBackend();
  const handle = await backend.open({
    cwd: taskDir,
    label: "w",
    projected: false,
    workspaceId: "w",
    taskId: "t-late",
    taskDir,
    stateDir,
    piArgs: ["--no-session"],
    env: { PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), "late-agent-")) },
  });
  const pending = backend.command(handle, { type: "get_state" }).catch(() => undefined);
  await backend.close(handle);
  await pending;
  await new Promise((r) => setTimeout(r, 1500));
  const exited = await new Promise<boolean>((resolve) => {
    try {
      process.kill(handle.pid!, 0);
      resolve(false);
    } catch {
      resolve(true);
    }
  });
  assert.equal(exited, true, "processo do worker encerrado e sem exceção não tratada");
});
