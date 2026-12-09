import type { HerdrPort } from "../shared/herdr.ts";
import type { WorkerHandle } from "../shared/always-on-contracts.ts";

export type { WorkerHandle };

export interface OpenWorkerInput {
  cwd: string;
  label: string;
  projected: boolean;
  workspaceId: string;
  taskId: string;
  taskDir?: string;
  stateDir?: string;
  piArgs?: string[];
  env?: Record<string, string>;
}

// keep: porta comum aos backends. open sobe o worker e devolve o handle; send entrega texto ao worker vivo.
export interface WorkerLauncher {
  open(input: OpenWorkerInput): Promise<WorkerHandle>;
  send(handle: WorkerHandle, text: string): Promise<void>;
}

// keep: porta do worker. HerdrWorkerBackend preserva o comportamento atual; o headless entra em fatia própria.
export class HerdrWorkerBackend {
  constructor(private readonly herdr: HerdrPort) {}

  async open(input: OpenWorkerInput): Promise<WorkerHandle> {
    const tab = await this.herdr.createTab({
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      label: input.label,
      env: {},
    });
    return {
      backend: "herdr",
      task_id: input.taskId,
      pid: null,
      proc_start_ticks: null,
      pane: { pane_id: tab.pane_id, tab_id: tab.tab_id, terminal_id: tab.terminal_id },
    };
  }

  send(handle: WorkerHandle, text: string): Promise<void> {
    if (!handle.pane) throw new Error("handle herdr sem pane");
    return this.herdr.prompt(handle.pane.pane_id, text);
  }
}
