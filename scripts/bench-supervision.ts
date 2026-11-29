// keep: #303 medição repetível do trabalho periódico de supervisão (sweep) no processo interativo: loadAll, sweep e atraso do event loop, com N tarefas ativas e M arquivadas.
import { monitorEventLoopDelay } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHarness } from "../test/fakes.ts";
import { Store } from "../src/shared/store.ts";

const active = Number(process.argv[2] ?? 20);
const archived = Number(process.argv[3] ?? 200);

async function main(): Promise<void> {
  const h = makeHarness();
  for (let i = 0; i < active; i++) {
    await h.orch.delegate({
      project_path: h.project,
      role: "a",
      request: `tarefa ${i}`,
      objective: `tarefa ${i}`,
      mode: "report",
    });
  }
  const state = new Store(join(h.stateDir, "state.json")).load();
  const template = Object.values(state.tasks)[0];
  const archive: Record<string, unknown> = {};
  for (let i = 0; i < archived; i++) {
    const id = `t-arq${String(i).padStart(5, "0")}`;
    archive[id] = { ...template, task_id: id, status: "done", result: "x".repeat(400), task_dir: template.task_dir };
  }
  mkdirSync(join(h.stateDir, "archive"), { recursive: true });
  writeFileSync(join(h.stateDir, "archive", "2026-01.json"), JSON.stringify({ tasks: archive }));

  const store = new Store(join(h.stateDir, "state.json"));
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) store.loadAll();
  const loadMs = (performance.now() - t0) / 20;

  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  const s0 = performance.now();
  await h.orch.sweep();
  const sweepMs = performance.now() - s0;
  delay.disable();

  const row = {
    ativas: active,
    arquivadas: archived,
    loadAll_ms: Number(loadMs.toFixed(2)),
    sweep_ms: Number(sweepMs.toFixed(1)),
    loop_max_ms: Number((delay.max / 1e6).toFixed(1)),
    loop_p99_ms: Number((delay.percentile(99) / 1e6).toFixed(1)),
  };
  console.log(JSON.stringify(row));
}

void main();
