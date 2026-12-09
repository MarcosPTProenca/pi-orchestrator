import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryCore, defaultPrGateway } from "../src/orchestrator/factory-core.ts";
import { HerdrCli } from "../src/shared/herdr.ts";
import { Store } from "../src/shared/store.ts";
import { scopeKey } from "../src/shared/lock.ts";

// keep: RED do minor: com o Herdr ausente, checkIdle ainda precisa verificar os workers em execução quanto a travamento.
test("checkIdle sem Herdr verifica os workers em execução (não lista vazia)", async () => {
  const root = mkdtempSync(join(tmpdir(), "stall-nh-"));
  const stateDir = join(root, "state");
  const project = join(root, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  const saved = { s: process.env.PI_ORCH_STATE_DIR };
  process.env.PI_ORCH_STATE_DIR = stateDir;
  const now = new Date().toISOString();
  new Store(join(stateDir, "state.json")).mutate((s) => {
    s.tasks["t-run"] = {
      task_id: "t-run",
      project_id: "p",
      project_path: project,
      role: "impl",
      worker_id: "w",
      workspace_id: "",
      tab_id: "",
      pane_id: "",
      terminal_id: "",
      status: "running",
      task_dir: join(stateDir, "tasks", "t-run"),
      brief_path: "",
      created_at: now,
      updated_at: now,
      owner_key: scopeKey(project),
    } as never;
  });
  try {
    const core = new FactoryCore({ sendMessage: () => undefined, appendEntry: () => undefined }, defaultPrGateway, {
      herdr: new HerdrCli("/nonexistent-herdr-bin"),
    });
    const seen: string[] = [];
    const orch = (
      core as unknown as { orch: { logs: (id: string) => Promise<string | null>; setScope: (k: string) => void } }
    ).orch;
    orch.setScope(scopeKey(project));
    orch.logs = (id: string) => {
      seen.push(id);
      return Promise.resolve(null);
    };
    await core.checkIdle();
    assert.deepEqual(seen, ["t-run"], "o worker em execução deve ser verificado mesmo sem Herdr");
  } finally {
    if (saved.s === undefined) delete process.env.PI_ORCH_STATE_DIR;
    else process.env.PI_ORCH_STATE_DIR = saved.s;
    rmSync(root, { recursive: true, force: true });
  }
});
