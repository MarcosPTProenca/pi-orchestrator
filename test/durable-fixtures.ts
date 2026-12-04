import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Store } from "../src/shared/store.ts";

export function createFauxDurableModels() {
  const faux = fauxProvider({ provider: "faux-orch", models: [{ id: "m1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, modelRef: { provider: "faux-orch", modelId: "m1" } };
}

export function seedPendingAskOutbox(dir: string, taskDir: string): Store {
  const store = new Store(join(dir, "state.json"));
  store.mutate((s) => {
    s.tasks["t-1"] = {
      task_id: "t-1",
      project_id: "p",
      project_path: "/repo",
      role: "a",
      worker_id: "w1",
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
      pending_ask: { id: "a1", question: "q", context: "", notified: true, delivered: true },
    };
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
