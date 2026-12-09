import { spawn, type ChildProcess } from "node:child_process";
import type { WorkerBackend, WorkerHandle } from "../shared/always-on-contracts.ts";
import { workerBackendFrom } from "../shared/worker-backend.ts";
export { workerBackendFrom };

export interface HeadlessLaunch {
  readonly taskId: string;
  readonly taskDir: string;
  readonly piArgs: string[];
  readonly command: string[];
}

// keep: comando registrado para o teste enxergar o lançamento exato sem subir o pi.
export interface RecordedLaunch {
  readonly taskId: string;
  readonly command: string;
}

// keep: o backend executa o comando do orquestrador (bwrap + runner). O processo vira líder de grupo, para o stop encerrar o sandbox e o que ele subiu.
export class HeadlessWorkerBackend implements WorkerBackend {
  private readonly children = new Map<string, ChildProcess>();
  readonly recorded: RecordedLaunch[] = [];

  constructor(private readonly dryRun: boolean = false) {}

  async launch(launch: HeadlessLaunch): Promise<WorkerHandle> {
    this.recorded.push({ taskId: launch.taskId, command: launch.command.join(" ") });
    if (this.dryRun) return { backend: "headless", task_id: launch.taskId, pid: null, proc_start_ticks: null };
    const [bin, ...args] = launch.command;
    if (!bin) throw new Error("comando de lançamento vazio");
    const child = spawn(bin, args, { detached: true, stdio: "ignore" });
    const pid = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => resolve(child.pid ?? -1));
    });
    this.children.set(launch.taskId, child);
    return { backend: "headless", task_id: launch.taskId, pid, proc_start_ticks: null };
  }

  // keep: encerra o grupo e espera o líder sair, para a pasta da tarefa não ser apagada com o pi ainda escrevendo.
  async stop(taskId: string): Promise<void> {
    const child = this.children.get(taskId);
    this.children.delete(taskId);
    if (child?.pid === undefined || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      return; // keep: grupo já encerrado; nada a esperar.
    }
    await exited;
  }
}
