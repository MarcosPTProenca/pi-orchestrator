import { isHolderAlive, procStartTicks } from "../shared/lock.ts";
import { headlessIdle } from "../shared/headless-idle.ts";
import { sendPromptToWorker } from "./headless-send.ts";
import { workerSessionFile } from "../shared/session-file.ts";
import { quotaReasonFromSession } from "../shared/worker-session-error.ts";
import { resolveModel } from "../shared/models.ts";
import { workerAgentName, workerTabName } from "../shared/label.ts";
import { workerPresentation } from "../shared/presentation.ts";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { headlessEnvArgs } from "./worker-env.ts";
import { toExecutionTicket, validationFromScripts, type ExecutionTicket } from "../shared/execution-ticket.ts";
import {
  checkIssueDelegation,
  protectedCheckoutRefusal,
  isIssueWork,
  issueSendScope,
  operatorAuthorizationClaim,
  publicationConflict,
  repoFromRemote,
} from "../shared/delegation-gate.ts";
import {
  PLAN_REVISIONS_FILE,
  pendingPlanRevision,
  readPlanRevisions,
  replanBudgetFrom,
  resolvePlanRevision,
  TICKET_FILE,
} from "../shared/plan.ts";
import { workerSandboxArgs } from "../shared/worker-sandbox.ts";
import { HerdrWorkerBackend, type WorkerHandle } from "./worker-backend.ts";
import { latestAsk } from "../shared/ask.ts";
import { formatActionBody, hasDurableAck } from "../shared/ack.ts";
import { launchActionId, sendActionId, stableEventId, type OutboxEntry, type OutboxStatus } from "../shared/outbox.ts";
import {
  markNoticeDelivered,
  openNotices,
  resolveNotice as resolveOrchNotice,
  type OrchNotice,
} from "../shared/notices.ts";
import {
  DIALOGUE_BUDGET_DEFAULT,
  judgeAsk,
  newDialogue,
  recordAsk,
  redirectHint,
  resolveDialogueBudget,
  stopReason,
  stopSummary,
} from "../shared/dialogue.ts";
import { appendHistory, readHistory, type HistoryInput, type HistoryPage } from "../shared/history.ts";
import { invalidToolRelease, makeToolPolicy, workerToolArgs } from "../shared/worker-tools.ts";
import { clampLines, logError, maskSecrets } from "../shared/logs.ts";
import { summarizeTurns, type TurnRecord } from "../shared/usage.ts";
import { classifyFailure } from "../policy/failure.ts";
import { RELAUNCH_MARK, relaunchContext, relaunchNotice } from "./relaunch-context.ts";
import {
  isActive,
  reportKey,
  validateReport,
  type LostDiagnosis,
  type TaskRecord,
  type TaskStatus,
} from "../shared/contract.ts";
import type { Report } from "../shared/contract.ts";
import { git } from "../shared/git.ts";
import { fetchPrStateAt, ghEnvFor, prFromUrl } from "../shared/prs.ts";
import { attachmentNote, stageImages } from "../shared/attachments.ts";
import { readPublishState, type PublishState } from "../shared/publish.ts";
import type { LeaseFacts } from "../shared/worktrees.ts";
import { diagnoseLostTask, lostSummary, type ReportFact, type WorktreeFact } from "./lost-diagnosis.ts";
import { prUrlOf } from "./pr-watch.ts";
import { belowFloor, PRESENTATION_FLOOR, type HerdrPort, type PaneInfo, type TabResult } from "../shared/herdr.ts";
import type { Store } from "../shared/store.ts";

const hookArgs = (path: string | undefined): string[] => (path ? ["-e", path] : []);

export interface OrchDeps {
  // keep: #254 o orquestrador arrenda a worktree; o worker só inicia nela. Lança erro se o treehouse falhar.
  leaseWorktree: (projectPath: string, taskId: string) => string;
  releaseWorktree?: (task: TaskRecord) => string;
  // keep: dono do escopo sem processo vivo; só então outra sessão pode encerrar tarefas dele.
  scopeHasLiveOwner?: (ownerKey: string) => boolean;
  inspectWorktree?: (task: TaskRecord) => LeaseFacts | null;
  herdr: HerdrPort;
  // keep: backend do worker; o padrão preserva o Herdr atual. Injetável para trocar o transporte de mensagens.
  workerBackend?: Pick<HerdrWorkerBackend, "send" | "open">;
  presentationSpaces?: boolean;
  // keep: lançador headless (PI_ORCH_WORKER_BACKEND=headless). Ausente significa Herdr, como antes.
  launcher?: WorkerBackend;
  store: Store;
  tasksDir: string;
  workerExtPath: string;
  prReviewHookPath?: string;
  now: () => number;
  newHex: () => string;
  availableModels: () => string[];
  dryRun: boolean;
  enrichSource?: (input: DelegateInput) => Promise<DelegateInput>;
  chooseModel?: (requested: string | undefined) => Promise<{ model: string | undefined; reason: string }>;
  hookUrl?: string;
  hookToken?: string;
  onTerminal?: (taskId: string) => void;
  workerGhEnv?: (projectPath: string) => Record<string, string>;
  // keep: consulta a PR na plataforma antes de relançar; padrão é o gh. Injetável só para teste.
  prState?: (projectPath: string, pr: { owner: string; name: string; number: number }) => Promise<{ state: string }>;
}

// keep: resolve GH_TOKEN pessoal só pelo env da aba do worker, sem vazar em argv nem em repositórios de outra org.
export function workerGhEnvFor(
  projectPath: string,
  readRemote: (dir: string) => string | null = (dir) => git(dir, ["remote", "get-url", "origin"]),
  resolveGhEnv: (remote: string, base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv = ghEnvFor,
): Record<string, string> {
  try {
    const remote = readRemote(projectPath);
    if (!remote) return {};
    const token = resolveGhEnv(remote, {}).GH_TOKEN;
    return token ? { GH_TOKEN: token } : {};
  } catch {
    return {};
  }
}

const DRY_RUN_WORKTREE = "(worktree arrendada no lançamento real)";

export { MODES } from "../shared/intake.ts";
import { buildIntake, renderBrief } from "../shared/intake.ts";
import { launchMessage } from "../shared/launch.ts";
import type { WorkerBackend } from "../shared/always-on-contracts.ts";
import type { DelegateInput, WatchEvent } from "../shared/task.ts";
export type { DelegateInput, WatchEvent } from "../shared/task.ts";

const OP_LOCK_WAIT_MS = 5_000;
// keep: pane ocioso sem orch_report além deste tempo é falha (#227); um report posterior reabre a tarefa.
const IDLE_NO_REPORT_MS = 10 * 60_000;
const OP_LOCK_STALE_MS = 30_000;

const RISK_ORDER = ["L0", "L1", "L2", "L3"] as const;
type RiskCeiling = (typeof RISK_ORDER)[number];

function strictestRisk(a: RiskCeiling | undefined, b: RiskCeiling | undefined): RiskCeiling | undefined {
  if (!a) return b;
  if (!b) return a;
  return RISK_ORDER.indexOf(a) <= RISK_ORDER.indexOf(b) ? a : b;
}

function relaunchInput(old: TaskRecord, model: string | undefined, notice: string): DelegateInput {
  const base = old.delegate_input as unknown as DelegateInput;
  const { launch_key: _oldLaunchKey, ...rest } = base;
  void _oldLaunchKey;
  const original = base.constraints ?? [];
  const autoMerge = old.auto_merge === false || base.auto_merge === false ? false : (base.auto_merge ?? old.auto_merge);
  const maxRisk = strictestRisk(old.max_risk, base.max_risk);
  return {
    ...rest,
    model: model ?? old.model ?? undefined,
    constraints: [...original.filter((c) => !c.startsWith(RELAUNCH_MARK)), notice],
    ...(autoMerge === undefined ? {} : { auto_merge: autoMerge }),
    ...(maxRisk === undefined ? {} : { max_risk: maxRisk }),
  };
}

function proximoPasso(status: TaskStatus): string {
  switch (status) {
    case "starting":
      return "aguarde o worker iniciar (orch_status) e use orch_send depois";
    case "running":
      return "use orch_send para mandar instrução ao worker";
    case "done":
      return "use orch_send para continuar a mesma tarefa, ou orch_delegate para uma tarefa nova";
    case "failed":
      return "use orch_relaunch para tentar de novo, ou orch_delegate para uma tarefa nova";
    default:
      return "use orch_delegate para uma tarefa nova";
  }
}

function ticketForDelegate(
  input: DelegateInput,
  model: string | null,
  ids: { taskId: string; reportPath: string },
): ExecutionTicket | null {
  // keep: mesmo sem critérios de aceite, publish:false precisa de ticket para manter o gate de publicação ativo (issue #308).
  if ((!input.acceptance || input.acceptance.length === 0) && input.publish !== false) return null;
  const head = (() => {
    try {
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: input.project_path, encoding: "utf8" }).trim();
    } catch {
      return null;
    }
  })();
  const pkg = join(input.project_path, "package.json");
  const hasPackage = existsSync(pkg);
  const manifest = hasPackage ? (JSON.parse(readFileSync(pkg, "utf8")) as { scripts?: Record<string, string> }) : {};
  const hasCargo = existsSync(join(input.project_path, "Cargo.toml"));
  const hasPytest = ["pyproject.toml", "pytest.ini", "setup.cfg"].some((name) =>
    existsSync(join(input.project_path, name)),
  );
  const hasGo = existsSync(join(input.project_path, "go.mod"));
  const makefile = join(input.project_path, "Makefile");
  const hasMakeTest = existsSync(makefile) && /^test\s*:/m.test(readFileSync(makefile, "utf8"));
  const detected = hasPackage || hasCargo || hasPytest || hasGo || hasMakeTest;
  const additional = [
    ...(hasCargo ? ["cargo test"] : []),
    ...(hasPytest ? [existsSync(join(input.project_path, "uv.lock")) ? "uv run pytest" : "pytest"] : []),
    ...(hasGo ? ["go test ./..."] : []),
    ...(hasMakeTest ? ["make test"] : []),
  ];
  const allowEmpty = input.mode === "report" || input.mode === "design";
  if (!detected && !allowEmpty)
    throw new Error(
      "validation sem comandos oficiais; manifests procurados: Cargo.toml, pyproject.toml, pytest.ini, setup.cfg, go.mod, Makefile (alvo test:), package.json",
    );
  return toExecutionTicket(
    { ...input, model: model ?? undefined },
    {
      task_id: ids.taskId,
      attempt_id: `${ids.taskId}-a1`,
      report_path: ids.reportPath,
      base_sha: head,
      head_sha: null,
      validation: validationFromScripts(manifest.scripts ?? {}, additional, allowEmpty),
    },
  );
}

function sameWork(a: DelegateInput, b: DelegateInput): string | null {
  if (a.project_path !== b.project_path) return null;
  const sa = a.source?.trim();
  if (sa && sa === b.source?.trim()) return `PR (${sa})`;
  const ba = a.branch?.trim();
  if (ba && ba === b.branch?.trim()) return `branch ${ba}`;
  return null;
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
function isUncertainPromptError(err: unknown): boolean {
  return /timeout|timed out|aborted/i.test(errorMessage(err));
}

function formatSendBody(text: string, askId?: string, actionId?: string): string {
  if (askId !== undefined && actionId !== undefined)
    return `[resposta à pergunta ${askId}] ${formatActionBody(text, actionId)}`;
  if (askId !== undefined) return `[resposta à pergunta ${askId}] ${text}`;
  if (actionId !== undefined) return formatActionBody(text, actionId);
  return text;
}

function isDeadOpLock(dir: string): boolean {
  const pidFile = join(dir, "pid");
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== "EPERM";
      }
    }
  }
  return Date.now() - statSync(dir).mtimeMs > OP_LOCK_STALE_MS;
}

function isFallbackRaw(raw: string): boolean {
  try {
    return (JSON.parse(raw) as { source?: unknown }).source === "fallback";
  } catch {
    return false;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const PRESENTATION_SOURCE = "pi-factory";
const STARTUP_GRACE_MS = 60_000;

interface LaunchParts {
  taskId: string;
  taskDir: string;
  toolPolicy: string;
  projected: boolean;
  forkSession?: string;
  briefRevised?: boolean;
  model: string | null | undefined;
  mode: ReturnType<typeof buildIntake>["mode"];
  releases: string[];
  workerExtPath: string;
  prReviewHookPath: string | undefined;
}

// keep: a lista de argumentos do pi é a mesma para o Herdr e para o headless; só o embrulho de isolamento muda.
// keep: comando do worker headless: o bwrap embrulha o runner do shim; o pi nasce dentro do sandbox.
export function headlessLaunchCommand(p: {
  taskId: string;
  taskDir: string;
  worktree: string;
  piArgs: string[];
  stateDir: string;
  toolPolicy: string;
}): string[] {
  const socket = join(p.taskDir, "worker.sock");
  // keep: o worker headless leva a identidade da tarefa no ambiente, como o caminho Herdr; sem ela a extensão não grava ack.
  const env = headlessEnvArgs({ taskId: p.taskId, taskDir: p.taskDir, stateDir: p.stateDir, toolPolicy: p.toolPolicy });
  // keep: o runner é TypeScript; o node puro não carrega .ts (ERR_UNKNOWN_FILE_EXTENSION), então o tsx fixado no projeto entra como loader.
  return workerSandboxArgs(p.stateDir, p.taskDir, [
    "env",
    ...env,
    "node",
    "--import",
    tsxLoaderPath(),
    headlessRunnerPath(),
    socket,
    // keep: o pi do worker headless precisa do modo rpc; sem ele sobe em modo interativo, lê o terminal e nenhum comando JSONL é respondido. O modo fica aqui, não em piArgs, que é compartilhado com o Herdr.
    "pi",
    "--mode",
    "rpc",
    ...p.piArgs,
  ]);
}

// keep: o tsx é resolvido pelo módulo do projeto, não pelo cwd: a worktree da tarefa não tem node_modules.
function tsxLoaderPath(): string {
  return createRequire(import.meta.url).resolve("tsx");
}

// keep: o runner fica no mesmo pacote; resolve pelo módulo atual, como o worker-ext.
const here = dirname(fileURLToPath(import.meta.url));
function headlessRunnerPath(): string {
  return resolve(here, "../worker/headless-runner.ts");
}

function piLaunchArgs(p: LaunchParts): string[] {
  // keep: o Herdr recusa texto multilinha em argumento; o brief completo chega pela extensão do worker.
  // keep: herda o Pi global com --exclude-tools + --no-mcp para preservar ferramentas do usuário sem liberar coordenação/MCP por padrão.
  // keep: o hook pr-review da Factory roda no worker e é o único disparador de review (um por PR/head).
  const piArgs = ["-e", p.workerExtPath, ...hookArgs(p.prReviewHookPath), ...workerToolArgs(p.mode, p.releases)];
  if (p.forkSession) piArgs.push("--fork", p.forkSession);
  if (p.model) piArgs.push("--model", p.model);
  piArgs.push(launchMessage(join(p.taskDir, "brief.md"), p.forkSession !== undefined, p.mode, p.briefRevised === true));
  return piArgs;
}

function launchCommand(p: LaunchParts): string[] {
  const launch = ["pi", ...piLaunchArgs(p)];
  const stateDir = dirname(dirname(p.taskDir));
  if (!p.projected) return workerSandboxArgs(stateDir, p.taskDir, launch);
  // keep: o token do webhook fica fora do pane; qualquer leitura do pane o exporia.
  return workerSandboxArgs(stateDir, p.taskDir, [
    "env",
    "PI_ORCH_ROLE=worker",
    `PI_ORCH_TASK_ID=${p.taskId}`,
    `PI_ORCH_TASK_DIR=${p.taskDir}`,
    `PI_ORCH_STATE_DIR=${stateDir}`,
    `PI_ORCH_TOOL_POLICY=${p.toolPolicy}`,
    ...launch,
  ]);
}

// keep: o shim grava worker.pid logo ao subir o pi; espera curta e limitada, sem timer solto.
async function readWorkerPid(taskDir: string, timeoutMs = 10_000): Promise<number | null> {
  const file = join(taskDir, "worker.pid");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

export class Orchestrator {
  private readonly d: OrchDeps;
  private scope?: string;

  private readonly workerBackend: Pick<HerdrWorkerBackend, "send" | "open">;
  // keep: o lançador headless é obrigatório quando a borda o entrega; sem ele, o lançamento falha antes de criar a tarefa.
  private requireLauncher(): WorkerBackend {
    if (!this.d.launcher) throw new Error("backend headless não configurado");
    return this.d.launcher;
  }

  constructor(deps: OrchDeps) {
    this.d = deps;
    this.workerBackend = deps.workerBackend ?? new HerdrWorkerBackend(deps.herdr);
  }

  // keep: envio segue o backend da tarefa. headless fala com o socket do shim; herdr segue pelo pane.
  private sendVia(t: TaskRecord, text: string): Promise<void> {
    if (t.backend === "headless") return sendPromptToWorker(t.task_dir, text);
    return this.workerBackend.send(this.handleOf(t), text);
  }

  // keep: o handle é reconstruído do registro da tarefa; pane e terminal são os que o lançamento gravou.
  private handleOf(t: TaskRecord): WorkerHandle {
    return {
      backend: "herdr",
      pane_id: t.pane_id,
      tab_id: t.tab_id,
      terminal_id: t.terminal_id,
      workspace_id: t.workspace_id,
    };
  }

  private sharedWith?: (projectPath: string) => boolean;
  private idleSince = new Map<string, number>();
  private readonly startingTasks = new Set<string>();

  setScope(key: string, sharedWith?: (projectPath: string) => boolean): void {
    this.scope = key;
    this.sharedWith = sharedWith;
  }

  private mine(t: TaskRecord): boolean {
    if (this.scope === undefined || t.owner_key === this.scope) return true;
    return this.sharedWith !== undefined && this.sharedWith(t.project_path);
  }

  ownsTask(t: TaskRecord): boolean {
    return this.mine(t);
  }

  ownsProject(projectPath: string): boolean {
    return this.scope === undefined || (this.sharedWith?.(projectPath) ?? false);
  }

  private async withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    mkdirSync(this.d.tasksDir, { recursive: true });
    const dir = join(this.d.tasksDir, `${taskId}.oplock`);
    const deadline = Date.now() + OP_LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(dir);
        writeFileSync(join(dir, "pid"), String(process.pid));
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        try {
          if (isDeadOpLock(dir)) {
            rmSync(dir, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) throw new Error(`tarefa ${taskId} está ocupada com outra operação; tente de novo`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      return await fn();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  owned(): TaskRecord[] {
    return this.list().filter((t) => this.mine(t));
  }

  adoptUnowned(belongs: (projectPath: string) => boolean): number {
    if (this.scope === undefined) return 0;
    const scope = this.scope;
    return this.d.store.mutate((state) => {
      let n = 0;
      for (const t of Object.values(state.tasks)) {
        if (t.owner_key === undefined && belongs(t.project_path)) {
          t.owner_key = scope;
          n++;
        }
      }
      return n;
    });
  }

  // keep: encerrar (cancel, close, release) tarefa cuja sessão dona morreu; ficar com o painel e a worktree para sempre não ajuda ninguém. Tarefa de sessão viva e tarefa legada continuam protegidas, e enviar mensagem segue só para o dono.
  private assertCanEnd(taskId: string): void {
    const t = this.get(taskId);
    if (this.mine(t)) return;
    if (t.owner_key !== undefined && this.d.scopeHasLiveOwner?.(t.owner_key) === false) return;
    this.assertMine(taskId);
  }

  private assertMine(taskId: string): void {
    const t = this.get(taskId);
    if (this.mine(t)) return;
    const dono =
      t.owner_key === undefined
        ? "tarefa legada sem dono (o repo dela tem sessão viva ou está fora desta sessão)"
        : `de outra sessão do orquestrador (escopo ${t.owner_key})`;
    throw new Error(`tarefa ${taskId} é ${dono}; esta sessão só age sobre as próprias tarefas`);
  }

  get(taskId: string): TaskRecord {
    const t = this.d.store.loadAll().tasks[taskId];
    if (!t) throw new Error(`tarefa desconhecida: ${taskId}`);
    return t;
  }

  activeCount(): number {
    return this.list().filter((t) => t.status === "starting" || t.status === "running").length;
  }

  list(): TaskRecord[] {
    return Object.values(this.d.store.loadAll().tasks).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  private iso(ms = this.d.now()): string {
    return new Date(ms).toISOString();
  }

  private update(taskId: string, fn: (t: TaskRecord) => void): TaskRecord {
    const t = this.d.store.mutate((state) => {
      const t = state.tasks[taskId];
      if (!t) throw new Error(`tarefa desconhecida: ${taskId}`);
      fn(t);
      t.updated_at = this.iso();
      return t;
    });
    this.present(t);
    return t;
  }

  // keep: #225, último estado enviado por tarefa; evita reenviar o mesmo rótulo e, ao reiniciar (mapa vazio), reaplica em todos os panes vivos.
  private readonly presented = new Map<string, string>();

  private present(t: TaskRecord): void {
    const state = workerPresentation(t.status);
    if (state === null || !t.pane_id) return;
    if (this.presented.get(t.task_id) === state) return;
    this.presented.set(t.task_id, state);
    void this.reportPresentation(t, state).catch(() => {
      // keep: Herdr que recusa o comando (versão antiga) não pode derrubar a tarefa; a próxima transição tenta de novo.
      this.presented.delete(t.task_id);
    });
  }

  private async reportPresentation(t: TaskRecord, state: string): Promise<void> {
    const { owner } = await this.paneOwnership(t);
    if (owner !== "owned") {
      this.presented.delete(t.task_id);
      return;
    }
    await this.d.herdr.reportPaneState(t.pane_id, { source: PRESENTATION_SOURCE, state, seq: Date.now() });
  }

  private reportPath(t: TaskRecord): string {
    return join(t.task_dir, "report.json");
  }

  private async ensureWorkspace(
    projectPath: string,
    projectId: string,
  ): Promise<{ workspace_id: string; seeded_tab_id: string | null }> {
    const state = this.d.store.load();
    const known = state.workspaces[projectPath];
    if (known && (await this.d.herdr.workspaceIds()).includes(known.workspace_id)) return known;
    const created = await this.d.herdr.createWorkspace({ cwd: projectPath, label: projectId });
    const record = { workspace_id: created.workspace_id, seeded_tab_id: created.seeded_tab_id };
    this.d.store.mutate((s) => {
      s.workspaces[projectPath] = record;
    });
    return record;
  }

  private leaseOrAbort(projectPath: string, taskId: string): string {
    try {
      return this.d.leaseWorktree(projectPath, taskId);
    } catch (err) {
      throw new Error(`não consegui arrendar worktree para ${taskId}: ${errorMessage(err)}. Nada foi lançado.`);
    }
  }

  private async closeSurface(t: TaskRecord): Promise<void> {
    if (t.backend === "headless") return this.stopHeadless(t);
    if (t.projected) await this.d.herdr.closeWorkspace(t.workspace_id);
    else await this.d.herdr.closeTab(t.tab_id);
  }

  // keep: encerra o worker headless pelo backend; se o backend não tem o processo (reinício), mata o pid registrado só se ele ainda for o worker (regra do lock).
  private async stopHeadless(t: TaskRecord): Promise<void> {
    await this.requireLauncher().stop(t.task_id);
    if (t.worker_pid && isHolderAlive({ pid: t.worker_pid, proc_start_ticks: t.worker_proc_start_ticks ?? null })) {
      process.kill(t.worker_pid, "SIGTERM");
    }
  }

  private async assertSpacesFloor(): Promise<void> {
    const v = await this.d.herdr.clientVersion();
    if (belowFloor(v)) {
      throw new Error(
        `workspace por tarefa (PI_ORCH_PRESENTATION_SPACES=1) exige Herdr ${PRESENTATION_FLOOR} ou mais; encontrado: ${v ?? "desconhecido"}. Nada foi lançado.`,
      );
    }
  }

  checkDelegate(input: DelegateInput): void {
    this.assertContract(input);
    resolveModel(input.model, this.d.availableModels());
    buildIntake({ ...input, model: input.model });
    this.assertNotActive(input);
  }

  // keep: #240 gate antes de qualquer pane, worktree ou registro; a recusa lista os campos ausentes ou o conflito.
  private assertContract(input: DelegateInput): void {
    const conflict = publicationConflict(input);
    if (conflict) throw new Error(conflict);
    const protectedRefusal = protectedCheckoutRefusal(input, homedir());
    if (protectedRefusal) throw new Error(protectedRefusal);
    const origin = isIssueWork(input) ? this.originRepoOf(input.project_path) : null;
    const refusal = checkIssueDelegation(input, origin);
    if (refusal) throw new Error(refusal);
  }

  private originRepoOf(projectPath: string): string | null {
    try {
      return repoFromRemote(
        execFileSync("git", ["remote", "get-url", "origin"], { cwd: projectPath, encoding: "utf8" }),
      );
    } catch {
      return null;
    }
  }

  checkBatch(inputs: DelegateInput[]): void {
    const seen: DelegateInput[] = [];
    for (const input of inputs) {
      this.checkDelegate(input);
      for (const earlier of seen) {
        const dup = sameWork(earlier, input);
        if (dup) throw new Error(`o lote traz duas tarefas para a mesma ${dup}; nada foi lançado`);
      }
      seen.push(input);
    }
  }

  projectIdFor(projectPath: string): string {
    const base = basename(projectPath);
    const clash = this.list().some((t) => t.project_id === base && t.project_path !== projectPath);
    return clash ? `${basename(dirname(projectPath))}/${base}` : base;
  }

  activeConflict(input: DelegateInput): { task: TaskRecord; label: string } | null {
    for (const t of this.list()) {
      if (!isActive(t.status) || t.project_path !== input.project_path) continue;
      const dup = sameWork(
        { ...input, source: t.source ?? undefined, branch: t.branch ?? undefined, project_path: t.project_path },
        input,
      );
      if (dup) return { task: t, label: dup };
    }
    return null;
  }

  private assertNotActive(input: DelegateInput): void {
    const c = this.activeConflict(input);
    if (c)
      throw new Error(
        `já existe a tarefa ${c.task.task_id} ativa para a mesma ${c.label} (${c.task.status}); aguarde ou cancele antes de lançar outra`,
      );
  }

  private async openSurface(p: {
    input: DelegateInput;
    projected: boolean;
    projectId: string;
    worktree: string;
    taskId: string;
    taskDir: string;
    toolPolicy: string;
  }): Promise<{ ws: { workspace_id: string }; tab: TabResult; spaceId?: string }> {
    const { input, projected, worktree, taskId, taskDir, toolPolicy } = p;
    const label = workerTabName(input.role, taskId.slice(2));
    if (projected) {
      const space = await this.d.herdr.createWorkspace({ cwd: worktree, label });
      const tab = { tab_id: space.seeded_tab_id, pane_id: space.pane_id, terminal_id: space.terminal_id };
      return { ws: space, tab, spaceId: space.workspace_id };
    }
    const ws = await this.ensureWorkspace(input.project_path, p.projectId);
    const ghEnv = (this.d.workerGhEnv ?? workerGhEnvFor)(input.project_path);
    const tab = await this.d.herdr.createTab({
      workspaceId: ws.workspace_id,
      cwd: worktree,
      label,
      env: {
        ...ghEnv,
        PI_ORCH_ROLE: "worker",
        PI_ORCH_TASK_ID: taskId,
        PI_ORCH_TASK_DIR: taskDir,
        PI_ORCH_STATE_DIR: dirname(this.d.tasksDir),
        PI_ORCH_TOOL_POLICY: toolPolicy,
        ...(this.d.hookUrl && this.d.hookToken
          ? { PI_ORCH_HOOK_URL: this.d.hookUrl, PI_ORCH_HOOK_TOKEN: this.d.hookToken }
          : {}),
      },
    });
    return { ws, tab };
  }

  async delegate(
    rawInput: DelegateInput,
    opts: { forkSession?: string; briefRevised?: boolean } = {},
  ): Promise<TaskRecord> {
    if (rawInput.launch_key) {
      const recovered = this.reconcileDelegateLaunch(rawInput.launch_key);
      if (recovered) return recovered;
    }
    const input = this.d.enrichSource ? await this.d.enrichSource(rawInput) : rawInput;
    const badRelease = invalidToolRelease(input.allowed_tools ?? []);
    if (badRelease) throw new Error(badRelease);
    this.assertContract(input);
    this.assertNotActive(input);
    const model = this.d.chooseModel
      ? (await this.d.chooseModel(input.model)).model
      : resolveModel(input.model, this.d.availableModels());
    const projectId = this.projectIdFor(input.project_path);
    const intake = buildIntake({ ...input, model });
    const releases = input.allowed_tools ?? [];
    const toolPolicy = JSON.stringify(makeToolPolicy(intake.mode, releases));
    const projected = this.d.presentationSpaces === true && !this.d.dryRun;
    if (projected) await this.assertSpacesFloor();

    // keep: orçamento validado antes de qualquer efeito colateral; valor explícito inválido não lança tarefa.
    const dialogueBudget = resolveDialogueBudget(input.dialogue_budget, process.env.PI_ORCH_DIALOGUE_BUDGET);
    const taskId = `t-${this.d.newHex()}`;
    const workerId = workerAgentName(input.project_path, taskId.slice(2));
    const taskDir = join(this.d.tasksDir, taskId);
    const briefPath = join(taskDir, "brief.md");
    const reportPath = join(taskDir, "report.json");
    const launchAction = input.launch_key ? launchActionId(input.launch_key) : null;
    if (launchAction && input.launch_key) {
      this.setOutboxEntry({
        action_id: launchAction,
        kind: "delegate",
        status: "in_flight",
        launch_key: input.launch_key,
        created_at: this.iso(),
        updated_at: this.iso(),
        reason: null,
      });
    }
    let worktree: string;
    try {
      // keep: #254 arrenda antes de brief, registro e pane; falha aborta sem tarefa nem pane. Dry-run não toca o treehouse.
      worktree = this.d.dryRun ? DRY_RUN_WORKTREE : this.leaseOrAbort(input.project_path, taskId);
    } catch (err) {
      if (launchAction && input.launch_key) {
        this.updateOutboxStatus(launchAction, "pending", { reason: errorMessage(err) });
      }
      throw err;
    }
    const ticket = ticketForDelegate(input, model ?? null, { taskId, reportPath });
    mkdirSync(taskDir, { recursive: true });

    writeFileSync(briefPath, maskSecrets(renderBrief(taskId, intake, reportPath, worktree)));
    if (ticket) writeFileSync(join(taskDir, TICKET_FILE), `${JSON.stringify(ticket, null, 2)}\n`);

    const deadlineAt = input.timeout_minutes ? this.iso(this.d.now() + input.timeout_minutes * 60_000) : null;
    const initialStatus: TaskStatus = this.d.dryRun ? "planned" : "starting";
    const now = this.iso();
    const record: TaskRecord = {
      task_id: taskId,
      ...(this.scope !== undefined ? { owner_key: this.scope } : {}),
      project_id: projectId,
      project_path: input.project_path,
      worktree_path: worktree,
      ...(input.launch_key ? { launch_key: input.launch_key } : {}),
      source: input.source?.trim() || null,
      branch: input.branch?.trim() || null,
      model: model ?? null,
      mode: input.mode,
      delegate_input: rawInput as unknown as Record<string, unknown>,
      released_tools: releases,
      role: input.role,
      worker_id: workerId,
      workspace_id: "",
      projected,
      tab_id: "",
      pane_id: "",
      terminal_id: "",
      status: initialStatus,
      task_dir: taskDir,
      brief_path: briefPath,
      created_at: now,
      updated_at: now,
      deadline_at: deadlineAt,
      question: null,
      result: null,
      artifacts: [],
      last_report_key: null,
      notified: true,
      error: null,
      dialogue: newDialogue(dialogueBudget),
      // keep: autorização vem do orquestrador (state.json), nunca de ticket.json, que o worker pode editar (issue #308).
      ...(input.auto_merge === undefined ? {} : { auto_merge: input.auto_merge }),
      ...(input.max_risk === undefined ? {} : { max_risk: input.max_risk }),
    };
    this.startingTasks.add(taskId);
    try {
      this.d.store.mutate((state) => {
        state.tasks[taskId] = record;
        if (launchAction) {
          state.outbox ??= {};
          state.outbox[launchAction] = {
            action_id: launchAction,
            kind: "delegate",
            status: "acknowledged",
            task_id: taskId,
            launch_key: input.launch_key ?? null,
            created_at: state.outbox[launchAction]?.created_at ?? now,
            updated_at: now,
            reason: null,
          };
        }
      });
      if (this.d.dryRun) return record;

      let tabId: string | undefined;
      let spaceId: string | undefined;
      try {
        if (this.d.launcher) {
          // keep: headless não cria aba nem pane; o worker nasce no bwrap, com o shim no socket da tarefa.
          const cmd = headlessLaunchCommand({
            taskId,
            taskDir,
            worktree,
            toolPolicy,
            piArgs: piLaunchArgs({
              taskId,
              taskDir,
              toolPolicy,
              projected: false,
              forkSession: opts.forkSession,
              briefRevised: opts.briefRevised,
              model,
              mode: intake.mode,
              releases,
              workerExtPath: this.d.workerExtPath,
              prReviewHookPath: this.d.prReviewHookPath,
            }),
            stateDir: dirname(this.d.tasksDir),
          });
          const handle = await this.requireLauncher().launch({
            taskId,
            taskDir,
            piArgs: cmd,
            command: cmd,
            cwd: worktree,
          });
          // keep: o pid do lançamento é o do bwrap; o pi é o que o shim grava em worker.pid. Sem o arquivo, o worker não é conferível.
          const piPid = await readWorkerPid(taskDir);
          const workerPid = piPid ?? handle.pid;
          this.update(taskId, (t) => {
            t.backend = "headless";
            t.worker_pid = workerPid;
            t.worker_proc_start_ticks = workerPid ? procStartTicks(workerPid) : null;
            t.status = "running";
          });
          // keep: em rpc o argumento posicional do pi é descartado e nenhum turno começa; o brief vai por prompt no socket, com a mesma mensagem do modo Herdr.
          // keep: o brief leva o marcador action_id; a extensão grava o ack quando o turno começa, e o orquestrador reconcilia por ele.
          const launchAction = sendActionId(taskId, undefined, this.d.newHex());
          await sendPromptToWorker(
            taskDir,
            formatActionBody(launchMessage(join(taskDir, "brief.md"), false, intake.mode, false), launchAction),
          );
          return this.get(taskId);
        }
        const surface = await this.openSurface({ input, projected, projectId, worktree, taskId, taskDir, toolPolicy });
        const { ws, tab } = surface;
        spaceId = surface.spaceId;
        tabId = tab.tab_id;
        this.update(taskId, (t) => {
          t.workspace_id = ws.workspace_id;
          t.tab_id = tab.tab_id;
          t.pane_id = tab.pane_id;
          t.terminal_id = tab.terminal_id;
        });
        const launch = launchCommand({
          taskId,
          taskDir,
          toolPolicy,
          projected,
          forkSession: opts.forkSession,
          briefRevised: opts.briefRevised,
          model,
          mode: intake.mode,
          releases,
          workerExtPath: this.d.workerExtPath,
          prReviewHookPath: this.d.prReviewHookPath,
        });
        await this.d.herdr.runInPane(tab.pane_id, launch.map(shellQuote).join(" "));
        await this.d.herdr.renamePane(tab.pane_id, workerId).catch(() => undefined);
        return this.update(taskId, (t) => {
          t.status = "running";
        });
      } catch (err) {
        if (spaceId) await this.d.herdr.closeWorkspace(spaceId).catch(() => undefined);
        else if (tabId) await this.d.herdr.closeTab(tabId).catch(() => undefined);
        this.update(taskId, (t) => {
          t.status = "failed";
          t.error = errorMessage(err);
          t.notified = false;
        });
        throw err;
      }
    } finally {
      this.startingTasks.delete(taskId);
    }
  }

  collect(taskId: string): boolean {
    const t = this.get(taskId);
    const file = this.reportPath(t);
    if (!existsSync(file)) return false;
    const raw = readFileSync(file, "utf8");
    const key = reportKey(raw);
    if (key === t.last_report_key) return false;
    let report: Report;
    try {
      report = validateReport(JSON.parse(raw), taskId);
    } catch (err) {
      this.update(taskId, (x) => {
        x.last_report_key = key;
        x.error = `relatório inválido ignorado: ${errorMessage(err)}`;
      });
      return false;
    }
    // keep: o relógio ocioso só vale para running; relatório aplicado tira a tarefa de running (#231).
    this.idleSince.delete(taskId);
    const previous = report.status === "failed" && isFallbackRaw(raw) ? this.lastArchivedDone(t) : null;
    if (previous) {
      // keep: a continuação que não entrega relatório não é concluída; o resultado anterior fica registrado no erro para o operador decidir.
      this.update(taskId, (x) => {
        x.status = "failed";
        x.result = report.result;
        x.question = null;
        x.artifacts = previous.artifacts;
        x.last_report_key = key;
        x.notified = false;
        x.error = `continuação encerrou sem orch_report; trabalho anterior registrado: ${previous.result ?? "(sem resultado)"}`;
      });
      this.d.onTerminal?.(taskId);
      return true;
    }
    const samePendingQuestion = t.status === "blocked" && report.status === "blocked" && t.question === report.question;
    const reopened = ["lost", "failed", "timeout"].includes(t.status)
      ? `antes marcada como ${t.status}${t.error ? ` (${t.error})` : ""}; o relatório válido chegou depois e prevalece`
      : null;
    this.update(taskId, (x) => {
      x.status = report.status;
      x.result = report.result;
      x.question = report.question;
      x.pending_ask = null;
      x.artifacts = report.artifacts;
      x.last_report_key = key;
      x.notified = samePendingQuestion ? t.notified : false;
      x.reopened_from = reopened;
      x.answered_at = null;
      x.error = null;
    });
    this.record(t, {
      from: "worker",
      to: "orquestrador",
      kind: "relatorio",
      status: report.status,
      ref: null,
      text: report.status === "blocked" ? (report.question ?? "") : report.result,
    });
    if (report.status !== "blocked") this.d.onTerminal?.(taskId);
    return true;
  }

  private lastArchivedDone(t: TaskRecord): Report | null {
    let best: { at: number; report: Report } | null = null;
    for (const name of readdirSync(t.task_dir)) {
      if (!/^report-[0-9a-f]+\.json$/.test(name)) continue;
      const path = join(t.task_dir, name);
      try {
        const report = validateReport(JSON.parse(readFileSync(path, "utf8")), t.task_id);
        if (report.status !== "done") continue;
        const at = statSync(path).mtimeMs;
        if (!best || at > best.at) best = { at, report };
      } catch {}
    }
    return best?.report ?? null;
  }

  // keep: #383, aviso do orquestrador não é tarefa: task_id fica como marcador fixo.
  private noticeEvent(n: OrchNotice): WatchEvent {
    return {
      event_id: n.id,
      task_id: "orquestrador",
      project_id: "orquestrador",
      status: "failed",
      result: null,
      question: null,
      artifacts: [],
      error: n.message,
      kind: "notice",
    };
  }

  resolveNotice(id: string): boolean {
    return resolveOrchNotice(this.d.store, id, this.d.now());
  }

  private toEvent(t: TaskRecord): WatchEvent {
    return {
      event_id: stableEventId({ task_id: t.task_id, status: t.status }, t.last_report_key),
      task_id: t.task_id,
      project_id: t.project_id,
      status: t.status,
      result: t.result,
      question: t.question,
      artifacts: t.artifacts,
      error: t.error,
      correction: t.reopened_from ?? null,
    };
  }

  private toAskEvent(t: TaskRecord, p: NonNullable<TaskRecord["pending_ask"]>): WatchEvent {
    const base: WatchEvent = {
      ...this.toEvent(t),
      kind: "ask",
      ask_id: p.id,
      question: p.question,
      result: p.context || null,
      hint: p.hint ?? null,
    };
    return { ...base, event_id: stableEventId(base) };
  }

  private toReplanEvent(t: TaskRecord, p: NonNullable<TaskRecord["pending_replan"]>): WatchEvent {
    const ev = p.evidence.join(", ");
    const base: WatchEvent = {
      ...this.toEvent(t),
      kind: "replan",
      replan_id: p.id,
      question: p.condition,
      result: `Evidências: ${ev}\nProposta: ${p.proposal}`,
    };
    return { ...base, event_id: stableEventId(base) };
  }

  private setTerminal(taskId: string, status: TaskStatus, error: string | null, diagnosis?: LostDiagnosis): WatchEvent {
    this.idleSince.delete(taskId);
    const t = this.update(taskId, (x) => {
      x.status = status;
      x.error = error;
      x.notified = false;
      // keep: diagnóstico e status na mesma escrita; crash entre as duas não deixa lost sem diagnóstico.
      if (diagnosis !== undefined) x.diagnosis = diagnosis;
    });
    this.d.onTerminal?.(taskId);
    return this.toEvent(t);
  }

  async refresh(taskId: string): Promise<WatchEvent | null> {
    this.syncUsage(taskId);
    this.collectAsk(taskId);
    this.collectReplan(taskId);
    const t = this.get(taskId);
    if (t.status !== "cancelled" && t.status !== "planned" && this.collect(taskId))
      return this.toEvent(this.get(taskId));
    if (
      t.status === "blocked" &&
      t.deadline_at !== null &&
      !t.deadline_notified &&
      this.d.now() >= Date.parse(t.deadline_at)
    ) {
      const at = t.deadline_at;
      this.update(taskId, (x) => {
        x.deadline_notified = true;
        x.notified = false;
        x.error = `o prazo (${at}) venceu enquanto a tarefa aguardava sua resposta; segue bloqueada. Responder, prorrogar ou cancelar?`;
      });
      return this.toEvent(this.get(taskId));
    }
    if (!isActive(t.status) || t.status === "blocked") return null;
    if (t.status === "starting" && this.isLaunchInProgress(t)) return null;
    if (t.deadline_at !== null && this.d.now() >= Date.parse(t.deadline_at)) {
      return this.setTerminal(
        taskId,
        "timeout",
        `prazo definido por você (${t.deadline_at}) foi atingido; o worker segue rodando`,
      );
    }
    const { owner, pane } = await this.paneOwnership(t);
    if (owner !== "owned") {
      // keep: diagnóstico antes de noteWorktree, que pode devolver a worktree e apagar o lease que ele lê.
      const diagnosis = this.diagnoseLost(t, owner === "mismatch" ? "trocou" : "ausente");
      this.noteWorktree(taskId);
      const reason = `pane ${owner === "missing" ? "não existe mais" : "trocou de agente"}`;
      return this.setTerminal(taskId, "lost", `${reason}. ${lostSummary(diagnosis)}`, diagnosis);
    }
    return t.status === "running" ? this.failIfIdleWithoutReport(taskId, pane, t) : null;
  }

  forgetDeadTab(taskId: string): boolean {
    this.assertMine(taskId);
    const t = this.get(taskId);
    if (isActive(t.status) || t.status === "planned" || !t.tab_id) return false;
    this.update(taskId, (x) => {
      x.tab_id = "";
    });
    return true;
  }

  setHook(url: string, token: string): void {
    this.d.hookUrl = url;
    this.d.hookToken = token;
  }

  async refreshAll(): Promise<void> {
    for (const t of this.owned()) {
      if (t.status !== "cancelled") await this.refresh(t.task_id).catch(() => null);
      await this.backfillDiagnosis(t.task_id).catch(() => null);
    }
  }

  // keep: tarefa lost antiga, sem diagnóstico, ganha um só na reconciliação; a segunda passagem encontra o campo e não regrava.
  private async backfillDiagnosis(taskId: string): Promise<void> {
    const t = this.get(taskId);
    if (t.status !== "lost" || t.diagnosis) return;
    const { owner } = await this.paneOwnership(t);
    if (owner === "owned") return;
    const diagnosis = this.diagnoseLost(t, owner === "mismatch" ? "trocou" : "ausente");
    this.update(taskId, (x) => {
      if (!x.diagnosis) x.diagnosis = diagnosis;
    });
  }

  // keep: só lê fontes locais (relatório, sessão, publish-state, worktree da própria tarefa); nunca fala com o pane.
  private diagnoseLost(t: TaskRecord, pane: "ausente" | "trocou"): LostDiagnosis {
    return diagnoseLostTask({
      now: this.iso(),
      task: t,
      report: this.reportFact(t),
      ...this.publishFacts(t),
      worktree: this.worktreeFact(t),
      session: workerSessionFile(t.task_dir),
      pane,
      prUrl: prUrlOf(t),
    });
  }

  private reportFact(t: TaskRecord): ReportFact {
    const file = this.reportPath(t);
    if (!existsSync(file)) return { state: "ausente" };
    try {
      const r = validateReport(JSON.parse(readFileSync(file, "utf8")), t.task_id);
      return { state: "valido", status: r.status, result: r.result };
    } catch (err) {
      return { state: "invalido", detail: errorMessage(err).slice(0, 160) };
    }
  }

  // keep: publish-state ilegível vira fonte indisponível; tratá-lo como ausente diria 'sem commit' onde pode haver commit.
  private publishFacts(t: TaskRecord): { publish: PublishState | null; publishError: string | null } {
    try {
      return { publish: readPublishState(t.task_dir), publishError: null };
    } catch (err) {
      return { publish: null, publishError: errorMessage(err).slice(0, 160) };
    }
  }

  private worktreeFact(t: TaskRecord): WorktreeFact {
    if (!this.d.inspectWorktree) return { state: "indisponivel", detail: "inspeção de worktree não configurada" };
    try {
      const lease = this.d.inspectWorktree(t);
      return lease ? { state: "encontrada", ...lease } : { state: "ausente" };
    } catch (err) {
      return { state: "indisponivel", detail: errorMessage(err).slice(0, 160) };
    }
  }

  async close(taskId: string): Promise<TaskRecord> {
    return (await this.closeOutcome(taskId)).task;
  }

  async closeMerged(taskId: string): Promise<{ task: TaskRecord; closed: boolean; reason: string | null }> {
    const outcome = await this.closeOutcome(taskId);
    this.forgetDeadTab(taskId);
    return { ...outcome, task: this.get(taskId) };
  }

  async closeOutcome(taskId: string): Promise<{ task: TaskRecord; closed: boolean; reason: string | null }> {
    return this.withTaskLock(taskId, () => this.closeOutcomeLocked(taskId));
  }

  private async closeOutcomeLocked(
    taskId: string,
  ): Promise<{ task: TaskRecord; closed: boolean; reason: string | null }> {
    this.assertCanEnd(taskId);
    const t = this.get(taskId);
    const owner = await this.ownership(t);
    if (owner === "mismatch") {
      throw new Error(`tab ${t.tab_id} não corresponde mais à tarefa ${taskId}; nada foi fechado`);
    }
    let reason: string | null = null;
    if (owner === "owned") await this.closeSurface(t);
    else reason = "a pane da tarefa não existe mais no Herdr; nada foi fechado";
    this.update(taskId, (x) => {
      x.notified = true;
      if (!isActive(t.status)) {
        x.pr_watch_done = true;
        x.tab_id = "";
      }
    });
    // keep: fechar a aba de tarefa terminal encerra o trabalho; a worktree volta ao pool sem aviso (o treehouse recusa a suja). Tarefa ativa não é tocada.
    if (!isActive(t.status)) this.noteWorktree(taskId);
    return { task: this.get(taskId), closed: owner === "owned", reason };
  }

  setVerification(
    taskId: string,
    v: { verdict: "approved" | "rejected" | "not_applicable" | "unverified"; reason: string },
  ): void {
    this.update(taskId, (x) => {
      x.verification = v;
    });
  }

  private syncUsage(taskId: string): void {
    const file = join(this.get(taskId).task_dir, "usage.json");
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        total?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          totalTokens?: number;
          cost?: number;
          costFromProvider?: boolean;
        };
        warm?: { cost?: number; costAvailable?: boolean; warmIds?: string[] };
        turns?: TurnRecord[];
      };
      const u = parsed.total;
      if (!u || typeof u.totalTokens !== "number") return;
      const next = {
        input: u.input ?? 0,
        output: u.output ?? 0,
        cacheRead: u.cacheRead ?? 0,
        cacheWrite: u.cacheWrite ?? 0,
        cost: u.cost ?? 0,
        costFromProvider: u.costFromProvider === true,
        cacheWarmCost: parsed.warm?.costAvailable === true ? (parsed.warm.cost ?? 0) : null,
        turns: Array.isArray(parsed.turns) ? summarizeTurns(parsed.turns) : null,
        totalTokens: u.totalTokens,
      };
      const cur = this.get(taskId).usage;
      if (cur && JSON.stringify(cur) === JSON.stringify(next)) return;
      this.update(taskId, (x) => {
        x.usage = next;
      });
    } catch {}
  }

  async relaunch(taskId: string, model?: string): Promise<TaskRecord> {
    return this.withTaskLock(taskId, () => this.relaunchLocked(taskId, model));
  }

  // keep: message só chega aqui pelo envio a painel morto com PR aberta (done ou failed); relançamento comum exige failed.
  private async relaunchLocked(taskId: string, model?: string, message?: string): Promise<TaskRecord> {
    this.assertMine(taskId);
    const old = this.get(taskId);
    if (isActive(old.status)) throw new Error(`tarefa ${taskId} ainda está ativa; use orch_cancel antes de relançar`);
    if (old.status !== "failed" && !(message !== undefined && old.status === "done"))
      throw new Error(`só relança tarefa falha (status: ${old.status}); ${proximoPasso(old.status)}`);
    if (!old.delegate_input)
      throw new Error(`tarefa ${taskId} não tem o pedido guardado; lance de novo com orch_delegate`);
    const reason = old.result ?? old.error ?? "";
    const kind = classifyFailure(reason);
    const report = [old.result, old.error].filter((s): s is string => !!s && s.trim() !== "").join("\n");
    const previous = workerSessionFile(old.task_dir);
    if (kind === "quota") {
      if (!model)
        throw new Error(`falha por cota em ${old.model ?? "modelo padrão"}: informe o modelo do relançamento`);
      if (model === old.model) throw new Error(`o modelo ${model} esgotou a cota; escolha outro`);
    }
    if (kind === "auth" && model && old.model && model.split("/")[0] === old.model.split("/")[0]) {
      throw new Error(`credencial falhou no provedor ${old.model.split("/")[0]}; escolha modelo de outro provedor`);
    }
    const notice = [
      relaunchNotice({
        taskId,
        context: relaunchContext(previous),
        kind,
        reportPath: this.reportPath(old),
        report,
        branch: old.branch ?? null,
        artifacts: old.artifacts,
      }),
      ...(message === undefined ? [] : [`Mensagem do orquestrador para esta tentativa (mesma branch):\n${message}`]),
    ].join("\n");
    const input = relaunchInput(old, model, notice);
    const task = await this.delegate(input, { forkSession: previous ?? undefined, briefRevised: true });
    this.update(task.task_id, (x) => {
      x.relaunched_from = taskId;
      // keep: o relançamento herda o gasto do diálogo; reiniciar a tarefa não pode zerar o orçamento.
      if (old.dialogue) x.dialogue = old.dialogue;
    });
    await this.closeSupersededLocked(taskId);
    return this.get(task.task_id);
  }

  private async closeSupersededLocked(taskId: string): Promise<void> {
    try {
      await this.closeOutcomeLocked(taskId);
    } catch {
      // keep: melhor esforço ao fechar a aba substituída; a nova tentativa já foi registrada e withTaskLock(taskId) está ativo.
    }
  }

  reopenNotice(taskId: string): void {
    this.update(taskId, (x) => {
      x.notified = false;
    });
  }

  // keep: check e marcação na mesma trava; ler fora dela deixa duas sessões pegarem o mesmo aviso.
  takeNotice(taskId: string): boolean {
    return this.d.store.mutate((state) => {
      const t = state.tasks[taskId];
      if (!t) throw new Error(`tarefa desconhecida: ${taskId}`);
      if (t.notified) return false;
      t.notified = true;
      t.updated_at = this.iso();
      return true;
    });
  }

  async inbox(opts: { consume?: boolean } = {}): Promise<WatchEvent[]> {
    return (await this.inboxPage(opts)).items;
  }

  async inboxPage(opts: { consume?: boolean; limit?: number } = {}): Promise<{ items: WatchEvent[]; omitted: number }> {
    const consume = opts.consume !== false;
    if (consume) await this.refreshAll();
    const pending = this.owned().filter(
      (t) => t.status === "blocked" || (!t.notified && !isActive(t.status) && t.status !== "cancelled"),
    );
    const ordered = [
      ...pending.filter((t) => t.status === "blocked"),
      ...pending.filter((t) => t.status !== "blocked"),
    ];
    const shown = ordered.slice(0, opts.limit ?? ordered.length);
    for (const t of shown) if (consume && t.status !== "blocked") this.takeNotice(t.task_id);
    // keep: #383, avisos do orquestrador ficam na inbox até o operador resolver, antes das tarefas.
    const notices = openNotices(this.d.store.load()).map((n) => this.noticeEvent(n));
    return {
      items: [...notices, ...shown.map((t) => this.toEvent(t))],
      omitted: ordered.length - shown.length,
    };
  }

  private takePending(taskId: string): WatchEvent | null {
    const t = this.get(taskId);
    const pending =
      !t.notified &&
      (t.status === "blocked" || (!isActive(t.status) && t.status !== "cancelled" && t.status !== "planned"));
    if (!pending || !this.takeNotice(taskId)) return null;
    this.update(taskId, (x) => {
      x.delivery_pending = t.status;
    });
    return this.toEvent(t);
  }

  // keep: só a entrega confirmada tira o pendente; se o processo cair antes, pendingNotices() reenvia.
  markDelivered(taskId: string, status: string): void {
    if (this.get(taskId).delivery_pending !== status) return;
    this.update(taskId, (x) => {
      x.delivery_pending = null;
    });
    this.record(this.get(taskId), {
      from: "worker",
      to: "orquestrador",
      kind: "entrega",
      status: "entregue",
      ref: status,
      text: "",
    });
  }

  // keep: pergunta operacional não muda o status; só vira pendente de aviso, nunca blocked nem decisão do usuário.
  private collectAsk(taskId: string): void {
    const t = this.get(taskId);
    if (t.status !== "running") return;
    const ask = latestAsk(t.task_dir);
    if (!ask || ask.id === t.last_ask_id) return;
    // keep: pergunta repetida sem evidência nova não gera sequência ilimitada: a primeira oferece uma estratégia, a segunda bloqueia com resumo para decisão humana.
    const before = t.dialogue ?? newDialogue(DIALOGUE_BUDGET_DEFAULT);
    const verdict = judgeAsk(before, ask);
    const after = recordAsk(before, ask, verdict);
    const pending = t.pending_ask ?? null;
    if (verdict === "progress" || verdict === "redirect") {
      this.update(taskId, (x) => {
        x.last_ask_id = ask.id;
        x.dialogue = after;
        x.pending_ask = {
          id: ask.id,
          question: ask.question,
          context: ask.context,
          notified: false,
          hint: verdict === "redirect" ? redirectHint(after) : null,
        };
      });
    } else {
      // keep: parada do diálogo usa o caminho de decisão já existente (status blocked); não declara sucesso nem responde ao worker.
      this.update(taskId, (x) => {
        x.last_ask_id = ask.id;
        x.dialogue = after;
        x.pending_ask = null;
        x.status = "blocked";
        x.question = stopSummary(after, ask, verdict, pending ? { id: pending.id, question: pending.question } : null);
        x.notified = false;
        x.error = null;
      });
    }
    // keep: pergunta anterior sem resposta não some quando o diálogo para; o descarte fica na cronologia com o motivo.
    if (pending && verdict !== "progress" && verdict !== "redirect")
      this.record(t, {
        from: "worker",
        to: "orquestrador",
        kind: "pergunta",
        status: "descartada",
        ref: pending.id,
        text: `Pergunta sem resposta descartada: ${stopReason(after, verdict)}. Pergunta: ${pending.question}`,
      });
    // keep: a cronologia registra toda pergunta nova, entregue ou parada; o registro não altera a decisão.
    this.record(t, {
      from: "worker",
      to: "orquestrador",
      kind: "pergunta",
      status: "registrada",
      ref: ask.id,
      text: ask.question,
    });
  }

  private collectReplan(taskId: string): void {
    const t = this.get(taskId);
    if (t.status !== "running") return;
    const rev = pendingPlanRevision(t.task_dir);
    if (!rev || rev.id === t.last_replan_id) return;
    const total = readPlanRevisions(t.task_dir).length;
    const budget = replanBudgetFrom(process.env.PI_ORCH_MAX_REPLANS);
    if (rev.scope_impact || total > budget) {
      const reason = rev.scope_impact
        ? `mudança de escopo solicitada em PLAN_REVIEW (${rev.condition})`
        : `orçamento de replanejamentos excedido (${total}/${budget})`;
      resolvePlanRevision(t.task_dir, rev.id, "escalated", reason, this.iso());
      this.update(taskId, (x) => {
        x.last_replan_id = rev.id;
        x.pending_replan = null;
        x.status = "blocked";
        x.question = `Revisão de plano ${rev.id} escalada (${reason}). Evidência: ${rev.evidence.join(", ")}. Proposta: ${rev.proposal}. Registro: ${PLAN_REVISIONS_FILE}.`;
        x.notified = false;
        x.error = null;
      });
      this.record(t, {
        from: "worker",
        to: "orquestrador",
        kind: "replan",
        status: "escalada",
        ref: rev.id,
        text: rev.condition,
      });
      return;
    }
    this.update(taskId, (x) => {
      x.last_replan_id = rev.id;
      x.pending_replan = {
        id: rev.id,
        condition: rev.condition,
        evidence: rev.evidence,
        proposal: rev.proposal,
        scope_impact: rev.scope_impact,
        notified: false,
      };
    });
    this.record(t, {
      from: "worker",
      to: "orquestrador",
      kind: "replan",
      status: "registrada",
      ref: rev.id,
      text: rev.condition,
    });
  }

  // keep: marca entregue só se a pergunta ainda é a pendente; resposta já enviada não precisa de marca.
  markAskDelivered(taskId: string, askId: string): void {
    const first = this.d.store.mutate((state) => {
      const t = state.tasks[taskId];
      if (!t?.pending_ask || t.pending_ask.id !== askId || t.pending_ask.delivered) return false;
      t.pending_ask.delivered = true;
      t.updated_at = this.iso();
      return true;
    });
    if (first)
      this.record(this.get(taskId), {
        from: "worker",
        to: "orquestrador",
        kind: "entrega",
        status: "entregue",
        ref: askId,
        text: "",
      });
  }

  markEventDelivered(e: WatchEvent): void {
    if (e.kind === "notice" && e.event_id !== undefined) markNoticeDelivered(this.d.store, e.event_id);
    else if (e.kind === "ask" && e.ask_id !== undefined) this.markAskDelivered(e.task_id, e.ask_id);
    else if (e.kind === "replan" && e.replan_id !== undefined) {
      this.d.store.mutate((state) => {
        const t = state.tasks[e.task_id];
        if (!t?.pending_replan || t.pending_replan.id !== e.replan_id || t.pending_replan.delivered) return false;
        t.pending_replan.delivered = true;
        t.updated_at = this.iso();
        return true;
      });
    } else this.markDelivered(e.task_id, e.status);
  }

  private takeAsk(taskId: string): WatchEvent | null {
    // keep: sem pergunta pendente não abre escrita; cada escrita invalida o cache do Store e relê o state.json inteiro (issue #303).
    const seen = this.get(taskId).pending_ask;
    if (!seen || seen.notified) return null;
    const pending = this.d.store.mutate((state) => {
      const t = state.tasks[taskId];
      if (!t) throw new Error(`tarefa desconhecida: ${taskId}`);
      if (!t.pending_ask || t.pending_ask.notified) return null;
      t.pending_ask.notified = true;
      t.updated_at = this.iso();
      return { ...t.pending_ask };
    });
    if (!pending) return null;
    return this.toAskEvent(this.get(taskId), pending);
  }

  private takeReplan(taskId: string): WatchEvent | null {
    const seen = this.get(taskId).pending_replan;
    if (!seen || seen.notified) return null;
    const claimed = this.d.store.mutate((s) => {
      const t = s.tasks[taskId];
      if (!t?.pending_replan || t.pending_replan.notified) return null;
      t.pending_replan.notified = true;
      t.updated_at = this.iso();
      return { ...t.pending_replan };
    });
    return claimed ? this.toReplanEvent(this.get(taskId), claimed) : null;
  }

  async noticeFor(taskId: string): Promise<WatchEvent | null> {
    if (!this.mine(this.get(taskId))) return null;
    await this.refresh(taskId).catch(() => null);
    return this.takeAsk(taskId) ?? this.takeReplan(taskId) ?? this.takePending(taskId);
  }

  async sweep(): Promise<WatchEvent[]> {
    const out: WatchEvent[] = [];
    for (const t of this.owned()) {
      if (t.status === "cancelled") continue;
      const ev = await this.noticeFor(t.task_id);
      if (ev) out.push(ev);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return out;
  }

  async pendingNotices(): Promise<WatchEvent[]> {
    this.reconcileOutbox();
    const out = await this.sweep();
    const seen = new Set(out.filter((e) => e.kind !== "ask" && e.kind !== "replan").map((e) => e.task_id));
    const asked = new Set(out.filter((e) => e.kind === "ask").map((e) => e.task_id));
    const replanned = new Set(out.filter((e) => e.kind === "replan").map((e) => e.task_id));
    const outboxMap = this.d.store.load().outbox ?? {};
    // keep: pendente só volta se ainda é o estado atual; pergunta já respondida não é reenviada.
    for (const t of this.owned()) {
      if (t.delivery_pending !== t.status || seen.has(t.task_id)) continue;
      out.push(this.toEvent(t));
    }
    // keep: pergunta reivindicada mas não entregue (queda entre o aviso e o LLM) volta no início, uma vez.
    for (const t of this.owned()) {
      const p = t.pending_ask;
      if (!p || p.delivered || asked.has(t.task_id) || t.status !== "running") continue;
      if (this.hasBlockedSendOutbox(outboxMap, t.task_id, p.id)) continue;
      out.push(this.toAskEvent(t, p));
    }
    // keep: #383, aviso do orquestrador vai ao chat uma vez; a inbox o mantém até resolver.
    for (const n of openNotices(this.d.store.load())) {
      if (!n.delivered) out.push(this.noticeEvent(n));
    }
    for (const t of this.owned()) {
      const rp = t.pending_replan;
      if (!rp || rp.delivered || replanned.has(t.task_id) || t.status !== "running") continue;
      out.push(this.toReplanEvent(t, rp));
    }
    return out;
  }

  private hasBlockedSendOutbox(outboxMap: Record<string, OutboxEntry>, taskId: string, askId: string): boolean {
    return Object.values(outboxMap).some(
      (e) =>
        e.kind === "send" &&
        e.task_id === taskId &&
        e.ask_id === askId &&
        (e.status === "in_flight" || e.status === "needs_reconciliation"),
    );
  }

  // keep: cronologia é leitura pura; mesma regra de dono das demais ações, e o texto sai compacto salvo detail.
  history(taskId: string, opts: { limit?: number; offset?: number; detail?: boolean }): HistoryPage {
    this.assertMine(taskId);
    return readHistory(this.get(taskId).task_dir, opts);
  }

  // keep: cronologia é observabilidade; falha de gravação não pode fazer um envio já entregue parecer falho.
  private record(t: TaskRecord, e: Omit<HistoryInput, "at">): void {
    try {
      appendHistory(t.task_dir, { ...e, at: this.iso() });
    } catch {}
  }

  private recordSend(
    t: TaskRecord,
    text: string,
    kind: "mensagem" | "resposta",
    ref: string | null,
    status: "enviada" | "falhou",
  ): void {
    this.record(t, { from: "orquestrador", to: "worker", kind, status, ref, text });
  }

  async logs(taskId: string, lines?: number): Promise<string> {
    const t = this.get(taskId);
    const owner = await this.ownership(t);
    if (owner === "missing") throw new Error("o painel da tarefa não existe mais; nada foi lido");
    if (owner === "mismatch") throw new Error("o painel trocou de agente; nada foi lido");
    try {
      return maskSecrets(await this.d.herdr.readRecent(t.pane_id, clampLines(lines)));
    } catch (err) {
      throw logError(err);
    }
  }

  private setOutboxEntry(entry: OutboxEntry): void {
    this.d.store.mutate((s) => {
      s.outbox ??= {};
      s.outbox[entry.action_id] = entry;
    });
  }

  private updateOutboxStatus(
    actionId: string,
    status: OutboxStatus,
    patch: { task_id?: string | null; reason?: string | null } = {},
  ): void {
    this.d.store.mutate((s) => {
      const prev = s.outbox?.[actionId];
      if (!prev) return;
      s.outbox![actionId] = {
        ...prev,
        status,
        ...(patch.task_id !== undefined ? { task_id: patch.task_id } : {}),
        ...(patch.reason !== undefined ? { reason: patch.reason } : {}),
        updated_at: this.iso(),
      };
    });
  }

  private outboxLookup(actionId: string, taskId: string, askId?: string): OutboxEntry | null {
    const map = this.d.store.load().outbox ?? {};
    if (map[actionId]) return map[actionId];
    if (askId === undefined) return null;
    return (
      Object.values(map).find(
        (e) =>
          e.kind === "send" &&
          e.task_id === taskId &&
          e.ask_id === askId &&
          (e.status === "in_flight" || e.status === "needs_reconciliation"),
      ) ?? null
    );
  }

  private reconcileDelegateLaunch(launchKey: string): TaskRecord | null {
    const existing = this.list().find((t) => t.launch_key === launchKey);
    const actionId = launchActionId(launchKey);
    if (existing) {
      const entry = this.d.store.load().outbox?.[actionId];
      if (entry && entry.status !== "acknowledged") {
        this.updateOutboxStatus(actionId, "acknowledged", { task_id: existing.task_id, reason: null });
      }
      return existing;
    }
    const entry = this.d.store.load().outbox?.[actionId];
    if (entry && (entry.status === "in_flight" || entry.status === "needs_reconciliation")) {
      if (entry.status === "in_flight") {
        this.updateOutboxStatus(actionId, "needs_reconciliation", {
          reason: "lançamento interrompido sem tarefa persistida; não relançar sem reconciliar",
        });
      }
      throw new Error(
        `reconciliação necessária (${actionId}): lançamento anterior com launch_key ${launchKey} interrompido; não relanço para evitar duplicata`,
      );
    }
    return null;
  }

  private reconcileSendEntry(t: TaskRecord, entry: OutboxEntry): "acknowledged" | "needs_reconciliation" {
    const acked = hasDurableAck(t.task_dir, { action_id: entry.action_id, ask_id: entry.ask_id });
    const status: OutboxStatus = acked ? "acknowledged" : "needs_reconciliation";
    const reason = acked ? null : "sem ack durável em acks.json após interrupção; entrega incerta";
    this.d.store.mutate((s) => {
      s.outbox ??= {};
      s.outbox[entry.action_id] = { ...entry, status, updated_at: this.iso(), reason };
      const task = s.tasks[t.task_id];
      if (acked && task && entry.ask_id && task.pending_ask?.id === entry.ask_id) {
        task.pending_ask = null;
        task.last_answered_ask_id = entry.ask_id;
        task.updated_at = this.iso();
      }
    });
    return status;
  }

  private reconcileSingleOutbox(entry: OutboxEntry, tasks: Record<string, TaskRecord>): OutboxEntry | null {
    if (entry.status !== "in_flight" && entry.status !== "needs_reconciliation") return null;
    if (entry.kind === "send" && entry.task_id) {
      const task = tasks[entry.task_id];
      if (!task || !this.mine(task)) return null;
      this.reconcileSendEntry(task, entry);
      return this.d.store.load().outbox?.[entry.action_id] ?? null;
    }
    if (entry.kind === "delegate" && entry.launch_key) {
      const hit = Object.values(tasks).find((t) => t.launch_key === entry.launch_key);
      if (hit && this.mine(hit)) {
        this.updateOutboxStatus(entry.action_id, "acknowledged", { task_id: hit.task_id, reason: null });
      } else if (entry.status === "in_flight") {
        this.updateOutboxStatus(entry.action_id, "needs_reconciliation", {
          reason: "lançamento interrompido antes de persistir tarefa",
        });
      }
      return this.d.store.load().outbox?.[entry.action_id] ?? null;
    }
    return null;
  }

  reconcileOutbox(): { acknowledged: OutboxEntry[]; needsReconciliation: OutboxEntry[] } {
    const acknowledged: OutboxEntry[] = [];
    const needsReconciliation: OutboxEntry[] = [];
    const state = this.d.store.load();
    for (const entry of Object.values(state.outbox ?? {})) {
      const res = this.reconcileSingleOutbox(entry, state.tasks);
      if (!res) continue;
      if (res.status === "acknowledged") acknowledged.push(res);
      else if (res.status === "needs_reconciliation") needsReconciliation.push(res);
    }
    return { acknowledged, needsReconciliation };
  }

  // keep: askId liga a resposta à pergunta; a checagem roda sob a trava, então replay ou corrida não envia duas vezes.
  async send(
    taskId: string,
    text: string,
    askId?: string,
    actionId?: string,
    opts?: { skipIssueScope?: boolean; images?: string[] },
  ): Promise<TaskRecord> {
    return this.withTaskLock(taskId, () => this.sendLocked(taskId, text, askId, actionId, opts));
  }

  private handleExistingSendOutbox(t: TaskRecord, existing: OutboxEntry, askId?: string): TaskRecord | null {
    if (existing.status === "acknowledged") {
      throw new Error(
        askId !== undefined
          ? `pergunta ${askId} já foi respondida; nada foi enviado`
          : `ação ${existing.action_id} já confirmada; nada foi enviado`,
      );
    }
    if (existing.status === "in_flight" || existing.status === "needs_reconciliation") {
      if (this.reconcileSendEntry(t, existing) === "acknowledged") return this.get(t.task_id);
      throw this.sendError(
        t,
        `reconciliação necessária (${existing.action_id}): entrega anterior sem ack durável em acks.json; não reenvio automaticamente`,
        "confira com orch_logs antes de decidir o próximo passo.",
      );
    }
    return null;
  }

  private async sendLocked(
    taskId: string,
    textIn: string,
    askId?: string,
    actionId?: string,
    opts?: { skipIssueScope?: boolean; images?: string[] },
  ): Promise<TaskRecord> {
    this.assertMine(taskId);
    const t = this.get(taskId);
    // keep: imagens são copiadas antes de qualquer envio; caminho inválido recusa a mensagem inteira.
    const staged = opts?.images?.length ? stageImages(t.task_dir, opts.images, this.d.newHex()) : [];
    const note = attachmentNote(staged);
    const text = note ? `${textIn}\n\n${note}` : textIn;
    const resolvedActionId = actionId ?? sendActionId(taskId, askId, this.d.newHex());
    const existing = this.outboxLookup(resolvedActionId, taskId, askId);
    if (existing) {
      const recovered = this.handleExistingSendOutbox(t, existing, askId);
      if (recovered) return recovered;
    }
    const deadPr = askId === undefined ? await this.deadPanePr(t) : null;
    this.assertAcceptsMessage(t, text, askId, opts, deadPr !== null);
    if (deadPr) return this.relaunchForMessage(t, text, deadPr);
    // keep: a orientação sai do orquestrador, que já a validou contra a spec, a VISION ou o pedido (#256).
    const body = formatSendBody(text, askId, actionId);
    await this.assertPaneOwner(t);
    if (t.status === "blocked") return this.answerLocked(taskId, body, resolvedActionId);
    if (t.status === "done") return this.sendToDone(t, taskId, body, resolvedActionId);
    return this.sendToPendingAsk(t, body, resolvedActionId);
  }

  // keep: pane morta com PR aberta não é falha do envio: a mesma branch segue com um worker novo que recebe a mensagem.
  private async deadPanePr(t: TaskRecord): Promise<{ owner: string; name: string; number: number } | null> {
    if (t.status !== "done" && t.status !== "failed") return null;
    if ((await this.paneOwnership(t)).owner !== "missing") return null;
    const url = this.publishFacts(t).publish?.pr_url;
    return url ? prFromUrl(url) : null;
  }

  // keep: só relança se a PR segue OPEN na plataforma; estado guardado localmente pode estar velho. Falha de consulta recusa (falha fechada).
  private async relaunchForMessage(
    t: TaskRecord,
    text: string,
    pr: { owner: string; name: string; number: number },
  ): Promise<TaskRecord> {
    const label = `PR ${pr.owner}/${pr.name}#${pr.number}`;
    let state: string;
    try {
      state = (await (this.d.prState ?? fetchPrStateAt)(t.project_path, pr)).state;
    } catch (err) {
      throw this.sendError(
        t,
        `não consegui consultar a ${label} para decidir o relançamento (${errorMessage(err)}); nada foi enviado`,
        "confira com orch_status e a conexão com o GitHub; depois use orch_send de novo.",
      );
    }
    if (state !== "OPEN")
      throw this.sendError(
        t,
        `${label} está ${state}; o painel sumiu e não há o que relançar; nada foi enviado`,
        "confira com orch_status; para trabalho novo use orch_delegate.",
      );
    try {
      return await this.relaunchLocked(t.task_id, undefined, text);
    } catch (err) {
      throw this.sendError(
        t,
        `o painel da tarefa não existe mais e o relançamento na mesma branch falhou (${errorMessage(err)}); nada foi enviado`,
        "confira com orch_status; resolva a causa e use orch_relaunch.",
      );
    }
  }

  private assertAcceptsMessage(
    t: TaskRecord,
    text: string,
    askId?: string,
    opts?: { skipIssueScope?: boolean },
    relaunching = false,
  ): void {
    if (
      t.status !== "running" &&
      t.status !== "blocked" &&
      t.status !== "done" &&
      !(relaunching && t.status === "failed")
    )
      throw new Error(`tarefa ${t.task_id} não aceita mensagem (status: ${t.status}); ${proximoPasso(t.status)}`);
    if (text.trim() === "") throw new Error("mensagem vazia");
    // keep: #395, autorização do operador só chega ao worker com a mensagem original citada; afirmação solta é recusada antes de qualquer envio.
    const claim = operatorAuthorizationClaim(text);
    if (claim) throw new Error(claim);
    if (!opts?.skipIssueScope) {
      // keep: #240 troca de escopo recusada antes de painel ou estado; a tarefa segue como estava.
      const scope = issueSendScope({ source: t.source, mode: t.mode }, text);
      if (scope) throw new Error(scope);
    }
    if (askId !== undefined) {
      if (t.last_answered_ask_id === askId) throw new Error(`pergunta ${askId} já foi respondida; nada foi enviado`);
      if (t.status !== "running" || t.pending_ask?.id !== askId)
        throw new Error(`pergunta ${askId} não está pendente nesta tarefa; nada foi enviado`);
    } else if (t.pending_ask) {
      // keep: sem ask_id, um replay após crash reenviaria a resposta; por isso a recusa cita o id pendente.
      throw new Error(
        `há pergunta pendente ${t.pending_ask.id}; responda com orch_send ask_id="${t.pending_ask.id}"; nada foi enviado`,
      );
    }
  }

  private async assertPaneOwner(t: TaskRecord): Promise<void> {
    const owner = await this.ownership(t);
    if (owner === "missing")
      throw this.sendError(
        t,
        "o painel da tarefa não existe mais; nada foi enviado",
        "confira com orch_status antes de qualquer nova tentativa; não reenvie a outro painel.",
      );
    if (owner === "mismatch")
      throw this.sendError(
        t,
        "o painel trocou de agente; nada foi enviado",
        "confira com orch_status; a resposta não vai para outro agente.",
      );
  }

  private startSendOutbox(taskId: string, actionId: string, askId: string | undefined): void {
    const now = this.iso();
    this.setOutboxEntry({
      action_id: actionId,
      kind: "send",
      status: "in_flight",
      task_id: taskId,
      ask_id: askId ?? null,
      created_at: now,
      updated_at: now,
      reason: null,
    });
  }

  private settleSendPromptFailure(
    t: TaskRecord,
    actionId: string,
    askId: string | undefined,
    err: unknown,
    revert?: () => void,
  ): boolean {
    if (hasDurableAck(t.task_dir, { action_id: actionId, ask_id: askId ?? null })) {
      this.reconcileSendEntry(t, {
        action_id: actionId,
        kind: "send",
        status: "in_flight",
        task_id: t.task_id,
        ask_id: askId ?? null,
        created_at: this.iso(),
        updated_at: this.iso(),
      });
      return true;
    }
    const detail = errorMessage(err);
    if (isUncertainPromptError(err)) {
      this.updateOutboxStatus(actionId, "needs_reconciliation", { reason: detail });
    } else {
      revert?.();
      this.updateOutboxStatus(actionId, "pending", { reason: detail });
    }
    return false;
  }

  private async sendToDone(t: TaskRecord, taskId: string, body: string, actionId: string): Promise<TaskRecord> {
    if (t.backend === "headless") {
      // keep: headless não tem pane; ocioso é o último turno gravado pelo shim ser agent_settled.
      if (!headlessIdle(t.task_dir)) throw new Error("o worker não está disponível e ocioso; nada foi enviado");
    } else {
      const pane = (await this.d.herdr.panes()).find((p) => p.pane_id === t.pane_id && p.terminal_id === t.terminal_id);
      // keep: o Herdr reporta "done" no painel de quem já terminou a vez; é o mesmo estado de espera por mensagem que "idle".
      const waiting = pane?.agent_status === "idle" || pane?.agent_status === "done";
      if (!pane || pane.agent !== "pi" || !waiting)
        throw new Error("o worker não está disponível e ocioso; nada foi enviado");
    }
    if (t.delegate_input) this.assertNotActive(t.delegate_input as unknown as DelegateInput);
    const report = this.reportPath(t);
    const previous = join(t.task_dir, `report-${this.d.newHex()}.json`);
    if (existsSync(report)) renameSync(report, previous);
    // keep: o relógio do ciclo anterior não pode sobreviver ao reenvio; começa do zero em running (#231).
    this.idleSince.delete(taskId);
    this.update(taskId, (x) => {
      x.status = "running";
      x.notified = true;
      x.question = null;
    });
    this.startSendOutbox(taskId, actionId, undefined);
    try {
      await this.sendVia(t, body);
    } catch (err) {
      const recovered = this.settleSendPromptFailure(t, actionId, undefined, err, () => {
        if (existsSync(previous) && !existsSync(report)) renameSync(previous, report);
        this.update(taskId, (x) => {
          x.status = "done";
          x.notified = t.notified;
        });
      });
      if (recovered) return this.get(taskId);
      this.recordSend(t, body, "mensagem", null, "falhou");
      throw err;
    }
    this.updateOutboxStatus(actionId, "acknowledged", { reason: null });
    this.recordSend(t, body, "mensagem", null, "enviada");
    return this.get(taskId);
  }

  private async sendToPendingAsk(t: TaskRecord, body: string, actionId: string): Promise<TaskRecord> {
    const taskId = t.task_id;
    // keep: a pergunta só sai do pendente depois do envio; falha no painel deixa a retentativa possível.
    const answered = t.pending_ask?.id;
    this.startSendOutbox(taskId, actionId, answered);
    try {
      await this.sendVia(t, body);
    } catch (err) {
      if (this.settleSendPromptFailure(t, actionId, answered, err)) return this.get(taskId);
      this.recordSend(t, body, answered === undefined ? "mensagem" : "resposta", answered ?? null, "falhou");
      if (answered === undefined) throw err;
      const detail = errorMessage(err);
      throw this.sendError(
        t,
        `falha ao enviar ao painel: ${detail}; nada foi confirmado`,
        `confira com orch_logs se o worker recebeu; se não recebeu, repita orch_send(task_id, text, ask_id="${answered}").`,
      );
    }
    this.recordSend(t, body, answered === undefined ? "mensagem" : "resposta", answered ?? null, "enviada");
    this.d.store.mutate((s) => {
      const now = this.iso();
      if (s.outbox?.[actionId]) s.outbox[actionId] = { ...s.outbox[actionId], status: "acknowledged", updated_at: now };
      const x = s.tasks[taskId];
      if (x && answered !== undefined) {
        // keep: só limpa se a pergunta ainda é a respondida; uma nova coletada durante o envio fica pendente.
        if (x.pending_ask?.id === answered) x.pending_ask = null;
        x.last_answered_ask_id = answered;
        x.updated_at = now;
      }
      if (x?.pending_replan && answered === undefined) {
        resolvePlanRevision(x.task_dir, x.pending_replan.id, "approved", body, now);
        x.pending_replan = null;
        x.updated_at = now;
      }
    });
    return this.get(taskId);
  }

  // keep: com pergunta pendente, a falha grava o motivo e mantém a pergunta para retentativa; sem pergunta, a mensagem é a de sempre.
  private sendError(t: TaskRecord, motivo: string, proximo: string): Error {
    const pending = t.pending_ask;
    if (!pending) return new Error(motivo);
    this.update(t.task_id, (x) => {
      if (x.pending_ask?.id === pending.id) x.pending_ask.send_error = motivo;
    });
    return new Error(`${motivo}. A pergunta ${pending.id} segue pendente: ${proximo}`);
  }

  async answer(taskId: string, text: string, actionId?: string): Promise<TaskRecord> {
    return this.withTaskLock(taskId, () => this.answerLocked(taskId, text, actionId));
  }

  private async answerLocked(taskId: string, text: string, actionId?: string): Promise<TaskRecord> {
    this.assertMine(taskId);
    const t = this.get(taskId);
    if (t.status !== "blocked")
      throw new Error(`tarefa ${taskId} não está bloqueada (status: ${t.status}); ${proximoPasso(t.status)}`);
    if (text.trim() === "") throw new Error("resposta vazia");
    const resolvedAction = actionId ?? sendActionId(taskId, undefined, this.d.newHex());
    this.startSendOutbox(taskId, resolvedAction, undefined);
    try {
      await this.sendVia(t, text);
    } catch (err) {
      if (this.settleSendPromptFailure(t, resolvedAction, undefined, err)) return this.get(taskId);
      this.recordSend(t, text, "resposta", null, "falhou");
      throw err;
    }
    this.updateOutboxStatus(resolvedAction, "acknowledged", { reason: null });
    this.recordSend(t, text, "resposta", null, "enviada");
    if (t.last_replan_id) {
      const rev = readPlanRevisions(t.task_dir).find((r) => r.id === t.last_replan_id && r.status === "escalated");
      if (rev) resolvePlanRevision(t.task_dir, rev.id, "approved", text, this.iso());
    }
    return this.update(taskId, (x) => {
      x.status = "running";
      x.question = null;
      x.notified = true;
      x.answered_at = this.iso();
    });
  }

  private async ownership(t: TaskRecord): Promise<"owned" | "missing" | "mismatch"> {
    return (await this.paneOwnership(t)).owner;
  }

  private isLaunchInProgress(t: TaskRecord): boolean {
    return (
      this.startingTasks.has(t.task_id) || (!t.pane_id && this.d.now() - Date.parse(t.created_at) < STARTUP_GRACE_MS)
    );
  }

  private async paneOwnership(
    t: TaskRecord,
  ): Promise<{ owner: "owned" | "missing" | "mismatch"; pane: PaneInfo | null }> {
    // keep: worker headless não tem pane; a vida é a do processo registrado (pid + proc_start_ticks), pela mesma regra do lock.
    if (t.backend === "headless") {
      const alive = isHolderAlive({ pid: t.worker_pid ?? 0, proc_start_ticks: t.worker_proc_start_ticks ?? null });
      return { owner: alive ? "owned" : "missing", pane: null };
    }
    const pane = (await this.d.herdr.panes()).find((p) => p.pane_id === t.pane_id) ?? null;
    if (!pane) return { owner: "missing", pane: null };
    return { owner: pane.terminal_id === t.terminal_id ? "owned" : "mismatch", pane };
  }

  // keep: o relógio só corre com pane ocioso ou aguardando; qualquer trabalho zera a contagem.
  private failIfIdleWithoutReport(taskId: string, pane: PaneInfo | null, t?: TaskRecord): WatchEvent | null {
    // keep: worker headless não tem pane; ociosidade é o último evento de turno agent_settled gravado pelo shim.
    const waiting =
      t?.backend === "headless"
        ? headlessIdle(t.task_dir)
        : pane?.agent_status === "idle" || pane?.agent_status === "done";
    if (!waiting) {
      this.idleSince.delete(taskId);
      return null;
    }
    const now = this.d.now();
    const since = this.idleSince.get(taskId) ?? now;
    this.idleSince.set(taskId, since);
    if (now - since < IDLE_NO_REPORT_MS) return null;
    this.idleSince.delete(taskId);
    const min = Math.round(IDLE_NO_REPORT_MS / 60_000);
    const ask = this.get(taskId).pending_ask;
    // keep: #394, cota esgotada não aparece no pane: o motivo real está no errorMessage da sessão do worker, então o erro de cota substitui a mensagem genérica de ociosidade.
    const quota = quotaReasonFromSession(workerSessionFile(this.get(taskId).task_dir));
    const answered = this.get(taskId).answered_at;
    const error = quota
      ? `worker parou por cota: ${quota.slice(0, 240)}. Relance com outro modelo (orch_relaunch).`
      : answered
        ? `resposta enviada em ${answered}, mas o worker ficou ocioso por ${min} min sem novo relatório (aguardando novo relatório); responda de novo, relance ou cancele.`
        : ask
          ? `worker ficou ocioso por ${min} min aguardando resposta à pergunta "${ask.question.slice(0, 160)}"; a resposta não chegou. Responda com orch_send ou relance se necessário.`
          : `worker ficou ocioso por ${min} min sem chamar orch_report; a tarefa não entregou relatório. Veja orch_logs e relance se necessário.`;
    return this.setTerminal(taskId, "failed", error);
  }

  async cancel(taskId: string): Promise<TaskRecord> {
    return this.withTaskLock(taskId, () => this.cancelLocked(taskId));
  }

  private async cancelLocked(taskId: string): Promise<TaskRecord> {
    this.assertCanEnd(taskId);
    const t = this.get(taskId);
    // keep: worker headless concluído pode ter o pi ainda vivo (ele sai só depois do turno); cancelar encerra o processo mesmo com a tarefa terminal, sem reabrir o status.
    if (!isActive(t.status)) {
      if (
        t.backend === "headless" &&
        isHolderAlive({ pid: t.worker_pid ?? 0, proc_start_ticks: t.worker_proc_start_ticks ?? null })
      ) {
        await this.stopHeadless(t);
      }
      return t;
    }
    const owner = await this.ownership(t);
    if (owner === "mismatch") {
      throw new Error(`pane ${t.pane_id} não corresponde mais à tarefa ${taskId}; nada foi encerrado`);
    }
    if (owner === "owned") await this.closeSurface(t);
    this.update(taskId, (x) => {
      x.status = "cancelled";
      x.notified = true;
    });
    this.noteWorktree(taskId);
    return this.get(taskId);
  }

  private noteWorktree(taskId: string): void {
    const t = this.get(taskId);
    let note: string | null = null;
    try {
      note = this.d.releaseWorktree?.(t) ?? null;
    } catch (err) {
      note = `falha ao devolver a worktree: ${String(err).slice(0, 160)}`;
    }
    if (note !== null)
      this.update(taskId, (x) => {
        x.worktree_note = note;
      });
  }

  // keep: o ciclo periódico devolve pelo caminho assíncrono (sem bloquear o chat) e só grava a nota aqui.
  async releaseAsync(taskId: string, release: (t: TaskRecord) => Promise<string>): Promise<TaskRecord> {
    this.assertMine(taskId);
    const t = this.get(taskId);
    if (isActive(t.status)) return t;
    let note: string;
    try {
      note = await release(t);
    } catch (err) {
      note = `falha ao devolver a worktree: ${String(err).slice(0, 160)}`;
    }
    this.update(taskId, (x) => {
      x.worktree_note = note;
    });
    return this.get(taskId);
  }

  release(taskId: string): TaskRecord {
    this.assertCanEnd(taskId);
    const t = this.get(taskId);
    if (isActive(t.status))
      throw new Error(`tarefa ${taskId} ainda está ${t.status}; devolva a worktree só depois que terminar`);
    this.noteWorktree(taskId);
    return this.get(taskId);
  }

  async reconcile(): Promise<void> {
    this.reconcileOutbox();
    await this.refreshAll();
    for (const t of this.owned()) this.present(t);
  }
}
