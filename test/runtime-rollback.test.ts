import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openDurableHost } from "../src/durable/pi-extension.ts";
import { PlanStore } from "../src/orchestrator/plans.ts";
import { parseRuntimeMode } from "../src/orchestrator/runtime-mode.ts";
import { acquireOwnership, releaseOwnership, scopeOwnerDir } from "../src/shared/lock.ts";
import { Store } from "../src/shared/store.ts";
import { createFauxDurableModels, seedPendingAskOutbox } from "./durable-fixtures.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LAUNCHER = join(REPO_ROOT, "bin", "pi-factory");

function runLauncher(envExtra: Record<string, string | undefined>, extraArgs: string[] = []) {
  const binDir = mkdtempSync(join(tmpdir(), "fake-pi-bin-"));
  const fakePi = join(binDir, "pi");
  writeFileSync(fakePi, "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n");
  chmodSync(fakePi, 0o755);
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      HERDR_ENV: "1",
      HERDR_PANE_ID: "pane-test-1",
      PI_ORCH_NO_SYNC: "1",
    };
    delete env.PI_ORCH_RUNTIME;
    for (const [k, v] of Object.entries(envExtra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return spawnSync(LAUNCHER, extraArgs, { cwd: REPO_ROOT, env, encoding: "utf8" });
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
}

test("#342 parseRuntimeMode mantém durable como padrão, aceita rollback legacy e rejeita valor inválido", () => {
  assert.equal(parseRuntimeMode({}), "durable");
  assert.equal(parseRuntimeMode({ PI_ORCH_RUNTIME: "" }), "durable");
  assert.equal(parseRuntimeMode({ PI_ORCH_RUNTIME: "durable" }), "durable");
  assert.equal(parseRuntimeMode({ PI_ORCH_RUNTIME: "legacy" }), "legacy");
  assert.throws(() => parseRuntimeMode({ PI_ORCH_RUNTIME: "experimental" }), /PI_ORCH_RUNTIME/);
});

test("#342 bin/pi-factory mantém durable padrão, rollback legacy e falha fechado em valor inválido", () => {
  const def = runLauncher({}, ["--help"]);
  assert.equal(def.status, 0);
  const defArgs = JSON.parse(def.stdout.trim()) as string[];
  assert.equal(defArgs.includes(join(REPO_ROOT, "src", "index.ts")), true);
  assert.equal(defArgs.includes(join(REPO_ROOT, "src", "durable-ext.ts")), true);
  assert.equal(defArgs.includes("--model"), true);
  assert.equal(defArgs.includes("pi-orch-durable/orchestrator"), true);

  const leg = runLauncher({ PI_ORCH_RUNTIME: "legacy" }, ["status"]);
  assert.equal(leg.status, 0);
  const legArgs = JSON.parse(leg.stdout.trim()) as string[];
  assert.equal(legArgs.includes(join(REPO_ROOT, "src", "index.ts")), true);
  assert.equal(legArgs.includes(join(REPO_ROOT, "src", "durable-ext.ts")), false);
  assert.equal(legArgs.includes("--model"), false);

  const dur = runLauncher({ PI_ORCH_RUNTIME: "durable" }, ["status"]);
  assert.equal(dur.status, 0);
  const durArgs = JSON.parse(dur.stdout.trim()) as string[];
  assert.equal(durArgs.includes(join(REPO_ROOT, "src", "index.ts")), true);
  assert.equal(durArgs.includes(join(REPO_ROOT, "src", "durable-ext.ts")), true);
  assert.equal(durArgs.includes("--model"), true);
  assert.equal(durArgs.includes("pi-orch-durable/orchestrator"), true);

  const defaultCustomModel = runLauncher({}, ["--model", "openai-codex/gpt-6-luna"]);
  assert.equal(defaultCustomModel.status, 0);
  const defaultCustomArgs = JSON.parse(defaultCustomModel.stdout.trim()) as string[];
  assert.equal(defaultCustomArgs.includes("pi-orch-durable/orchestrator"), false);

  const customModel = runLauncher({ PI_ORCH_RUNTIME: "durable" }, ["--model", "openai-codex/gpt-6-luna"]);
  assert.equal(customModel.status, 0);
  const customArgs = JSON.parse(customModel.stdout.trim()) as string[];
  assert.equal(customArgs.includes("pi-orch-durable/orchestrator"), false);

  const eqModel = runLauncher({ PI_ORCH_RUNTIME: "durable" }, ["--model=openai-codex/gpt-6-luna"]);
  assert.equal(eqModel.status, 0);
  const eqArgs = JSON.parse(eqModel.stdout.trim()) as string[];
  assert.equal(eqArgs.includes("pi-orch-durable/orchestrator"), false);

  const invalid = runLauncher({ PI_ORCH_RUNTIME: "bogus" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /PI_ORCH_RUNTIME/);
});

test("#342 rollback durable → legacy preserva tasks, asks, outbox e planos sem perda nem conflito de lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-rollback-"));
  try {
    const ownerDir = scopeOwnerDir(dir, "proj-rollback");
    assert.equal(acquireOwnership(ownerDir, "durable").owner, true);
    const taskDir = join(dir, "tasks", "t-1");
    seedPendingAskOutbox(dir, taskDir);
    const plans = new PlanStore(join(dir, "plans"));
    plans.create("p-1", "Plano Rollback", [{ title: "Manter compatibilidade" }]);

    const { faux, models, modelRef } = createFauxDurableModels();
    faux.setResponses([fauxAssistantMessage("turno-durable")]);
    const host = await openDurableHost({
      dbPath: join(dir, "durable.sqlite"),
      stateDir: dir,
      models,
      modelRef,
      cacheRetention: "none",
      tools: [],
      systemPrompt: "sys",
    });
    const turn = await host.runRequest({
      kind: "input",
      sessionId: "s-rb",
      requestId: "r-rb-1",
      content: "ping",
      tools: [],
      systemPrompt: "sys",
    });
    assert.equal(turn.kind, "text");
    await host.close();
    releaseOwnership(ownerDir);

    assert.equal(acquireOwnership(ownerDir, "legacy").owner, true);
    const reopenedStore = new Store(join(dir, "state.json"));
    const snap = reopenedStore.load();
    assert.equal(snap.tasks["t-1"]?.pending_ask?.id, "a1");
    assert.equal(snap.outbox?.["send:t-1:ask:a1"]?.status, "in_flight");
    const reopenedPlans = new PlanStore(join(dir, "plans"));
    const plan = reopenedPlans.show("p-1");
    assert.equal(plan.items.length, 1);
    assert.equal(plan.items[0]?.id, "1");
    assert.equal(plan.items[0]?.title, "Manter compatibilidade");
    releaseOwnership(ownerDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
