import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { makeHarness } from "./fakes.ts";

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
