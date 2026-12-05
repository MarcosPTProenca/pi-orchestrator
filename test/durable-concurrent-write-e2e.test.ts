import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openDurableHost } from "../src/durable/pi-extension.ts";
import { createDurableReconciler } from "../src/durable/reconcile.ts";
import type { TaskRecord } from "../src/shared/contract.ts";
import { makeLaunchKey } from "../src/shared/outbox.ts";
import { createFauxDurableModels } from "./durable-fixtures.ts";
import { makeHarness, writeManifest, writeReport } from "./fakes.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(repoDir: string): void {
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init"]);
  git(repoDir, ["config", "user.email", "test@local"]);
  git(repoDir, ["config", "user.name", "Test"]);
  writeFileSync(join(repoDir, "README.md"), "# base\n");
  writeManifest(repoDir);
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
}

function worktreeDeps(stateDir: string) {
  return {
    leaseWorktree(projectPath: string, taskId: string): string {
      const wt = join(stateDir, "worktrees", taskId);
      mkdirSync(join(stateDir, "worktrees"), { recursive: true });
      git(projectPath, ["worktree", "add", wt, "-b", `worker/${taskId}`]);
      return wt;
    },
    releaseWorktree(task: TaskRecord): string {
      const wt = task.worktree_path;
      if (!wt || !existsSync(wt)) return "worktree ausente";
      const dirty = git(wt, ["status", "--porcelain"]);
      if (dirty.length > 0) return `worktree suja mantida em ${wt}`;
      git(task.project_path, ["worktree", "remove", wt]);
      return `worktree devolvida ${wt}`;
    },
  };
}

function delegateToolDef(name: string) {
  return {
    name,
    description: name,
    parameters: {
      type: "object",
      properties: { launch_key: { type: "string" }, role: { type: "string" }, file: { type: "string" } },
    },
  };
}

test("#342 E2E escrita concorrente em worktrees git isoladas + retenção de suja com host durable", async () => {
  const h = makeHarness({ extra: {} });
  const deps = worktreeDeps(h.stateDir);
  const fullHarness = makeHarness({ extra: deps });
  rmSync(h.stateDir, { recursive: true, force: true });
  rmSync(h.project, { recursive: true, force: true });

  try {
    initGitRepo(fullHarness.project);
    const { faux, models, modelRef } = createFauxDurableModels();
    const tools = [delegateToolDef("orch_delegate")];
    const keyA = makeLaunchKey("plan-e2e", "1", 1);
    const keyB = makeLaunchKey("plan-e2e", "2", 1);

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("orch_delegate", { launch_key: keyA, role: "a", file: "a.txt" }, { id: "dl-a" }),
          fauxToolCall("orch_delegate", { launch_key: keyB, role: "b", file: "b.txt" }, { id: "dl-b" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("duas-worktrees-ok"),
      fauxAssistantMessage("recusa-suja-ok"),
    ]);

    const host = await openDurableHost({
      dbPath: join(fullHarness.stateDir, "durable.sqlite"),
      stateDir: fullHarness.stateDir,
      models,
      modelRef,
      cacheRetention: "none",
      tools,
      systemPrompt: "sys",
    });

    const round = await host.runRequest({
      kind: "input",
      sessionId: "e2e-write",
      requestId: "r-1",
      content: "delegue A e B em paralelo",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(round.kind, "toolCalls");
    if (round.kind !== "toolCalls") throw new Error("esperado toolCalls");
    assert.equal(round.toolCalls.length, 2);

    const [taskA, taskB] = await Promise.all([
      fullHarness.orch.delegate({
        project_path: fullHarness.project,
        role: "a",
        request: "escrever a.txt",
        objective: "escrever a.txt",
        mode: "report",
        launch_key: keyA,
      }),
      fullHarness.orch.delegate({
        project_path: fullHarness.project,
        role: "b",
        request: "escrever b.txt",
        objective: "escrever b.txt",
        mode: "report",
        launch_key: keyB,
      }),
    ]);

    const wtA = taskA.worktree_path!;
    const wtB = taskB.worktree_path!;
    assert.notEqual(wtA, wtB);
    writeFileSync(join(wtA, "a.txt"), "conteudo-A\n");
    writeFileSync(join(wtB, "b.txt"), "conteudo-B\n");
    git(wtA, ["add", "a.txt"]);
    git(wtA, ["commit", "-m", "feat: a"]);
    git(wtB, ["add", "b.txt"]);
    git(wtB, ["commit", "-m", "feat: b"]);
    writeReport(taskA.task_dir, taskA.task_id, { result: "A feito", artifacts: ["a.txt"] });
    writeReport(taskB.task_dir, taskB.task_id, { result: "B feito", artifacts: ["b.txt"] });

    assert.equal(readFileSync(join(wtA, "a.txt"), "utf8"), "conteudo-A\n");
    assert.equal(existsSync(join(wtA, "b.txt")), false);
    assert.equal(readFileSync(join(wtB, "b.txt"), "utf8"), "conteudo-B\n");
    assert.equal(existsSync(join(wtB, "a.txt")), false);
    assert.equal(git(fullHarness.project, ["status", "--porcelain"]), "");

    const afterParallel = await host.runRequest({
      kind: "toolResults",
      sessionId: "e2e-write",
      tools,
      systemPrompt: "sys",
      toolResults: round.toolCalls.map((call, idx) => ({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: idx === 0 ? taskA.task_id : taskB.task_id }],
        isError: false,
        timestamp: Date.now(),
      })),
    });
    assert.equal(afterParallel.kind, "text");
    if (afterParallel.kind === "text") assert.equal(afterParallel.text, "duas-worktrees-ok");

    const reconciler = createDurableReconciler(fullHarness.stateDir);
    const recA = await reconciler({
      type: "toolCall",
      id: "rec-a",
      name: "orch_delegate",
      arguments: { launch_key: keyA },
    });
    assert.equal(recA?.isError, false);

    const taskC = await fullHarness.orch.delegate({
      project_path: fullHarness.project,
      role: "c",
      request: "mudanca conflitante",
      objective: "mudanca conflitante",
      mode: "report",
      launch_key: makeLaunchKey("plan-e2e", "3", 1),
    });
    const wtC = taskC.worktree_path!;
    writeFileSync(join(wtC, "dirty-conflict.txt"), "trabalho não commitado\n");
    const cancelledC = await fullHarness.orch.cancel(taskC.task_id);
    assert.equal(cancelledC.status, "cancelled");
    assert.match(cancelledC.worktree_note ?? "", /worktree suja mantida/);
    assert.equal(existsSync(join(wtC, "dirty-conflict.txt")), true);

    const afterCancel = await host.runRequest({
      kind: "input",
      sessionId: "e2e-write",
      requestId: "r-2",
      content: "confirmar retencao",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(afterCancel.kind, "text");
    if (afterCancel.kind === "text") assert.equal(afterCancel.text, "recusa-suja-ok");
    await host.close();
  } finally {
    rmSync(fullHarness.stateDir, { recursive: true, force: true });
    rmSync(fullHarness.project, { recursive: true, force: true });
  }
});
