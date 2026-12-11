import { execFile, execFileSync } from "node:child_process";
import type { WorkerBackend } from "../shared/always-on-contracts.ts";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRuntimeMode } from "./runtime-mode.ts";
import { OrchestratorSupervisor } from "./supervisor.ts";
import { DEFAULT_PRIORITY, pickModel, checkRequestedQuota, readQuota, type ProviderQuota } from "../shared/quota.ts";
import { HerdrCli } from "../shared/herdr.ts";
import { availableModels, resolveModel } from "../shared/models.ts";
import { Orchestrator, type DelegateInput, type WatchEvent } from "./orchestrator.ts";
import { TurnEndBackstop } from "./turn-end-backstop.ts";
import { workerLooksActive } from "./stall-classifier.ts";
import { activityOf } from "./activity-probe.ts";
import {
  prFromUrl,
  fetchPrState,
  fetchPrStateAt,
  originUrl,
  verificationLine,
  verifyPr,
  prStateLine,
  ghEnvFor,
} from "../shared/prs.ts";
import {
  NoticeClaims,
  PrActionWatch,
  mergedNoticeKey,
  ciInstruction,
  classifyCiFailure,
  conflictInstruction,
  failingChecks,
  isPrWatched,
  prUrlOf,
  prVerdict,
  type PrAction,
} from "./pr-watch.ts";
import { FixLoopStore, type FixAction, type FixRecord } from "./fix-loop.ts";
import { judgeDone, type VerifyEnv } from "./verify.ts";
import { FixQueue } from "./queue.ts";
import { ORCHESTRATOR_PANE_LABEL, orchestratorAgentName } from "../shared/label.ts";
import { Store, defaultStateDir } from "../shared/store.ts";
import { approvePrDelivery, deliveryFromFix, type IntegrationRoute } from "./delivery.ts";
import { findingsText, integrationFixText, reviewAssessment, reviewEvent } from "./review-verdict.ts";
import { readReview } from "../shared/review-verdict.ts";
import { ReviewDispatcher } from "../pr-review/dispatcher.ts";
import type { ReviewResult } from "../shared/review.ts";
import { ghMergeGithub } from "../shared/merge-gate-github.ts";
import { IntegrationStore, type MergeGithub } from "../shared/merge-gate.ts";
import { MergePolicyStore, type ReviewAssessment } from "../shared/merge-policy.ts";
import { PlanStore, effectiveRecoveryBudget, type PlanItem, type ScopeBinding } from "./plans.ts";
import { PlanDagRunner } from "./plan-dag-runner.ts";
import type { DeliveryDocs, UiDeliveryResult } from "../shared/delivery-docs.ts";
import { createDefaultTrackerCloser } from "../shared/tracker-close.ts";
import { missingVisionNotice, parseScopeVerdict, scopeReviewText } from "./scope.ts";
import { git } from "../shared/git.ts";
import { readVision } from "../shared/intake.ts";
import { OrphanReaper } from "./orphan-reaper.ts";
import { EVENT_POLICY, emitEvent, statusKind, wakesLlm, type EventSink } from "../policy/event-policy.ts";
import { orchestratorUsage } from "../shared/usage.ts";
import { NoticeBatcher } from "./notices.ts";
import { notificationFor, notifyArgs, notifyEnabled } from "../policy/notify.ts";
import { deliveryModeFor } from "../policy/event-policy.ts";
import { chainDepth, classifyFailure, failureHintFor, MAX_AUTO_RELAUNCH, nextModelFor } from "../policy/failure.ts";
import { maxActiveFrom } from "../policy/cap.ts";
import { isActive, type TaskRecord } from "../shared/contract.ts";
import {
  inspectLease,
  leaseTreehouse,
  listLeases,
  releaseLease,
  releaseLeaseAsync,
  treehouseOps,
  treehouseOpsAsync,
} from "../shared/worktrees.ts";
import { deadTabTaskIds, IdleWatch, idleSurfaces, prIdleMsFrom } from "./idle.ts";
import { execGhMerge, mergePr, type OrchMergeInput } from "./merge.ts";
import { PlanFailureWatch, writePlanFailure, type PlanFailure } from "./plan-failures.ts";
import { StallWatch, stallNoticeFor } from "./stall.ts";
import {
  acquireOwnership,
  hasLiveOwner,
  legacyAdopter,
  ownsByRepo,
  releaseOwnership,
  scopeKey,
  scopeOwnerDir,
} from "../shared/lock.ts";
import type { OrchestratorToolContext } from "./tools.ts";
import { createLifecycle } from "./lifecycle.ts";
import {
  askMessageFor,
  idleNoticeFor,
  modelMessageFor,
  orphanReleaseNoticeFor,
  projectLabel,
  replanMessageFor,
  taskHeadline,
} from "./messages.ts";

export {
  formatBrasilia,
  formatEvent,
  idleNoticeFor,
  modelMessageFor,
  orphanReleaseNoticeFor,
  projectLabel,
  taskHeadline,
} from "./messages.ts";

export const envPositive = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) && n > 0 ? n : fallback;
};

export async function runIdlePass<TLive>(opts: {
  readLive: () => Promise<TLive>;
  onHerdrFailure: () => void;
  onLive: (live: TLive) => void;
  steps: (() => Promise<void>)[];
}): Promise<void> {
  // keep: a falha do Herdr é reportada, mas não cancela os passos que não leem superfície (PR, planos); só onLive, que precisa das abas, fica de fora.
  let live: TLive | undefined;
  try {
    live = await opts.readLive();
  } catch {
    opts.onHerdrFailure();
  }
  if (live !== undefined) opts.onLive(live);
  // keep: falha de passo vai para o log com a causa; não para no passo seguinte (PR, planos) e não some em silêncio.
  for (const step of opts.steps) {
    await step().catch((err: unknown) => {
      console.error(`pi-orch: passo do ciclo ocioso falhou: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
const IDLE_CHECK_MS = envPositive(process.env.PI_ORCH_IDLE_MS, 60_000);
const IDLE_REMIND_MS = envPositive(process.env.PI_ORCH_IDLE_REMIND_MIN, 15) * 60_000;
const STALL_MIN = envPositive(process.env.PI_ORCH_STALL_MIN, 10);
const PR_CHECK_MS = envPositive(process.env.PI_ORCH_PR_CHECK_MIN, 5) * 60_000;

const here = dirname(fileURLToPath(import.meta.url));

// keep: no escopo do módulo, não da instância: o mesmo arquivo pode ser carregado 2x no processo (-e + .pi/extensions), e cada instância tem estado próprio.
const mergeNotices = new NoticeClaims(join(defaultStateDir(), "notice-claims.json"));

function readFailedCheckLog(runId: number | undefined, cwd: string, remote: string): Promise<string | null> {
  if (!runId) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "gh",
      ["run", "view", String(runId), "--log-failed"],
      { cwd, env: ghEnvFor(remote, process.env), timeout: 90_000 },
      (err, stdout) => {
        resolve(err ? null : stdout);
      },
    );
  });
}

// keep: gateway de GitHub injetável; o padrão delega às funções atuais, então o comportamento não muda.
export interface PrGateway {
  fetchPrState: typeof fetchPrState;
  fetchPrStateAt: typeof fetchPrStateAt;
  // keep: snapshot e merge do merge gate da PR passam pelo gateway; o padrão é o gh atual.
  mergeGithub: (remote: string, cwd: string) => MergeGithub;
  // keep: merge manual (orch_merge) executa o gh pr merge pelo gateway; o padrão é o execGhMerge atual.
  runMerge: typeof execGhMerge;
}

export const defaultPrGateway: PrGateway = {
  fetchPrState,
  fetchPrStateAt,
  mergeGithub: ghMergeGithub,
  runMerge: execGhMerge,
};

type OpenPrParams = [
  t: TaskRecord,
  source: string,
  pr: { owner: string; name: string; number: number },
  remote: string,
  s: Awaited<ReturnType<typeof fetchPrState>>,
  verdict: ReturnType<typeof prVerdict>,
];

export class FactoryCore {
  private readonly lifecycle = createLifecycle();
  private readonly eventSink: EventSink;
  private readonly stateDir = defaultStateDir();
  private readonly store = new Store(join(this.stateDir, "state.json"));
  private readonly dryRun = process.env.PI_ORCH_DRY_RUN === "1";
  private readonly maxActive = maxActiveFrom(process.env.PI_ORCH_MAX_ACTIVE);
  private owner = this.dryRun;
  private ownerPid: number | undefined;
  private ownerDir: string | undefined;
  assertWritable(): void {
    if (!this.owner)
      throw new Error(
        `sessão somente leitura: a sessão do orquestrador (pid ${this.ownerPid ?? "?"}) já cuida deste projeto`,
      );
  }
  async quotas(): Promise<ProviderQuota[]> {
    return readQuota();
  }
  async chooseModel(requested: string | undefined): Promise<{ model: string | undefined; reason: string }> {
    const avail = availableModels();
    if (requested !== undefined && requested.trim() !== "") {
      const model = resolveModel(requested, avail);
      checkRequestedQuota(model!, await this.quotas());
      return { model, reason: "pedido explícito" };
    }
    const picked = pickModel(DEFAULT_PRIORITY, await this.quotas(), avail);
    return { model: picked.model, reason: picked.reason };
  }
  private readonly queue: { fix?: FixQueue<DelegateInput> } = {};
  // keep: backend do worker lido do ambiente uma vez; herdr é o padrão da F1.
  // keep: um cliente Herdr por núcleo; checkIdle e o orquestrador usam o mesmo, e um teste pode trocá-lo.
  private readonly herdr: HerdrCli;
  private readonly workerBackendName: "herdr" | "headless";
  private readonly headlessBackend: WorkerBackend | undefined = undefined;
  private readonly orch: Orchestrator;
  private readonly hookToken = randomBytes(24).toString("hex");
  private readonly supervisor = new OrchestratorSupervisor({
    dryRun: this.dryRun,
    hookToken: this.hookToken,
    idleIntervalMs: IDLE_CHECK_MS,
    sweep: () => this.orch.sweep(),
    noticeFor: (taskId) => this.orch.noticeFor(taskId),
    pendingNotices: () => this.orch.pendingNotices(),
    onNotice: (event) => this.announce(event),
    onCatchUp: (pending) => {
      emitEvent(this.eventSink, EVENT_POLICY["pending-replay"], {
        customType: "orch-event",
        content: pending.map((e) => this.eventTextFor(e)).join("\n\n---\n\n"),
        display: false,
        details: { pending: pending.map((e) => e.task_id) },
      });
      for (const e of pending) this.orch.markEventDelivered(e);
    },
    setHook: (url, token) => this.orch.setHook(url, token),
    reconcile: () => this.orch.reconcile(),
    checkIdle: () => this.checkIdle(),
    reapOrphans: () => this.reapOrphans(),
  });
  private readonly notices = new NoticeBatcher<{ key: string; text: string; event: WatchEvent }>(
    Number(process.env.PI_ORCH_NOTICE_WINDOW_MS ?? 5000),
    (batch) => {
      if (!this.lifecycle.canDeliver()) return;
      this.eventSink.sendMessage(
        {
          customType: "orch-event",
          content: batch.map((b) => b.text).join("\n\n---\n\n"),
          display: false,
          details: batch.map((b) => b.event),
        },
        {
          triggerTurn: batch.some((b) => wakesLlm(statusKind(b.event.status))),
          deliverAs: deliveryModeFor(batch.map((b) => b.event)),
        },
      );
      // keep: confirma só após o envio; se sendMessage lançar, o batcher tenta de novo e o pendente persiste.
      for (const b of batch) this.orch.markEventDelivered(b.event);
    },
    undefined,
    3,
    (item) => {
      console.error(`pi-orch: aviso ${item.key} não entregue após 3 tentativas; fica pendente para o próximo início`);
    },
  );
  private readonly backstop = new TurnEndBackstop();
  // keep: chave estável do aviso para a trava de fim de turno; event_id quando existe, senão tarefa+tipo+status.
  private noticeKeyOf(e: WatchEvent): string {
    return e.event_id ?? `${e.task_id}:${e.kind ?? "status"}:${e.status}`;
  }
  // keep: no fim do turno, aviso que sobreviveu a um turno inteiro vira nudge com triggerTurn; a entrega confirmada tira o pendente.
  async onTurnEnd(): Promise<void> {
    if (!this.lifecycle.canDeliver()) return;
    const pending = await this.orch.pendingNotices();
    const toNudge = this.backstop.onTurnEnd(pending.map((event) => ({ key: this.noticeKeyOf(event), event })));
    if (toNudge.length === 0) return;
    emitEvent(this.eventSink, EVENT_POLICY["turn-end-nudge"], {
      customType: "orch-event",
      content: toNudge.map((b) => this.eventTextFor(b.event)).join("\n\n---\n\n"),
      display: false,
      details: toNudge.map((b) => b.event),
    });
    for (const b of toNudge) this.orch.markEventDelivered(b.event);
  }
  onUserInput(): void {
    this.backstop.onUserInput();
  }
  askTextFor(event: WatchEvent): string {
    return event.kind === "replan" ? replanMessageFor(event) : askMessageFor(event);
  }
  private eventTextFor(event: WatchEvent): string {
    if (event.kind === "ask") return askMessageFor(event);
    if (event.kind === "replan") return replanMessageFor(event);
    return modelMessageFor(event);
  }
  async announce(event: WatchEvent): Promise<void> {
    if (this.askNotice(event)) return;
    const prLine = (await this.verificationNotice(event)) + (await this.failureNotice(event));
    this.notices.push({ key: `${event.task_id}:${event.status}`, text: modelMessageFor(event) + prLine, event });
  }
  askNotice(event: WatchEvent): boolean {
    if (event.kind === "ask" || event.kind === "replan") {
      const id = event.ask_id ?? event.replan_id ?? event.question;
      this.notices.push({
        key: `${event.task_id}:${event.kind}:${id}`,
        text: this.askTextFor(event),
        event,
      });
      return true;
    }
    return false;
  }
  async verificationNotice(event: WatchEvent): Promise<string> {
    if (event.status !== "done") return "";
    const task = this.orch.get(event.task_id);
    const result = await judgeDone(task.mode ?? "", event.status, event.artifacts, this.verificationEnvironment(task));
    this.orch.setVerification(event.task_id, result);
    return this.verificationText(result);
  }
  private verificationText(result: Awaited<ReturnType<typeof judgeDone>>): string {
    if (result.verdict === "rejected")
      return `\nVerificação REPROVADA: ${result.reason}. Não diga que tarefa está concluída; diga o que falta.`;
    if (result.verdict === "unverified")
      return `\nVerificação não concluída: ${result.reason}. Não dê tarefa por concluída.`;
    if (result.verdict === "approved") return `\nVerificação aprovada: ${result.reason}`;
    return "";
  }
  private verificationEnvironment(task: TaskRecord): VerifyEnv {
    return {
      taskDir: task.task_dir,
      prCheck: (url) => this.checkVerificationPr(task, url),
      remoteBranchCheck: (branch, sha) => this.checkVerificationBranch(task, branch, sha),
      worktreeHead: () => this.worktreeHeadOf(task),
      pathExists: (path) => existsSync(path),
      artifactRoot: task.worktree_path ?? task.project_path,
    };
  }
  private worktreeHeadOf(task: TaskRecord): { branch: string; sha: string } | null {
    const root = task.worktree_path ?? task.project_path;
    const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const sha = git(root, ["rev-parse", "HEAD"]);
    return branch && branch !== "HEAD" && sha ? { branch, sha } : null;
  }
  private async checkVerificationPr(task: TaskRecord, url: string): Promise<{ ok: boolean; line: string }> {
    const pr = prFromUrl(url);
    if (!pr) return { ok: false, line: `${url} não é PR` };
    const state = await this.github.fetchPrStateAt(task.project_path, pr);
    return { ok: state.state === "MERGED" || verifyPr(state).length === 0, line: verificationLine(state) };
  }
  private checkVerificationBranch(
    task: TaskRecord,
    branch: string,
    sha: string,
  ): Promise<{ ok: boolean; line: string }> {
    const remote = originUrl(task.project_path);
    const refs = execFileSync("git", ["ls-remote", remote, `refs/heads/${branch}`], {
      cwd: task.project_path,
      encoding: "utf8",
      timeout: 15_000,
    }).trim();
    const actual = refs.split(/\s+/)[0] ?? "";
    return Promise.resolve({
      ok: actual === sha,
      line:
        actual === sha
          ? `Branch ${branch} publicada em ${sha}.`
          : `Branch ${branch} remota aponta para ${actual || "nenhum commit"}, esperado ${sha}.`,
    });
  }

  async failureNotice(event: WatchEvent): Promise<string> {
    if (notifyEnabled(process.env)) {
      const notification = notificationFor(event);
      if (notification) execFile("herdr", notifyArgs(notification), { timeout: 10_000 }, () => undefined);
    }
    return event.status === "failed" ? this.failureAdvice(event) : "";
  }
  private failureAdvice(event: WatchEvent): string | Promise<string> {
    const task = this.orch.get(event.task_id);
    const reason = event.result ?? event.error ?? "";
    const kind = classifyFailure(reason);
    const next = this.nextFailureModel(task, kind);
    if (next) return this.retryAdvice(event, task, kind, next);
    if (kind === "quota") return `\nCota esgotada em ${task.model}. Não há outro modelo na ordem de prioridade.`;
    return failureHintFor(reason, event.task_id);
  }
  private nextFailureModel(task: TaskRecord, kind: ReturnType<typeof classifyFailure>): string | null {
    if (kind !== "quota" && kind !== "auth") return null;
    return nextModelFor(task.model ?? "", kind, DEFAULT_PRIORITY);
  }
  private retryAdvice(
    event: WatchEvent,
    task: TaskRecord,
    kind: ReturnType<typeof classifyFailure>,
    next: string,
  ): Promise<string> | string {
    const why = kind === "quota" ? "cota esgotada" : "erro de credencial";
    const depth = chainDepth(task, (id) => {
      try {
        return this.orch.get(id);
      } catch {
        return undefined;
      }
    });
    const budget = effectiveRecoveryBudget(this.planStore.planForTask(task.task_id), MAX_AUTO_RELAUNCH);
    if (depth >= budget)
      return `\nFalha por ${why} em ${task.model}. Limite de ${budget} trocas automáticas atingido; para relançar: orch_relaunch(task_id="${event.task_id}", model="${next}").`;
    return this.relaunchAdvice(event, task, why, next);
  }

  private async relaunchAdvice(event: WatchEvent, task: TaskRecord, why: string, next: string): Promise<string> {
    try {
      const fresh = await this.orch.relaunch(event.task_id, next);
      return `\nFalha por ${why} em ${task.model}. Relancei sozinho com ${next}: nova tarefa ${fresh.task_id}. Nenhum relatório confirma a correção do problema anterior; acompanhe a nova tarefa.`;
    } catch (err) {
      return `\nFalha por ${why} em ${task.model}. Tentei relançar com ${next} e não consegui: ${err instanceof Error ? err.message : String(err)}. Decida o próximo passo.`;
    }
  }

  private reaper: OrphanReaper | undefined;
  // keep: o mesmo critério da inicialização (tarefa não ativa); o treehouse só devolve worktree limpa e já publicada.
  private async reapOrphans(): Promise<void> {
    this.reaper ??= new OrphanReaper({
      leases: async () => {
        const owned = this.orch.owned();
        const terminal = new Set(owned.filter((t) => !isActive(t.status)).map((t) => t.task_id));
        const projects = [...new Set(owned.map((t) => t.project_path))];
        const perProject = await Promise.all(
          projects.map(async (p) =>
            (await listLeases(treehouseOpsAsync, p))
              .filter((l) => terminal.has(l.holder))
              .map((l) => ({ ...l, project: basename(p) })),
          ),
        );
        return perProject.flat();
      },
      release: async (holder) => {
        await this.orch.releaseAsync(
          holder,
          async (t) => (await releaseLeaseAsync(treehouseOpsAsync, t.project_path, t.task_id)).message,
        );
      },
      note: (holder) => this.orch.get(holder).worktree_note ?? "motivo não registrado",
      announce: (notice) =>
        emitEvent(this.eventSink, EVENT_POLICY["orphan-worktrees"], {
          customType: "orch-event",
          content: orphanReleaseNoticeFor(notice),
          display: true,
        }),
    });
    try {
      await this.reaper.run();
    } catch {}
  }
  private readonly idleWatch = new IdleWatch();
  // keep: o marco do travamento é durável; reiniciar o orquestrador não recomeça a contagem.
  private readonly stallWatch = new StallWatch(join(defaultStateDir(), "stall-watch.json"));
  private readonly prWatch = new PrActionWatch(join(defaultStateDir(), "pr-actions.json"));
  private readonly fixMaxAttempts = envPositive(process.env.PI_ORCH_FIX_ATTEMPTS, 2);
  private readonly fixLoop = new FixLoopStore(join(defaultStateDir(), "fix-loop.json"), {
    maxAttempts: this.fixMaxAttempts,
  });
  private readonly prChecked = new Map<string, number>();
  private readonly planStore = new PlanStore(join(defaultStateDir(), "plans"));
  private readonly mergePolicies = new MergePolicyStore(join(defaultStateDir(), "merge-policy"));
  private readonly integrations = new IntegrationStore(join(defaultStateDir(), "integration"));
  private readonly reviewDispatcher = new ReviewDispatcher({ stateDir: this.stateDir });
  private readonly reviewNoticed = new Set<string>();
  private readonly planRunner = new PlanDagRunner({
    planStore: this.planStore,
    planFailures: new PlanFailureWatch(),
    maxActive: this.maxActive,
    orphanLaunchMs: envPositive(process.env.PI_ORCH_ORPHAN_LAUNCH_MS, 120_000),
    ownsProject: (projectPath) => this.orch.ownsProject(projectPath),
    ownsTask: (task) => this.orch.ownsTask(task),
    activeCount: () => this.orch.activeCount(),
    ownedTasks: () => this.orch.owned(),
    getTask: (taskId) => this.orch.get(taskId),
    delegate: (input) => this.orch.delegate(input),
    prUrlOf: (task) => prUrlOf(task),
    reconcilePrTarget: (url) => this.reconcilePrTarget(url),
    isPrCheckFresh: (task) => this.prCheckIsFresh(task),
    markPrChecked: (taskId) => {
      this.prChecked.set(taskId, Date.now());
    },
    isPrMerged: async (task, pr) => prVerdict(await this.github.fetchPrStateAt(task.project_path, pr)) === "merged",
    requestScopeReview: (task, planId, item, binding, docs, uiGate) =>
      this.requestScopeReview(task, planId, item, binding, docs, uiGate),
    visionNote: (projectPath) => this.visionNote(projectPath),
    trackerCloser: createDefaultTrackerCloser(),
    inspectWorktree: (task) => inspectLease(treehouseOps, task.project_path, task.task_id),
    closeWorker: (taskId) => this.orch.closeMerged(taskId),
    onEvent: (kind, content) =>
      emitEvent(this.eventSink, EVENT_POLICY[kind], {
        customType: "orch-event",
        content,
        display: true,
      }),
    onPlanFailure: (failure) => this.notifyPlanFailure(failure),
  });
  private readonly planFailureLog = join(defaultStateDir(), "plan-failures.log");
  notifyPlanFailure(failure: PlanFailure): void {
    writePlanFailure(this.planFailureLog, failure);
    emitEvent(this.eventSink, EVENT_POLICY["plan-failed"], {
      customType: "orch-event",
      content: `Falha em ${failure.where}${failure.plan_id ? ` do plano ${failure.plan_id}` : ""}: ${failure.error}. O ciclo seguiu; a próxima varredura tenta de novo. Registro: ${this.planFailureLog}.`,
      display: true,
    });
  }
  visionNote(projectPath: string): string {
    const vn = missingVisionNotice(projectPath, readVision(projectPath));
    return vn ? ` ${vn}` : "";
  }
  launchReady(planId: string): Promise<void> {
    return this.planRunner.launchReady(planId);
  }
  async advancePlans(): Promise<void> {
    await this.planRunner.advancePlans();
  }
  recordFix(taskId: string, action: FixAction): void {
    const ev = deliveryFromFix(action, taskId);
    if (ev) this.planStore.recordDelivery(ev);
  }
  async reconcilePlans(): Promise<void> {
    await this.planRunner.reconcilePlans();
  }
  async gateDoneWithoutPr(task: TaskRecord, planId: string, item: PlanItem): Promise<void> {
    await this.planRunner.gateDoneWithoutPr(task, planId, item);
  }
  async recordScopeVerdict(taskId: string, raw: string): Promise<string> {
    const v = parseScopeVerdict(raw);
    const touched = this.planStore.recordScope(taskId, v.verdict, v.reason, v.remediation);
    if (touched.length === 0) throw new Error(`nenhum item aguarda revisão de escopo para a tarefa ${taskId}`);
    await this.reconcilePlans();
    return `Parecer de escopo registrado para ${taskId}: ${v.verdict}. ${v.reason}`;
  }
  async mergeApproved(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    remote: string,
    head: string,
    assessment: ReviewAssessment | null,
  ): Promise<void> {
    await approvePrDelivery(
      {
        task: t,
        source,
        pr,
        head,
        assessment,
        policyStore: this.mergePolicies,
        integrations: this.integrations,
        planStore: this.planStore,
        github: this.github.mergeGithub(remote, t.project_path),
        reviewNoticed: this.reviewNoticed,
      },
      {
        requestScope: (planId, item, binding, docs, uiGate) =>
          this.requestScopeReview(t, planId, item, binding, docs, uiGate),
        onBlocked: (planId, item, reason) => {
          this.planStore.blocked(planId, item.id, reason);
          this.planStore.propagateBlocks(planId);
          emitEvent(this.eventSink, EVENT_POLICY["scope-blocked"], {
            customType: "orch-event",
            content: `Plano ${planId}, item ${item.id} (${item.title}): entrega ${source} (${t.task_id}) ${reason}. O merge e o plano não avançam. Decida: corrigir, ajustar spec ou seguir manualmente.`,
            display: true,
          });
        },
        onMergeEligible: (taskId, headSha) =>
          this.planStore.recordDelivery({ name: "merge_eligible", task_id: taskId, head_sha: headSha }),
        askWorkerToFixMerge: (route) => this.askWorkerToFixMerge(t, source, pr, head, route),
        emitReviewApproved: (route) => this.emitReviewApproved(t, source, pr, route),
      },
    );
  }
  async applyReview(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    remote: string,
    head: string,
    review: ReviewResult,
  ): Promise<void> {
    const budget = effectiveRecoveryBudget(this.planStore.planForTask(t.task_id), this.fixMaxAttempts);
    const out = this.fixLoop.apply(t.task_id, reviewEvent(review), budget);
    if (out.action.kind === "approved")
      return this.mergeApproved(t, source, pr, remote, head, reviewAssessment(review));
    this.recordFix(t.task_id, out.action);
    if (out.action.kind === "send_findings") await this.sendReviewFindings(t, source, pr, head, review, out.previous);
    if (out.action.kind === "blocked") this.reportBlockedReview(t, source, pr, out.action.reason);
  }
  async checkPr(t: TaskRecord, source: string, pr: { owner: string; name: string; number: number }): Promise<void> {
    const remote = originUrl(t.project_path);
    const s = await this.github.fetchPrState(remote, pr.number, pr.owner, pr.name, t.project_path);
    const verdict = prVerdict(s);
    if (verdict === "merged") return this.handleMergedPr(t, source, pr, s);
    await this.handleOpenPr(t, source, pr, remote, s, verdict);
  }
  private async closeAfterMerge(
    t: TaskRecord,
    closeWorker: boolean,
  ): Promise<{ closed: boolean; reason: string | null }> {
    if (!closeWorker) return { closed: false, reason: null };
    if (isActive(t.status))
      return { closed: false, reason: `tarefa ${t.task_id} ainda está ${t.status}; não fechei a tab automaticamente` };
    return this.orch.closeMerged(t.task_id);
  }
  private async finalizeMergedTask(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    closeWorker: boolean,
  ): Promise<{ closed: boolean; reason: string | null; plan: string[] }> {
    this.prWatch.forget(t.task_id);
    this.fixLoop.apply(t.task_id, { type: "revoke", reason: "PR mergeada" });
    const outcome = await this.closeAfterMerge(t, closeWorker);
    const plan = this.planStore.markMerged(t.task_id).map((m) => `plano ${m.plan}, item ${m.item}`);
    this.planStore.recordDelivery({ name: "merged", task_id: t.task_id, pr: source });
    await this.planRunner.closeTrackerForTask(t.task_id, source, `PR #${pr.number} (${source}) mergeada e verificada`);
    await this.advancePlans();
    return { closed: outcome.closed, reason: outcome.reason, plan };
  }
  private async handleMergedPr(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    s: Awaited<ReturnType<typeof fetchPrState>>,
  ): Promise<void> {
    const noticeKey = mergedNoticeKey(t.task_id, source, s.headRefOid);
    if (!mergeNotices.claim(noticeKey)) return;
    try {
      const finalized = await this.finalizeMergedTask(t, source, pr, true);
      const closed = finalized.closed ? "Fechei a aba do worker" : "A aba já não existia";
      const planLine = finalized.plan.length > 0 ? ` Atualizei ${finalized.plan.join("; ")}.` : "";
      const headline = taskHeadline(t, source, `PR #${pr.number} mergeada`);
      this.emitMergedNotice(headline, closed, planLine, finalized.plan.length > 0);
    } catch (err) {
      mergeNotices.release(noticeKey);
      throw err;
    }
    return;
  }
  private mergeByOrch(params: OrchMergeInput): Promise<Record<string, unknown>> {
    return mergePr(
      {
        tasks: () => this.orch.list(),
        fetchState: this.github.fetchPrState,
        runMerge: this.github.runMerge,
        originUrl,
        onMerged: async (task, source, pr, headSha, closeWorker) => {
          if (!task) return { closed: false, reason: null, plan: [] };
          const noticeKey = mergedNoticeKey(task.task_id, source, headSha);
          mergeNotices.claim(noticeKey);
          try {
            return await this.finalizeMergedTask(task, source, pr, closeWorker);
          } catch (err) {
            mergeNotices.release(noticeKey);
            throw err;
          }
        },
      },
      params,
    );
  }
  private async handleOpenPr(...args: OpenPrParams): Promise<void> {
    const [t, source, pr, remote, s, verdict] = args;
    const label = projectLabel(t.project_id);
    if (!(await this.trackOpenPr(t, source, pr, remote, s, verdict))) return;
    const action = this.preparePrAction(t, s, verdict);
    if (!action) return;
    await this.sendPreparedPrAction(t, source, pr, remote, s, action, label);
  }
  private async sendPreparedPrAction(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    remote: string,
    s: Awaited<ReturnType<typeof fetchPrState>>,
    action: { kind: PrAction; red: string[] },
    label: string,
  ): Promise<void> {
    if (action.kind !== "ci") {
      await this.sendPrFix(t, source, pr, s, action.kind, action.red, label, null);
      return;
    }
    const fix = await this.prepareCiFix(t, source, pr, remote, s, action.red);
    if (!fix || fix.action.kind !== "send_ci_fix") return;
    await this.sendPrFix(t, source, pr, s, action.kind, action.red, label, fix);
  }

  private dispatchMissingReview(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    remote: string,
    headSha: string,
    applyWhenDone: boolean,
  ): void {
    if (this.dryRun || !/^[0-9a-f]{40}$/.test(headSha)) return;
    void this.reviewDispatcher
      .ensureReviewed(
        {
          pr,
          url: source,
          cwd: t.worktree_path ?? t.project_path,
          projectPath: t.project_path,
          taskDir: t.task_dir,
          headSha,
        },
        async (fresh) => {
          if (applyWhenDone && !this.planStore.pausedFor(t.task_id)) {
            await this.applyReview(t, source, pr, remote, headSha, fresh);
          }
        },
      )
      .catch(() => undefined);
  }

  private async trackOpenPr(...args: OpenPrParams): Promise<boolean> {
    const [t, source, pr, remote, s, verdict] = args;
    this.planStore.recordDelivery({ name: "pr_open", task_id: t.task_id, pr: source, head_sha: s.headRefOid });
    if (this.planStore.pausedFor(t.task_id)) return false;
    const review = readReview(this.stateDir, pr, s.headRefOid);
    if (!review) this.dispatchMissingReview(t, source, pr, remote, s.headRefOid, verdict !== "pending");
    if (verdict === "pending") return false;
    const head = this.fixLoop.apply(t.task_id, { type: "head", head_sha: s.headRefOid });
    this.recordFix(t.task_id, head.action);
    if (review) await this.applyReview(t, source, pr, remote, s.headRefOid, review);
    return true;
  }
  private preparePrAction(
    t: TaskRecord,
    s: Awaited<ReturnType<typeof fetchPrState>>,
    verdict: ReturnType<typeof prVerdict>,
  ): { kind: PrAction; red: string[] } | null {
    const red = this.redChecks(s, verdict);
    const kind = this.actionKind(verdict, red);
    this.prWatch.shouldAct(t.task_id, s.headRefOid, verdict === "conflict", "conflict");
    this.prWatch.shouldAct(t.task_id, s.headRefOid, red.length > 0, "ci");
    if (kind === null || !this.prWatch.shouldAct(t.task_id, s.headRefOid, true, kind)) return null;
    return { kind, red };
  }
  private redChecks(s: Awaited<ReturnType<typeof fetchPrState>>, verdict: ReturnType<typeof prVerdict>): string[] {
    return verdict === "conflict" ? [] : failingChecks(s);
  }
  private actionKind(verdict: ReturnType<typeof prVerdict>, red: string[]): PrAction | null {
    if (verdict === "conflict") return "conflict";
    return red.length > 0 ? "ci" : null;
  }

  async checkIdle(): Promise<void> {
    if (this.dryRun) return;
    const herdr = this.herdr;
    // keep: quem está em execução vem do estado da tarefa, não do Herdr; sem Herdr o travamento ainda é verificado.
    const running = (): TaskRecord[] =>
      this.orch.owned().filter((t) => t.status === "running" || t.status === "starting");
    await runIdlePass({
      readLive: async () => ({ tabIds: await herdr.tabIds(), panes: await herdr.panes() }),
      onHerdrFailure: () => this.reportIdleFailure(),
      onLive: (live) => {
        this.forgetDeadTabs(live);
        this.reportIdleSurfaces(live);
      },
      steps: [
        () => {
          const list = running();
          this.stallWatch.prune(new Set(list.map((t) => t.task_id)));
          return this.reportStalledWorkers(list);
        },
        () => this.checkWatchedPrs(),
        () => this.reconcilePlans(),
      ],
    });
  }
  async startTask(input: DelegateInput): Promise<string> {
    const task = await this.orch.delegate(input);
    return task.task_id;
  }
  private orchUsage: ReturnType<typeof orchestratorUsage> | null = null;

  // keep: o backend escolhido por PI_ORCH_WORKER_BACKEND; exposto para diagnóstico e para o doctor.
  workerBackend(): "herdr" | "headless" {
    return this.workerBackendName;
  }

  constructor(
    sink: EventSink,
    private readonly github: PrGateway,
    workers: { backend?: "herdr" | "headless"; headless?: WorkerBackend; herdr?: HerdrCli } = {},
  ) {
    this.herdr = workers.herdr ?? new HerdrCli();
    this.eventSink = this.lifecycle.guardSink(sink);
    this.workerBackendName = workers.backend ?? "herdr";
    this.orch = new Orchestrator({
      launcher: workers.headless,
      leaseWorktree: (projectPath, taskId) => leaseTreehouse(projectPath, taskId),
      scopeHasLiveOwner: (key) => hasLiveOwner(scopeOwnerDir(this.stateDir, key)),
      releaseWorktree: (t) => releaseLease(treehouseOps, t.project_path, t.task_id).message,
      inspectWorktree: (t) => inspectLease(treehouseOps, t.project_path, t.task_id),
      herdr: this.herdr,
      presentationSpaces: process.env.PI_ORCH_PRESENTATION_SPACES === "1",
      store: this.store,
      tasksDir: join(this.stateDir, "tasks"),
      workerExtPath: process.env.PI_ORCH_WORKER_EXT ?? resolve(here, "../worker/worker-ext.ts"),
      prReviewHookPath: process.env.PI_ORCH_PR_REVIEW_EXT ?? resolve(here, "../pr-review/hook.ts"),
      now: () => Date.now(),
      newHex: () => randomBytes(4).toString("hex"),
      availableModels,
      dryRun: this.dryRun,
      chooseModel: (...args) => this.chooseModel(...args),
      enrichSource: async (input: DelegateInput) => {
        const pr = input.source ? prFromUrl(input.source) : null;
        if (!pr) return input;
        try {
          const state = await this.github.fetchPrStateAt(input.project_path, pr);
          const conflict = state.mergeStateStatus === "DIRTY" || state.mergeable === "CONFLICTING";
          const note = `${prStateLine(state)} Consultado agora, no lançamento.`;
          return {
            ...input,
            constraints: [
              ...(input.constraints ?? []),
              note,
              ...(conflict
                ? [
                    `A PR está com conflito com a base agora: resolva o conflito no branch da PR antes de corrigir os checks.`,
                  ]
                : []),
            ],
          };
        } catch (e) {
          return {
            ...input,
            constraints: [
              ...(input.constraints ?? []),
              `Não consegui consultar o estado da PR agora (${String(e).slice(0, 160)}). Consulte o estado de merge antes de editar.`,
            ],
          };
        }
      },
      onTerminal: (taskId: string) => {
        void this.queue.fix?.settle(taskId).then(() => this.queue.fix?.pump());
      },
    });
  }

  // keep: uso do orquestrador recalculado no início da sessão e no fim de cada turno.
  refreshUsage(entries: Parameters<typeof orchestratorUsage>[0]): void {
    this.orchUsage = orchestratorUsage(entries);
  }

  // keep: só a sessão dona do projeto assume o orquestrador; as demais ficam em modo somente leitura.
  async startSession(cwd: string): Promise<void> {
    if (this.dryRun) return;
    const key = scopeKey(cwd);
    this.ownerDir = scopeOwnerDir(this.stateDir, key);
    const runtime = parseRuntimeMode(process.env);
    const own = acquireOwnership(this.ownerDir, runtime);
    this.owner = own.owner;
    this.ownerPid = own.holder?.pid;
    if (!this.owner) {
      const holderRuntime = own.holder?.runtime ? `, runtime ${own.holder.runtime}` : "";
      emitEvent(this.eventSink, EVENT_POLICY["readonly-session"], {
        customType: "orch-event",
        content: `Outra sessão do orquestrador (pid ${this.ownerPid}${holderRuntime}) já cuida deste projeto (${cwd}). Esta sessão está em modo somente leitura: consulta sim; não lança, não responde, não cancela e não avisa.`,
        display: true,
      });
      return;
    }
    try {
      this.store.archiveOldTasks(Date.now());
    } catch (error) {
      console.error(
        `pi-orch: falha ao arquivar tarefas antigas: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.orch.setScope(key, (projectPath) => ownsByRepo(projectPath, key, cwd));
    this.orch.adoptUnowned(legacyAdopter({ key, cwd, stateDir: this.stateDir }));
    await this.supervisor.start();
    const pane = process.env.HERDR_PANE_ID;
    if (pane) {
      // keep: só o pane próprio da sessão; nunca renomeia pane de worker ou de terceiros.
      execFile("herdr", ["agent", "rename", pane, orchestratorAgentName(cwd)], { timeout: 15_000 }, () => undefined);
      execFile("herdr", ["pane", "rename", pane, ORCHESTRATOR_PANE_LABEL], { timeout: 15_000 }, () => undefined);
    }
    await this.supervisor.catchUp();
  }

  // keep: fim de sessão: entrega o que sobrou, solta o dono e para a supervisão.
  shutdown(): void {
    this.lifecycle.dispose();
    for (const left of this.notices.drain()) this.orch.reopenNotice(left.event.task_id);
    if (this.owner && !this.dryRun && this.ownerDir) releaseOwnership(this.ownerDir);
    this.supervisor.stop();
    this.idleWatch.reset();
  }

  // keep: contexto das ferramentas do orquestrador; o adaptador do Pi só registra essas funções.
  toolContext(): OrchestratorToolContext {
    return {
      orch: this.orch,
      herdr: this.herdr,
      planStore: this.planStore,
      eventSink: this.eventSink,
      dryRun: this.dryRun,
      maxActive: this.maxActive,
      queue: this.queue,
      assertWritable: (...args) => this.assertWritable(...args),
      chooseModel: (...args) => this.chooseModel(...args),
      startTask: (...args) => this.startTask(...args),
      launchReady: (...args) => this.launchReady(...args),
      scopeVerdict: (...args) => this.recordScopeVerdict(...args),
      mergePr: (params) => this.mergeByOrch(params),
      usage: () => this.orchUsage,
    };
  }
  private async prepareCiFix(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    remote: string,
    s: Awaited<ReturnType<typeof fetchPrState>>,
    red: string[],
  ): Promise<{ action: FixAction; previous: FixRecord | null } | null> {
    const failed = s.checks.filter((c) => red.includes(c.name));
    const logs = await Promise.all(failed.map((c) => readFailedCheckLog(c.run_id, t.project_path, remote)));
    const classifications = logs.map(classifyCiFailure);
    const external = classifications.find((c) => c.kind !== "code");
    if (external) {
      this.prWatch.markActed(t.task_id, s.headRefOid, "ci");
      const reason = classifications.map((c) => c.reason).join("; ");
      this.fixLoop.apply(t.task_id, { type: "ci_infra", head_sha: s.headRefOid, checks: red, reason });
      emitEvent(this.eventSink, EVENT_POLICY["fix-blocked"], {
        customType: "orch-event",
        content: `${taskHeadline(t, source, `PR #${pr.number} com falha de CI infra/flaky`)} Checks: ${red.join(", ")}. ${reason}. Não acionei o worker nem consumi tentativa; aguardando novo resultado do CI.`,
        display: true,
      });
      return null;
    }
    const budget = effectiveRecoveryBudget(this.planStore.planForTask(t.task_id), this.fixMaxAttempts);
    const fix = this.fixLoop.apply(t.task_id, { type: "ci_red", head_sha: s.headRefOid, checks: red }, budget);
    this.recordFix(t.task_id, fix.action);
    if (fix.action.kind === "blocked")
      emitEvent(this.eventSink, EVENT_POLICY["fix-blocked"], {
        customType: "orch-event",
        content: `${taskHeadline(t, source, `PR #${pr.number} com CI vermelho`)} ${fix.action.reason}. Decida: corrigir manualmente ou orch_send.`,
        display: true,
      });
    return fix;
  }
  private async sendPrFix(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    s: Awaited<ReturnType<typeof fetchPrState>>,
    kind: PrAction,
    red: string[],
    label: string,
    fix: { action: FixAction; previous: FixRecord | null } | null,
  ): Promise<void> {
    const text = this.prFixText(kind, source, red);
    const what = this.prFixDescription(kind, red);
    try {
      await this.orch.send(t.task_id, text, undefined, undefined, { skipIssueScope: true });
      this.prWatch.markActed(t.task_id, s.headRefOid, kind);
      emitEvent(this.eventSink, EVENT_POLICY["ci-action-sent"], {
        customType: "orch-event",
        content: `${taskHeadline(t, source, `PR #${pr.number} ${what}`)} Acionei o próprio worker para corrigir; acompanho a PR.`,
        display: true,
      });
    } catch (err) {
      if (fix) this.fixLoop.restore(t.task_id, fix.previous);
      emitEvent(this.eventSink, EVENT_POLICY["send-failed"], {
        customType: "orch-event",
        content: `PR #${pr.number} de ${t.task_id} (${label}) ${what}, e não consegui acionar o worker: ${err instanceof Error ? err.message : String(err)}. Decida: orch_send manual ou orch_relaunch.`,
        display: true,
      });
    }
  }

  private emitMergedNotice(headline: string, closed: string, planLine: string, hasPlan: boolean): void {
    const content = hasPlan
      ? `${headline} ${closed}.${planLine}`
      : `${headline} ${closed}. Confira se há próximo passo e diga ao usuário.`;
    const event: "pr-merged-with-plan" | "pr-merged-no-plan" = hasPlan ? "pr-merged-with-plan" : "pr-merged-no-plan";
    emitEvent(this.eventSink, EVENT_POLICY[event], { customType: "orch-event", content, display: true });
  }
  private prFixText(kind: PrAction, source: string, red: string[]): string {
    return kind === "conflict" ? conflictInstruction(source) : ciInstruction(source, red);
  }
  private prFixDescription(kind: PrAction, red: string[]): string {
    return kind === "conflict" ? "está com conflito de merge" : `tem checks falhando: ${red.join(", ")}`;
  }

  private forgetDeadTabs(live: { tabIds: Set<string>; panes: Awaited<ReturnType<HerdrCli["panes"]>> }): void {
    for (const id of deadTabTaskIds(this.orch.owned(), live)) this.orch.forgetDeadTab(id);
  }
  private reportIdleSurfaces(live: { tabIds: Set<string>; panes: Awaited<ReturnType<HerdrCli["panes"]>> }): void {
    const now = Date.now();
    const idle = idleSurfaces(this.orch.owned(), live, {
      now,
      prIdleAfterMs: prIdleMsFrom(process.env.PI_ORCH_PR_IDLE_MIN),
    });
    if (this.idleWatch.observe(idle, now, IDLE_REMIND_MS))
      emitEvent(this.eventSink, EVENT_POLICY["idle-candidates"], {
        customType: "orch-event",
        content: idleNoticeFor(idle),
        display: true,
      });
  }
  private async reportStalledWorkers(running: TaskRecord[]): Promise<void> {
    const stalled: { task_id: string; project_id: string; stalled_min: number }[] = [];
    for (const task of running) {
      const text = await this.orch.logs(task.task_id, 30).catch(() => null);
      const now = Date.now();
      if (text !== null && this.stallWatch.observe(task.task_id, text, now, STALL_MIN * 60_000)) {
        // keep: antes de declarar travamento, processo filho vivo ou worktree gravada na janela contam como atividade.
        const verdict = workerLooksActive(
          activityOf(task.worker_pid, task.worktree_path, now, task.task_dir),
          STALL_MIN * 60_000,
        );
        if (verdict.active) continue;
        stalled.push({
          task_id: task.task_id,
          project_id: task.project_id,
          stalled_min: this.stallWatch.stalledMinutes(task.task_id, now) ?? STALL_MIN,
        });
      }
    }
    if (stalled.length > 0)
      emitEvent(this.eventSink, EVENT_POLICY["worker-stalled"], {
        customType: "orch-event",
        content: stallNoticeFor(stalled, STALL_MIN, projectLabel),
        display: true,
      });
  }
  private async checkWatchedPrs(): Promise<void> {
    for (const task of this.orch.owned()) {
      const target = this.prCheckTarget(task);
      if (!target) continue;
      this.prChecked.set(task.task_id, Date.now());
      await this.checkPr(task, target.url, target.pr).catch(() => undefined);
    }
  }
  private reportIdleFailure(): void {
    if (this.idleWatch.fail())
      emitEvent(this.eventSink, EVENT_POLICY["herdr-check-failed"], {
        customType: "orch-event",
        content: "Não foi possível conferir superfícies ociosas no Herdr; nova tentativa no próximo ciclo.",
        display: true,
      });
  }

  private prCheckTarget(task: TaskRecord): { url: string; pr: NonNullable<ReturnType<typeof prFromUrl>> } | null {
    if (!isPrWatched(task)) return null;
    const url = prUrlOf(task);
    if (!url) return null;
    const pr = prFromUrl(url);
    if (!pr || this.prCheckIsFresh(task)) return null;
    return { url, pr };
  }
  private prCheckIsFresh(task: TaskRecord): boolean {
    return Date.now() - (this.prChecked.get(task.task_id) ?? 0) < PR_CHECK_MS;
  }

  private requestScopeReview(
    task: TaskRecord,
    planId: string,
    item: PlanItem,
    binding?: ScopeBinding,
    docs?: DeliveryDocs,
    uiGate?: UiDeliveryResult,
  ): void {
    this.planStore.requestScope(planId, item.id, binding);
    emitEvent(this.eventSink, EVENT_POLICY["scope-review"], {
      customType: "orch-event",
      content: scopeReviewText({
        taskId: task.task_id,
        planId,
        itemId: item.id,
        itemTitle: item.title,
        projectLabel: projectLabel(task.project_id),
        projectPath: task.project_path,
        request: this.scopeRequest(item),
        objective: this.scopeObjective(item),
        source: this.scopeSource(task, item),
        branch: this.scopeBranch(task, item),
        artifacts: task.artifacts,
        vision: docs?.vision ?? readVision(task.project_path),
        headSha: binding?.head_sha ?? null,
        docs: docs ?? null,
        uiGate: uiGate ?? null,
      }),
      display: true,
    });
  }
  private scopeRequest(item: PlanItem): string {
    return item.delegate?.request ?? item.title;
  }
  private scopeObjective(item: PlanItem): string {
    return item.delegate?.objective ?? "(não informado)";
  }
  private scopeSource(task: TaskRecord, item: PlanItem): string | null {
    return item.delegate?.source ?? task.source ?? null;
  }
  private scopeBranch(task: TaskRecord, item: PlanItem): string | null {
    return task.branch ?? item.delegate?.branch ?? null;
  }
  private reconcilePrTarget(url: string | null): NonNullable<ReturnType<typeof prFromUrl>> | null {
    if (!url) return null;
    return prFromUrl(url);
  }

  private async sendReviewFindings(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    head: string,
    review: ReviewResult,
    previous: FixRecord | null,
  ): Promise<void> {
    try {
      await this.orch.send(t.task_id, findingsText(source, head, review), undefined, undefined, {
        skipIssueScope: true,
      });
    } catch (err) {
      this.fixLoop.restore(t.task_id, previous);
      emitEvent(this.eventSink, EVENT_POLICY["send-failed"], {
        customType: "orch-event",
        content: `${taskHeadline(t, source, `PR #${pr.number} reprovada pelo review`)} Não consegui enviar os achados ao worker nem relançá-lo na mesma branch: ${err instanceof Error ? err.message : String(err)}. Decida: orch_send manual ou orch_relaunch.`,
        display: true,
      });
    }
  }
  private reportBlockedReview(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    reason: string,
  ): void {
    emitEvent(this.eventSink, EVENT_POLICY["fix-blocked"], {
      customType: "orch-event",
      content: `${taskHeadline(t, source, `PR #${pr.number} reprovada pelo review`)} ${reason}. Decida: corrigir manualmente ou orch_send.`,
      display: true,
    });
  }

  private async askWorkerToFixMerge(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    head: string,
    route: Exclude<IntegrationRoute, { kind: "merge_requested" }>,
  ): Promise<boolean> {
    if (route.kind !== "ask_worker") return false;
    try {
      await this.orch.send(t.task_id, integrationFixText(source, head, route.reasons), undefined, undefined, {
        skipIssueScope: true,
      });
    } catch (err) {
      emitEvent(this.eventSink, EVENT_POLICY["send-failed"], {
        customType: "orch-event",
        content: `${taskHeadline(t, source, `PR #${pr.number} aprovada, merge pendente`)} Não consegui enviar ao worker o que falta: ${err instanceof Error ? err.message : String(err)}. Decida: orch_send manual.`,
        display: true,
      });
    }
    return true;
  }
  private emitReviewApproved(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    route: Extract<IntegrationRoute, { kind: "ask_user" }>,
  ): void {
    const why = route.reasons.join("; ");
    emitEvent(this.eventSink, EVENT_POLICY["review-approved"], {
      customType: "orch-event",
      content: route.manual
        ? `${taskHeadline(t, source, `PR #${pr.number} aprovada pelo review`)} Precisa da sua aprovação para o merge: ${why}. Decida: aprovar o merge ou não. O plano avança quando a PR for mergeada.`
        : `${taskHeadline(t, source, `PR #${pr.number} aprovada pelo review`)} Merge automático não pedido: ${why}. O plano avança quando a PR for mergeada.`,
      display: true,
    });
  }
}
