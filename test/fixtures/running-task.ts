import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { FactoryCore, defaultPrGateway } from "../../src/orchestrator/factory-core.ts";
import { HerdrCli } from "../../src/shared/herdr.ts";
import { join } from "node:path";
import { Store } from "../../src/shared/store.ts";
import { scopeKey } from "../../src/shared/lock.ts";
import { markRpcActivity } from "../../src/shared/rpc-activity.ts";

// keep: grava uma tarefa em execução no estado temporário; extra leva campos como worker_pid e worktree_path.
export function seedRunningTask(
  stateDir: string,
  project: string,
  taskId: string,
  extra: Record<string, unknown> = {},
): void {
  const now = new Date().toISOString();
  new Store(join(stateDir, "state.json")).mutate((s) => {
    s.tasks[taskId] = {
      task_id: taskId,
      project_id: "p",
      project_path: project,
      role: "impl",
      worker_id: "w",
      workspace_id: "",
      tab_id: "",
      pane_id: "",
      terminal_id: "",
      status: "running",
      task_dir: join(stateDir, "tasks", taskId),
      brief_path: "",
      created_at: now,
      updated_at: now,
      owner_key: scopeKey(project),
      ...extra,
    } as never;
  });
}

// keep: núcleo real com o Herdr ausente; o sink padrão descarta os avisos.
export function coreWithoutHerdr(
  sink: ConstructorParameters<typeof FactoryCore>[0] = { sendMessage: () => undefined, appendEntry: () => undefined },
): FactoryCore {
  return new FactoryCore(sink, defaultPrGateway, { herdr: new HerdrCli("/nonexistent-herdr-bin") });
}

// keep: estado temporário com PI_ORCH_STATE_DIR apontando para ele; restore() desfaz o ambiente e apaga o diretório.
export function tempOrchState(prefix: string): {
  root: string;
  stateDir: string;
  project: string;
  restore: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(root, "state");
  const project = join(root, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  const saved = process.env.PI_ORCH_STATE_DIR;
  process.env.PI_ORCH_STATE_DIR = stateDir;
  return {
    root,
    stateDir,
    project,
    restore: () => {
      if (saved === undefined) delete process.env.PI_ORCH_STATE_DIR;
      else process.env.PI_ORCH_STATE_DIR = saved;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// keep: marca o stream RPC recente numa tarefa headless: o shim gravaria isso a cada linha do pi.
export function seedRpcActivity(taskDir: string, now: number): void {
  mkdirSync(taskDir, { recursive: true });
  markRpcActivity(taskDir, now);
}
