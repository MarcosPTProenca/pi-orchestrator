import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { TaskRecord } from "../src/shared/contract.ts";
import { Store } from "../src/shared/store.ts";
import type { WatchEvent } from "../src/shared/task.ts";

export function fakeDoneWatchEvent(taskId: string): WatchEvent {
  return {
    task_id: taskId,
    project_id: "p",
    status: "done",
    result: null,
    question: null,
    artifacts: [],
    error: null,
  };
}

export function createFauxDurableModels() {
  const faux = fauxProvider({ provider: "faux-orch", models: [{ id: "m1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, modelRef: { provider: "faux-orch", modelId: "m1" } };
}

export function seedTaskRecord(store: Store, taskId: string, taskDir: string, patch: Partial<TaskRecord> = {}): void {
  store.mutate((s) => {
    s.tasks[taskId] = {
      task_id: taskId,
      project_id: "p",
      project_path: "/repo",
      role: "a",
      worker_id: `w-${taskId}`,
      workspace_id: "ws",
      tab_id: "tab",
      pane_id: "pane",
      terminal_id: "term",
      status: "running",
      task_dir: taskDir,
      brief_path: join(taskDir, "brief.md"),
      created_at: "t",
      updated_at: "t",
      deadline_at: null,
      question: null,
      result: null,
      artifacts: [],
      last_report_key: null,
      notified: true,
      error: null,
      model: null,
      ...patch,
    };
  });
}

export function seedPendingAskOutbox(dir: string, taskDir: string): Store {
  const store = new Store(join(dir, "state.json"));
  seedTaskRecord(store, "t-1", taskDir, {
    worker_id: "w1",
    pending_ask: { id: "a1", question: "q", context: "", notified: true, delivered: true },
  });
  store.mutate((s) => {
    s.outbox = {
      "send:t-1:ask:a1": {
        action_id: "send:t-1:ask:a1",
        kind: "send",
        status: "in_flight",
        task_id: "t-1",
        ask_id: "a1",
        created_at: "t",
        updated_at: "t",
      },
    };
  });
  return store;
}
