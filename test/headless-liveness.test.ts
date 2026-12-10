import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { makeHarness } from "./fakes.ts";
import { Store } from "../src/shared/store.ts";
import { join } from "node:path";

type Launch = (input: {
  taskDir: string;
}) => Promise<{ backend: "headless"; task_id: string; pid: number | null; proc_start_ticks: null }>;

// keep: monta o orquestrador com um launcher falso; o teste não gasta LLM e não depende do pi real.
async function delegateWith(launch: Launch) {
  const h = makeHarness({ extra: { launcher: { launch } } });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "x",
    objective: "x",
    mode: "report",
  });
  return { rec: h.orch.get(t.task_id), taskDir: t.task_dir };
}

// keep: RED do passo 2: o registro guarda o pid do processo do worker e os ticks dele (reaproveitamento de pid).
test("lançamento headless grava o pid do worker real e proc_start_ticks", async () => {
  const worker = spawn("sleep", ["60"], { stdio: "ignore" });
  const { rec } = await delegateWith(() =>
    Promise.resolve({ backend: "headless", task_id: "x", pid: worker.pid ?? null, proc_start_ticks: null }),
  );
  assert.equal(rec.backend, "headless");
  assert.equal(rec.worker_pid, worker.pid, "pid registrado é o do worker");
  assert.ok(rec.worker_proc_start_ticks, "proc_start_ticks gravado no lançamento");
  const ticks = execFileSync("awk", ["{print $22}", `/proc/${worker.pid}/stat`])
    .toString()
    .trim();
  assert.equal(rec.worker_proc_start_ticks, ticks, "ticks gravados são os do processo");
  worker.kill();
});

// keep: o shim grava worker.pid com o pid do pi; o registro tem que usar esse pid, não o do launcher bwrap.
test("worker_pid registrado é o do pi (lido de worker.pid), não o do launcher bwrap", async () => {
  const piStandIn = spawn("sleep", ["60"], { stdio: "ignore" });
  const launcherPid = spawn("sleep", ["60"], { stdio: "ignore" });
  const { rec } = await delegateWith((input) => {
    mkdirSync(input.taskDir, { recursive: true });
    writeFileSync(`${input.taskDir}/worker.pid`, `${piStandIn.pid}\n`);
    return Promise.resolve({ backend: "headless", task_id: "x", pid: launcherPid.pid ?? null, proc_start_ticks: null });
  });
  assert.equal(rec.worker_pid, piStandIn.pid, "pid registrado é o do pi, não o do launcher");
  piStandIn.kill();
  launcherPid.kill();
});

// keep: o shim grava worker.pid ao subir o pi; o launcher falso faz o mesmo, para o lançamento não esperar o timeout.
function launcherFor(pid: number | null) {
  return {
    launch: (input: { taskDir: string }) => {
      mkdirSync(input.taskDir, { recursive: true });
      if (pid) writeFileSync(join(input.taskDir, "worker.pid"), `${pid}\n`);
      return Promise.resolve({ backend: "headless" as const, task_id: "x", pid, proc_start_ticks: null });
    },
  };
}

// keep: monta um worker headless com o pid dado, deixa o relógio passar e devolve o status depois do refresh.
async function statusAfterRefresh(pid: number | null, mutate?: (t: string, store: Store) => void): Promise<string> {
  const h = makeHarness({
    extra: {
      launcher: launcherFor(pid),
    },
  });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "x",
    objective: "x",
    mode: "report",
  });
  if (mutate) mutate(t.task_id, new Store(join(h.stateDir, "state.json")));
  h.herdr.panesList = [];
  h.clock.ms += 5 * 60_000;
  await h.orch.refresh(t.task_id);
  return h.orch.get(t.task_id).status;
}

// keep: RED do passo 3: a vida de um worker headless vem do processo registrado (pid + proc_start_ticks), não do pane do Herdr.
test("worker headless vivo não vira lost no refresh, mesmo sem pane no Herdr", async () => {
  const worker = spawn("sleep", ["60"], { stdio: "ignore" });
  const status = await statusAfterRefresh(worker.pid ?? null);
  assert.notEqual(status, "lost", "worker headless vivo não é lost");
  worker.kill();
});

test("worker headless com pid morto vira lost no refresh", async () => {
  const worker = spawn("sleep", ["0"], { stdio: "ignore" });
  await new Promise((r) => worker.on("exit", r));
  assert.equal(await statusAfterRefresh(worker.pid ?? null), "lost", "processo morto é lost");
});

test("pid reaproveitado (start_ticks diferente) conta como worker morto", async () => {
  const worker = spawn("sleep", ["60"], { stdio: "ignore" });
  // keep: simula reaproveitamento de pid: o registro guarda ticks de um processo que já não é este.
  const status = await statusAfterRefresh(worker.pid ?? null, (taskId, store) => {
    store.mutate((s) => {
      s.tasks[taskId].worker_proc_start_ticks = "1";
    });
  });
  assert.equal(status, "lost", "pid reaproveitado é outro processo");
  worker.kill();
});

// keep: worker headless com o stream de turnos dado; o relógio passa do limite de ociosidade e devolve o status.
async function idleStatusAfter(turns: string): Promise<string> {
  const worker = spawn("sleep", ["60"], { stdio: "ignore" });
  const h = makeHarness({ extra: { launcher: launcherFor(worker.pid ?? null) } });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "x",
    objective: "x",
    mode: "report",
  });
  writeFileSync(join(t.task_dir, "turns.jsonl"), turns);
  h.herdr.panesList = [];
  h.clock.ms += 1 * 60_000;
  await h.orch.refresh(t.task_id);
  h.clock.ms += 15 * 60_000;
  await h.orch.refresh(t.task_id);
  const status = h.orch.get(t.task_id).status;
  worker.kill();
  return status;
}

// keep: RED do passo 4: o relógio ocioso de worker headless corre pelo agent_settled do stream, não pelo pane (que não existe).
test("worker headless ocioso (último evento agent_settled) sem relatório vira failed após o limite", async () => {
  assert.equal(
    await idleStatusAfter('{"type":"agent_settled"}\n'),
    "failed",
    "ocioso sem relatório falha após o limite",
  );
});

// keep: o lado oposto do passo 4: worker ainda em turno (último evento agent_start) não pode falhar por ociosidade.
test("worker headless em turno (último evento agent_start) não falha por ociosidade", async () => {
  assert.equal(
    await idleStatusAfter('{"type":"agent_settled"}\n{"type":"agent_start"}\n'),
    "running",
    "trabalhando não é ocioso",
  );
});
