// keep: smoke real de ponta a ponta do worker headless do master: lança sob bwrap, espera o turno com LLM, envia pelo socket e cancela. Gasta cota; não roda em npm test.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";
import { Store } from "../src/shared/store.ts";

const MODEL = process.env.SMOKE_MODEL ?? "openai-codex/gpt-6-luna";
const WAIT_MS = 240_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function workerPidOf(orch: Orchestrator, taskId: string): number {
  const pid = orch.get(taskId).worker_pid;
  if (typeof pid !== "number") throw new Error("worker sem pid registrado");
  return pid;
}

function step(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "OK  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) throw new Error(`passo falhou: ${label}`);
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return check();
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "smoke-e2e-"));
  const stateDir = join(root, "state");
  const tasksDir = join(stateDir, "tasks");
  const project = join(root, "project");
  const worktree = join(root, "wt");
  for (const d of [tasksDir, join(project, ".git"), worktree]) mkdirSync(d, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  execFileSync(
    "git",
    ["-c", "user.email=smoke@local", "-c", "user.name=smoke", "commit", "-q", "--allow-empty", "-m", "init"],
    { cwd: worktree },
  );

  const backend = new HeadlessWorkerBackend(false);
  const orch = new Orchestrator({
    leaseWorktree: () => worktree,
    store: new Store(join(stateDir, "state.json")),
    tasksDir,
    workerExtPath: resolve("src/worker/worker-ext.ts"),
    now: () => Date.now(),
    newHex: () => Math.random().toString(16).slice(2, 10),
    availableModels: () => [MODEL],
    dryRun: false,
    launcher: backend,
    chooseModel: () => Promise.resolve({ model: MODEL, reason: "smoke" }),
  } as never);

  cleanup = async () => {
    const owned = orch
      .owned()
      .find((x) => x.backend === "headless" && typeof x.worker_pid === "number" && alive(x.worker_pid));
    if (!owned) return;
    await orch.cancel(owned.task_id).catch(() => undefined);
    if (typeof owned.worker_pid === "number" && alive(owned.worker_pid)) process.kill(owned.worker_pid, "SIGTERM");
  };
  const t = await orch.delegate({
    project_path: project,
    role: "smoke",
    request: "Responda apenas com a palavra ABACAXI-7.",
    objective: "smoke headless e2e",
    mode: "report",
    model: MODEL,
  } as never);
  const rec = orch.get(t.task_id);
  step("lançado headless", rec.backend === "headless" && rec.status === "running", `pid ${rec.worker_pid}`);

  const pidFile = join(t.task_dir, "worker.pid");
  step("worker.pid é o do pi", existsSync(pidFile) && typeof rec.worker_pid === "number" && alive(rec.worker_pid));
  const comm = execFileSync("ps", ["-o", "args=", "-p", String(rec.worker_pid)]).toString();
  step("processo registrado é o pi", /\bpi\b/.test(comm), comm.trim().slice(0, 80));

  // keep: SMOKE_SEM_TURNO=1 valida só lançamento e cancelamento, sem chamada de modelo.
  if (process.env.SMOKE_SEM_TURNO === "1") {
    const pid = workerPidOf(orch, t.task_id);
    await orch.cancel(t.task_id);
    const gone = await waitFor(() => !alive(pid), 15_000);
    step("cancel encerra o pi (sem turno)", gone, `pid ${pid}`);
    console.log("smoke headless e2e (sem turno) OK, state:", stateDir);
    return;
  }

  const done = await waitFor(() => {
    void orch.refresh(t.task_id);
    return orch.get(t.task_id).status !== "running";
  }, WAIT_MS);
  const after = orch.get(t.task_id);
  step("tarefa termina com relatório", done && after.status === "done", `status ${after.status}`);
  const report = join(t.task_dir, "report.json");
  step("report.json gravado", existsSync(report));
  step("ack do lançamento gravado", existsSync(join(t.task_dir, "acks.json")));

  // keep: o relatório (orch_report) vem antes do fim do turno; espera o agent_settled, em vez de depender da ordem.
  const turns = join(t.task_dir, "turns.jsonl");
  const settled = await waitFor(
    () => existsSync(turns) && readFileSync(turns, "utf8").includes("agent_settled"),
    60_000,
  );
  step("turns.jsonl com agent_settled", settled);

  const pidBeforeCancel = after.worker_pid;
  step("worker tem pid registrado", typeof pidBeforeCancel === "number");
  // keep: o pi pode ter saído sozinho ao terminar o turno (o runner sai junto). Só exige morte por cancel se ele ainda estava vivo.
  const wasAlive = alive(pidBeforeCancel as number);
  console.log(`info  pi ${wasAlive ? "ainda estava vivo" : "já tinha saído após o turno"} antes do cancel`);
  await orch.cancel(t.task_id);
  const gone = await waitFor(() => !alive(pidBeforeCancel as number), 15_000);
  step("pi não sobra após o cancel", gone, `pid ${pidBeforeCancel}`);
  step(
    "tarefa cancelada ou concluída",
    ["cancelled", "done"].includes(orch.get(t.task_id).status),
    orch.get(t.task_id).status,
  );

  console.log("smoke headless e2e OK, state:", stateDir);
}

// keep: a limpeza roda sempre: se a tarefa ainda tem pi vivo, cancela; assim uma falha não deixa processo órfão.
let cleanup: (() => Promise<void>) | null = null;
main()
  .catch((err: unknown) => {
    console.error("smoke headless e2e FALHOU:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (cleanup) await cleanup().catch(() => undefined);
    process.exit(process.exitCode ?? 0);
  });
