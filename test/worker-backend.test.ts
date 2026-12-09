import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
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

test("tarefa headless com processo morto vira lost sem citar Herdr (fatia 2b e 4)", async () => {
  const { h, t } = await headlessTask(2_147_483_646, null);
  h.herdr.panesList = [];
  h.clock.ms += 5 * 60_000;
  await h.orch.refresh(t.task_id);
  const lost = h.orch.get(t.task_id);
  assert.equal(lost.status, "lost", "processo headless morto é lost");
  assert.doesNotMatch(lost.error ?? "", /Herdr/, "worker headless perdido não deve citar Herdr");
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

test("worker headless ocioso (último evento agent_settled) aceita envio sem pane do Herdr (fatia 2d)", async () => {
  const backend = new HeadlessWorkerBackend();
  const h = makeHarness({ extra: { headlessBackend: backend } });
  const t = await h.orch.delegate({ project_path: h.project, role: "a", request: "x", objective: "y", mode: "report" });
  writeReport(t.task_dir, t.task_id, { status: "done", result: "ok" }, "1");
  await h.orch.refresh(t.task_id);
  const handle = await backend.open({
    cwd: t.task_dir,
    label: "w",
    projected: false,
    workspaceId: "w",
    taskId: t.task_id,
    taskDir: t.task_dir,
    stateDir: h.stateDir,
    piArgs: ["--no-session"],
    env: { PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), "idle-agent-")) },
  });
  new Store(join(h.stateDir, "state.json")).mutate((s) => {
    const x = s.tasks[t.task_id];
    x.worker_backend = "headless";
    x.worker_pid = handle.pid;
  });
  writeFileSync(join(t.task_dir, "worker.jsonl"), '{"type":"turn_end"}\n{"type":"agent_settled"}\n');
  h.herdr.panesList = [];
  await assert.doesNotReject(() => h.orch.send(t.task_id, "corrija o teste"), "envio a worker ocioso não é recusado");
  await backend.close(handle);
});

test("worker headless ainda em turno (último evento não é agent_settled) recusa envio (fatia 2d)", async () => {
  const { h, t } = await headlessTask(process.pid, null);
  writeReport(t.task_dir, t.task_id, { status: "done", result: "ok" }, "1");
  await h.orch.refresh(t.task_id);
  writeFileSync(join(t.task_dir, "worker.jsonl"), '{"type":"agent_settled"}\n{"type":"turn_start"}\n');
  h.herdr.panesList = [];
  await assert.rejects(() => h.orch.send(t.task_id, "corrija"), /não está disponível e ocioso/);
});

test("worker headless ocioso sem relatório vira failed após o limite (fatia 2d)", async () => {
  const { h, t } = await headlessTask(process.pid, null);
  writeFileSync(join(t.task_dir, "worker.jsonl"), '{"type":"agent_settled"}\n');
  h.herdr.panesList = [];
  h.clock.ms += 1 * 60_000;
  await h.orch.refresh(t.task_id);
  h.clock.ms += 15 * 60_000;
  await h.orch.refresh(t.task_id);
  assert.equal(h.orch.get(t.task_id).status, "failed", "ocioso sem relatório falha após o limite");
});

test("delegate com backend headless lança pelo WorkerBackend e não cria aba no Herdr (fatia 2d)", async () => {
  const opened: { taskId: string }[] = [];
  const sent: string[] = [];
  const fake = {
    open: (input: { taskId: string }) => {
      opened.push({ taskId: input.taskId });
      return Promise.resolve({
        backend: "headless" as const,
        task_id: input.taskId,
        pid: process.pid,
        proc_start_ticks: null,
        pane: null,
      });
    },
    command: (_handle: unknown, cmd: { message?: string }) => {
      sent.push(cmd.message ?? "");
      return Promise.resolve({ id: "x", type: "response", command: "prompt", success: true });
    },
    close: () => Promise.resolve(),
  };
  const h = makeHarness({ extra: { headlessBackend: fake } as never });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "a",
    request: "x",
    objective: "y",
    mode: "report",
    worker_backend: "headless",
  } as never);
  assert.equal(opened.length, 1, "lançamento passou pelo backend headless");
  assert.equal(h.herdr.opsOf("createTab").length, 0, "nenhuma aba do Herdr foi criada");
  assert.equal(h.orch.get(t.task_id).worker_backend, "headless");
  assert.equal(h.orch.get(t.task_id).worker_pid, process.pid);
  assert.equal(sent.length, 1, "o brief foi enviado por prompt pós-start");
  assert.match(sent[0], /brief\.md/);
});

test("merge prefere tarefa headless viva sobre a morta mais recente, sem usar tab_id (fatia 4)", async () => {
  const { pickLatestPrTask } = await import("../src/orchestrator/merge.ts");
  const pr = "https://github.com/o/r/pull/9";
  const base = {
    source: pr,
    artifacts: [],
    project_path: "/p",
    status: "done",
    notified: true,
    tab_id: "",
    pane_id: "",
    terminal_id: "",
  };
  const morta = {
    ...base,
    task_id: "t-morta",
    updated_at: "2026-12-09T12:00:00Z",
    worker_backend: "headless" as const,
    worker_pid: 2_147_483_646,
  };
  const viva = {
    ...base,
    task_id: "t-viva",
    updated_at: "2026-12-01T12:00:00Z",
    worker_backend: "headless" as const,
    worker_pid: process.pid,
  };
  const escolhida = pickLatestPrTask([morta, viva] as never, { owner: "o", name: "r", number: 9 });
  assert.equal(escolhida?.task_id, "t-viva", "tarefa com processo vivo deve ser preferida");
});

test("tarefa headless em done sem aba não fica sem motivo de ociosidade (fatia 4)", async () => {
  const { whyNotIdle } = await import("../src/orchestrator/idle.ts");
  const headless = {
    task_id: "t-h",
    status: "done",
    notified: true,
    tab_id: "",
    pane_id: "",
    terminal_id: "",
    source: "https://github.com/o/r/pull/9",
    artifacts: [],
    worker_backend: "headless" as const,
    worker_pid: 2_147_483_646,
  };
  const reason = whyNotIdle(headless as never, { tabIds: new Set(), panes: [] });
  assert.notEqual(reason, "sem tab registrada", "tarefa headless não se explica pela ausência de aba");
});

test("critério de vida e ociosidade headless vive em um único módulo compartilhado (fatia 4)", async () => {
  const mod = await import("../src/shared/headless-liveness.ts");
  assert.equal(typeof mod.processAlive, "function");
  assert.equal(typeof mod.headlessSettled, "function");
});

test("orch_logs de worker headless lê worker.jsonl com máscara de segredo, sem pane (fatia 4)", async () => {
  const { h, t } = await headlessTask(process.pid, null);
  writeFileSync(
    join(t.task_dir, "worker.jsonl"),
    '{"type":"message_end","text":"ola"}\n{"type":"x","token":"sk-abcdef1234567890abcdef"}\n',
  );
  h.herdr.panesList = [];
  const out = await h.orch.logs(t.task_id, 10);
  assert.match(out, /message_end/, "lê o stream do worker headless");
  assert.doesNotMatch(out, /sk-abcdef1234567890abcdef/, "segredo do stream é mascarado");
});
