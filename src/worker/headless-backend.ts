import { join } from "node:path";
import { HeadlessShim } from "./headless-shim.ts";
import type { WorkerBackend, WorkerHandle } from "../shared/always-on-contracts.ts";
import { workerBackendFrom } from "../shared/worker-backend.ts";
export { workerBackendFrom };

export interface HeadlessLaunch {
  readonly taskId: string;
  readonly taskDir: string;
  readonly piArgs: string[];
  readonly command: string[];
}

// keep: lançamento registrado para o teste enxergar o comando exato sem subir o pi.
export interface RecordedLaunch {
  readonly taskId: string;
  readonly command: string;
}

// keep: sobe o shim do worker e devolve o WorkerHandle; o pi roda dentro do shim, que o mantém vivo enquanto o socket existir.
export class HeadlessWorkerBackend implements WorkerBackend {
  private readonly shims = new Map<string, HeadlessShim>();
  readonly recorded: RecordedLaunch[] = [];
  constructor(private readonly dryRun: boolean = false) {}

  // keep: em dry-run (testes) só registra o comando; fora disso o comando é executado pelo orquestrador com o Herdr fora.
  async launch(launch: HeadlessLaunch): Promise<WorkerHandle> {
    this.recorded.push({ taskId: launch.taskId, command: launch.command.join(" ") });
    if (this.dryRun) return { backend: "headless", task_id: launch.taskId, pid: null, proc_start_ticks: null };
    const socketPath = join(launch.taskDir, "worker.sock");
    const shim = new HeadlessShim({ socketPath, piArgs: launch.piArgs });
    await shim.start();
    this.shims.set(launch.taskId, shim);
    return { backend: "headless", task_id: launch.taskId, pid: shim.pid(), proc_start_ticks: null };
  }

  async stop(taskId: string): Promise<void> {
    const shim = this.shims.get(taskId);
    this.shims.delete(taskId);
    await shim?.stop();
  }
}
