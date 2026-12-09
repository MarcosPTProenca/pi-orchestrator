import type { HerdrPort } from "../shared/herdr.ts";

export interface WorkerHandle {
  backend: "herdr";
  pane_id: string;
  tab_id: string;
  terminal_id: string;
  workspace_id: string;
}

export interface OpenWorkerInput {
  cwd: string;
  label: string;
  projected: boolean;
  workspaceId: string;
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
      pane_id: tab.pane_id,
      tab_id: tab.tab_id,
      terminal_id: tab.terminal_id,
      workspace_id: input.workspaceId,
    };
  }

  send(handle: WorkerHandle, text: string): Promise<void> {
    return this.herdr.prompt(handle.pane_id, text);
  }
}
