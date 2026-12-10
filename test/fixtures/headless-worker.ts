import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHarness, writeReport } from "../fakes.ts";
import { Store } from "../../src/shared/store.ts";

// keep: launcher falso que grava worker.pid como o shim faria, para o lançamento não esperar o timeout.
export function launcherFor(pid: number | null) {
  return {
    launch: (input: { taskDir: string }) => {
      mkdirSync(input.taskDir, { recursive: true });
      if (pid) writeFileSync(join(input.taskDir, "worker.pid"), `${pid}\n`);
      return Promise.resolve({ backend: "headless" as const, task_id: "x", pid, proc_start_ticks: null });
    },
    // keep: o processo é do teste, não do backend; stop não tem o que encerrar.
    stop: () => Promise.resolve(),
  };
}

// keep: sobe um worker headless de mentira (sleep) já lançado pelo orquestrador; sem relatório, para o teste decidir o estado.
export async function launchedHeadless() {
  const worker = spawn("sleep", ["60"], { stdio: "ignore" });
  const h = makeHarness({ extra: { launcher: launcherFor(worker.pid ?? null) } });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "x",
    objective: "x",
    mode: "report",
  });
  return { worker, h, t };
}

// keep: worker headless com a tarefa já em done e ociosa, se pedido pelo stream de turnos.
export async function headlessDoneWorker(turns?: string) {
  const { worker, h, t } = await launchedHeadless();
  writeReport(t.task_dir, t.task_id, { status: "done", result: "ok" }, "1");
  await h.orch.refresh(t.task_id);
  new Store(join(h.stateDir, "state.json")).mutate((s) => {
    s.tasks[t.task_id].backend = "headless";
  });
  if (turns !== undefined) writeFileSync(join(t.task_dir, "turns.jsonl"), turns);
  return { worker, h, t };
}

// keep: verdadeiro se o processo já não existe (sinal 0 falha com ESRCH).
export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}
