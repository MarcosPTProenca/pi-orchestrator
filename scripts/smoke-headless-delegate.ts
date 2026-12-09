// keep: smoke real de produção do delegate com backend headless: lança pi --mode rpc sob bwrap, envia o brief e espera o worker responder. Gasta cota; não roda em npm test.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { Store } from "../src/shared/store.ts";
import { resolve } from "node:path";

const MODEL = process.env.SMOKE_MODEL ?? "openai-codex/gpt-6-luna";
const TIMEOUT_MS = 240_000;

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "smoke-delegate-"));
  const stateDir = join(root, "state");
  const tasksDir = join(stateDir, "tasks");
  const project = join(root, "project");
  mkdirSync(tasksDir, { recursive: true });
  mkdirSync(join(project, ".git"), { recursive: true });
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  // keep: o worker exige worktree git isolada; sem .git ele recusa a tarefa (proteção, não defeito).
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  execFileSync(
    "git",
    ["-c", "user.email=smoke@local", "-c", "user.name=smoke", "commit", "-q", "--allow-empty", "-m", "init"],
    { cwd: worktree },
  );
  const orch = new Orchestrator({
    leaseWorktree: () => worktree,
    herdr: undefined as never,
    store: new Store(join(stateDir, "state.json")),
    tasksDir,
    workerExtPath: resolve("src/worker/worker-ext.ts"),
    now: () => Date.now(),
    newHex: () => Math.random().toString(16).slice(2, 10),
    availableModels: () => [MODEL],
    dryRun: false,
    chooseModel: () => Promise.resolve({ model: MODEL, reason: "smoke" }),
  });
  const t = await orch.delegate({
    project_path: project,
    role: "smoke",
    request: "Responda apenas com a palavra ABACAXI-7.",
    objective: "smoke headless",
    mode: "report",
    worker_backend: "headless",
  });
  console.log(
    "tarefa lançada:",
    t.task_id,
    "backend:",
    orch.get(t.task_id).worker_backend,
    "pid:",
    orch.get(t.task_id).worker_pid,
  );
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    await orch.refresh(t.task_id);
    const status = orch.get(t.task_id).status;
    if (status !== "running" && status !== "starting") break;
  }
  const final = orch.get(t.task_id);
  console.log("status final:", final.status, "erro:", final.error ?? "");
  console.log(
    "worker.jsonl linhas:",
    readFileSync(join(tasksDir, t.task_id, "worker.jsonl"), "utf8").split("\n").length,
  );
  if (final.worker_pid) process.kill(final.worker_pid, "SIGTERM");
  process.exit(final.status === "done" ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error("smoke delegate headless FALHOU:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
