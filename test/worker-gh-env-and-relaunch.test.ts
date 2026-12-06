import assert from "node:assert/strict";
import { test } from "node:test";
import { workerGhEnvFor } from "../src/orchestrator/orchestrator.ts";
import { makeHarness, writeReport } from "./fakes.ts";

test("workerGhEnvFor resolve GH_TOKEN apenas para repositório pessoal e ignora ambiente base", () => {
  let receivedBase: NodeJS.ProcessEnv | null = null;
  const personal = workerGhEnvFor(
    "/proj",
    () => "git@github-pers:MarcosPTProenca/evals-platform.git",
    (remote, base) => {
      receivedBase = base;
      return remote.includes("MarcosPTProenca/") ? { ...base, GH_TOKEN: "pers-tok" } : base;
    },
  );
  assert.deepEqual(receivedBase, {}, "base passada a ghEnvFor deve ser vazia para não vazar token da shell");
  assert.deepEqual(personal, { GH_TOKEN: "pers-tok" });

  const other = workerGhEnvFor(
    "/proj",
    () => "git@github.com:Guidance-IA/foo.git",
    (_remote, base) => base,
  );
  assert.deepEqual(other, {});

  const broken = workerGhEnvFor(
    "/proj",
    () => {
      throw new Error("sem remote");
    },
    () => ({ GH_TOKEN: "pers-tok" }),
  );
  assert.deepEqual(broken, {});

  const brokenResolve = workerGhEnvFor(
    "/proj",
    () => "git@github-pers:MarcosPTProenca/evals-platform.git",
    () => {
      throw new Error("token ausente");
    },
  );
  assert.deepEqual(brokenResolve, {});
});

test("delegate passa GH_TOKEN pelo env da aba sem expor no comando do pane", async () => {
  const h = makeHarness({
    extra: { workerGhEnv: () => ({ GH_TOKEN: "pers-tok" }) },
  });
  await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "Ler issue",
    objective: "Issue lida",
    mode: "report",
  });
  const env = (h.herdr.opsOf("createTab")[0].args as { env: Record<string, string> }).env;
  assert.equal(env.GH_TOKEN, "pers-tok");
  const cmd = (h.herdr.opsOf("runInPane")[0].args as { command: string }).command;
  assert.ok(!cmd.includes("pers-tok"), "token não pode aparecer no comando do pane");
  assert.ok(!cmd.includes("GH_TOKEN"), "nome/valor de GH_TOKEN não entra em argv");
});

test("relaunch em tarefa falhada de plano remove launch_key antigo e cria nova tarefa", async () => {
  const h = makeHarness();
  const old = await h.orch.delegate({
    project_path: h.project,
    role: "security-baseline",
    request: "Aplicar baseline",
    objective: "Baseline aplicada",
    mode: "report",
    launch_key: "plan-x/1/1",
  });
  writeReport(old.task_dir, old.task_id, { status: "failed", result: "worker ficou ocioso" });
  await h.orch.refresh(old.task_id);

  const neu = await h.orch.relaunch(old.task_id);
  assert.notEqual(neu.task_id, old.task_id, "relaunch deve criar nova task_id em vez de reconciliar a antiga");
  assert.equal(neu.relaunched_from, old.task_id);
  assert.equal(neu.launch_key ?? null, null);
  assert.equal(neu.status, "running");
  assert.equal(h.herdr.opsOf("createTab").length, 2);
});
