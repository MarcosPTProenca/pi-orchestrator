import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { startHook as startHook0, type HookHandle } from "../shared/hook.ts";
import { DEFAULT_PRIORITY, pickModel, checkRequestedQuota, readQuota, type ProviderQuota } from "../shared/quota.ts";
import { HerdrCli } from "../shared/herdr.ts";
import { availableModels, resolveModel } from "../shared/models.ts";
import { cacheWarmingOverride } from "./cache-warming.ts";
import { Orchestrator, type DelegateInput, type WatchEvent } from "./orchestrator.ts";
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
import { deliveryFromFix, integrationRoute, repoPolicyFor, ticketFacts } from "./delivery.ts";
import { findingsText, integrationFixText, reviewAssessment, reviewEvent } from "./review-verdict.ts";
import { readReview } from "../shared/review-verdict.ts";
import type { ReviewResult } from "../shared/review.ts";
import { ghMergeGithub } from "../shared/merge-gate-github.ts";
import { IntegrationStore, requestIntegration } from "../shared/merge-gate.ts";
import { MergePolicyStore, type ReviewAssessment } from "../shared/merge-policy.ts";
import {
  PlanStore,
  findOwnedLaunch,
  itemOwnedBy,
  launchable,
  orphanLaunches,
  planOwnedBy,
  trackedItems,
  type PlanItem,
} from "./plans.ts";
import { missingVisionNotice, parseScopeVerdict, scopeReviewText, scopeStep } from "./scope.ts";
import { readVision } from "../shared/intake.ts";
import { orchestratorToolGate } from "./bash-gate.ts";
import { OrphanReaper } from "./orphan-reaper.ts";
import { oracleCallGate } from "./oracle-guard.ts";
import { EVENT_POLICY, UI_ENTRY, emitEvent, statusKind, wakesLlm, type EventSink } from "../policy/event-policy.ts";
import { orchestratorUsage } from "../shared/usage.ts";
import { NoticeBatcher } from "./notices.ts";
import { notificationFor, notifyArgs, notifyEnabled } from "../policy/notify.ts";
import { chainDepth, classifyFailure, failureHintFor, MAX_AUTO_RELAUNCH, nextModelFor } from "../policy/failure.ts";
import { launchRoom, maxActiveFrom } from "../policy/cap.ts";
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
import { deadTabTaskIds, IdleWatch, idleSurfaces } from "./idle.ts";
import { guardPlanStep, PlanFailureWatch, writePlanFailure, type PlanFailure } from "./plan-failures.ts";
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
import { registerOrchestratorTools } from "./tools.ts";
import { createLifecycle } from "./lifecycle.ts";
import { ORCHESTRATOR_ROLE } from "./prompts.ts";
import {
  askMessageFor,
  idleNoticeFor,
  modelMessageFor,
  orphanReleaseNoticeFor,
  projectLabel,
  taskHeadline,
} from "./messages.ts";

export { ORCHESTRATOR_ROLE } from "./prompts.ts";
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
const IDLE_CHECK_MS = envPositive(process.env.PI_ORCH_IDLE_MS, 60_000);
const STALL_MIN = envPositive(process.env.PI_ORCH_STALL_MIN, 15);
const PR_CHECK_MS = envPositive(process.env.PI_ORCH_PR_CHECK_MIN, 5) * 60_000;

const here = dirname(fileURLToPath(import.meta.url));

// keep: no escopo do módulo, não da instância: o mesmo arquivo pode ser carregado 2x no processo (-e + .pi/extensions), e cada instância tem estado próprio.
const mergeNotices = new NoticeClaims();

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

export default function orchestratorExtension(pi: ExtensionAPI): void {
  new ExtensionRuntime(pi).wire();
}

type OpenPrParams = [
  t: TaskRecord,
  source: string,
  pr: { owner: string; name: string; number: number },
  remote: string,
  s: Awaited<ReturnType<typeof fetchPrState>>,
  verdict: ReturnType<typeof prVerdict>,
];

class ExtensionRuntime {
  private readonly pi: ExtensionAPI;
  private readonly lifecycle = createLifecycle();
  private readonly eventSink: EventSink = this.lifecycle.guardSink({
    sendMessage: (msg, opts) => this.pi.sendMessage(msg, opts),
    appendEntry: (type, data) => this.pi.appendEntry(type, data),
  });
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
  private readonly orch = new Orchestrator({
    leaseWorktree: (projectPath, taskId) => leaseTreehouse(projectPath, taskId),
    scopeHasLiveOwner: (key) => hasLiveOwner(scopeOwnerDir(this.stateDir, key)),
    releaseWorktree: (t) => releaseLease(treehouseOps, t.project_path, t.task_id).message,
    inspectWorktree: (t) => inspectLease(treehouseOps, t.project_path, t.task_id),
    herdr: new HerdrCli(),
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
        const state = await fetchPrStateAt(input.project_path, pr);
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
  private readonly hookToken = randomBytes(24).toString("hex");
  private hookHandle: HookHandle | undefined;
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
        { triggerTurn: batch.some((b) => wakesLlm(statusKind(b.event.status))), deliverAs: "followUp" },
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
  askTextFor(event: WatchEvent): string {
    return askMessageFor(event);
  }
  async announce(event: WatchEvent): Promise<void> {
    if (this.askNotice(event)) return;
    const prLine = (await this.verificationNotice(event)) + (await this.failureNotice(event));
    this.notices.push({ key: `${event.task_id}:${event.status}`, text: modelMessageFor(event) + prLine, event });
  }
  askNotice(event: WatchEvent): boolean {
    if (event.kind === "ask") {
      this.notices.push({
        key: `${event.task_id}:ask:${event.ask_id ?? event.question}`,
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
      pathExists: (path) => existsSync(path),
      artifactRoot: task.worktree_path ?? task.project_path,
    };
  }
  private async checkVerificationPr(task: TaskRecord, url: string): Promise<{ ok: boolean; line: string }> {
    const pr = prFromUrl(url);
    if (!pr) return { ok: false, line: `${url} não é PR` };
    const state = await fetchPrStateAt(task.project_path, pr);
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
    if (depth >= MAX_AUTO_RELAUNCH)
      return `\nFalha por ${why} em ${task.model}. Limite de ${MAX_AUTO_RELAUNCH} trocas automáticas atingido; para relançar: orch_relaunch(task_id="${event.task_id}", model="${next}").`;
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
  private reapTimer: ReturnType<typeof setInterval> | undefined;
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
  private startReaper(): void {
    if (this.dryRun || this.reapTimer) return;
    this.reapTimer = setInterval(() => void this.reapOrphans(), Number(process.env.PI_ORCH_REAP_MS ?? 120_000));
    this.reapTimer.unref();
  }
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private sweeping = false;
  startSweep(): void {
    if (this.dryRun || this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.runSweep(), Number(process.env.PI_ORCH_SWEEP_MS ?? 20_000));
    this.sweepTimer.unref();
  }
  private async runSweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const event of await this.orch.sweep()) await this.announce(event);
    } catch {
      return;
    } finally {
      this.sweeping = false;
    }
  }
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private readonly idleWatch = new IdleWatch();
  private idleChecking = false;
  private readonly stallWatch = new StallWatch();
  private readonly prWatch = new PrActionWatch();
  private readonly fixLoop = new FixLoopStore(join(defaultStateDir(), "fix-loop.json"), {
    maxAttempts: envPositive(process.env.PI_ORCH_FIX_ATTEMPTS, 2),
  });
  private readonly prChecked = new Map<string, number>();
  private readonly planStore = new PlanStore(join(defaultStateDir(), "plans"));
  private readonly mergePolicies = new MergePolicyStore(join(defaultStateDir(), "merge-policy"));
  private readonly integrations = new IntegrationStore(join(defaultStateDir(), "integration"));
  private readonly reviewNoticed = new Set<string>();
  private readonly launching = new Set<string>();
  private readonly ORPHAN_LAUNCH_MS = envPositive(process.env.PI_ORCH_ORPHAN_LAUNCH_MS, 120_000);
  private readonly planFailures = new PlanFailureWatch();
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
  async launchReadyItems(planId: string): Promise<void> {
    const plan = this.planStore.show(planId);
    for (const item of launchable(plan).filter((i) => itemOwnedBy(i, (p) => this.orch.ownsProject(p)))) {
      // keep: o teto PI_ORCH_MAX_ACTIVE também vale para o avanço automático; sem vaga o item fica pendente e a próxima varredura tenta de novo.
      if (launchRoom(this.maxActive, this.orch.activeCount()) === 0) break;
      const spec = item.delegate;
      if (!spec) continue;
      let reserved: PlanItem;
      try {
        reserved = this.planStore.reserve(planId, item.id);
      } catch {
        continue;
      }
      const key = `${planId}/${item.id}`;
      this.launching.add(key);
      try {
        const task = await this.orch.delegate({
          ...spec,
          role: spec.role ?? `plano-${planId}`,
          mode: spec.mode as DelegateInput["mode"],
          auto_merge: plan.auto_merge,
          launch_key: reserved.launch_key ?? undefined,
        });
        this.planStore.launched(planId, item.id, task.task_id);
        emitEvent(this.eventSink, EVENT_POLICY["plan-launched"], {
          customType: "orch-event",
          content: `Plano ${planId}, item ${item.id} (${item.title}): lancei a tarefa ${task.task_id} (${projectLabel(task.project_id)}).${this.visionNote(spec.project_path)}`,
          display: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.planStore.blocked(planId, item.id, msg);
        emitEvent(this.eventSink, EVENT_POLICY["launch-failed"], {
          customType: "orch-event",
          content: `Plano ${planId}, item ${item.id} (${item.title}) não foi lançado: ${msg}. Decida: corrigir a especificação ou seguir manualmente.`,
          display: true,
        });
      } finally {
        this.launching.delete(key);
      }
    }
  }
  launchReady(planId: string): Promise<void> {
    return guardPlanStep(
      this.planFailures,
      `launchReady:${planId}`,
      "launchReady",
      planId,
      () => this.launchReadyItems(planId),
      (...args) => this.notifyPlanFailure(...args),
    );
  }
  recoverOrphanLaunches(): void {
    for (const planId of this.planStore.list()) this.recoverOrphanLaunchesForPlan(planId);
  }
  private recoverOrphanLaunchesForPlan(planId: string): void {
    const plan = this.planStore.show(planId);
    if (!planOwnedBy(plan, (p) => this.orch.ownsProject(p))) return;
    const inFlight = new Set(
      [...this.launching].filter((k) => k.startsWith(`${planId}/`)).map((k) => k.slice(planId.length + 1)),
    );
    for (const item of orphanLaunches(plan, Date.now(), this.ORPHAN_LAUNCH_MS, inFlight)) {
      // keep: tarefa já atribuída a outro item do plano (mesmo papel e projeto) não pode ser adotada de novo.
      const taken = new Set(this.planStore.show(planId).items.flatMap((i) => (i.task_id ? [i.task_id] : [])));
      const taskId = findOwnedLaunch(item, planId, this.orch.owned(), taken);
      if (taskId) {
        this.planStore.launched(planId, item.id, taskId);
        emitEvent(this.eventSink, EVENT_POLICY["plan-launched"], {
          customType: "orch-event",
          content: `Plano ${planId}, item ${item.id} (${item.title}): reserva interrompida recuperada; tarefa ${taskId} já existia.`,
          display: true,
        });
        continue;
      }
      const msg = "lançamento interrompido antes de criar a tarefa";
      this.planStore.blocked(planId, item.id, msg);
      emitEvent(this.eventSink, EVENT_POLICY["launch-failed"], {
        customType: "orch-event",
        content: `Plano ${planId}, item ${item.id} (${item.title}) não foi lançado: ${msg}. Não relancei para evitar duplicata. Decida: relançar ou seguir manualmente.`,
        display: true,
      });
    }
  }
  async advancePlans(): Promise<void> {
    for (const planId of this.planStore.list()) {
      await guardPlanStep(
        this.planFailures,
        `advancePlans:${planId}`,
        "advancePlans",
        planId,
        async () => {
          if (!planOwnedBy(this.planStore.show(planId), (p) => this.orch.ownsProject(p))) return;
          await this.launchReady(planId);
          // keep: aviso só na transição para concluído; o plano já concluído é varrido de novo a cada ciclo e não pode reemitir.
          if (!this.planStore.completedNow(planId)) return;
          const plan = this.planStore.show(planId);
          emitEvent(this.eventSink, EVENT_POLICY["plan-completed"], {
            customType: "orch-event",
            content: `Plano ${planId} (${plan.title}) concluído: ${plan.items.map((i) => `${i.id} ${i.title}${i.pr ? ` (${i.pr})` : ""}`).join("; ")}.`,
            display: true,
          });
        },
        (...args) => this.notifyPlanFailure(...args),
      );
    }
  }
  recordFix(taskId: string, action: FixAction): void {
    const ev = deliveryFromFix(action, taskId);
    if (ev) this.planStore.recordDelivery(ev);
  }
  async reconcileItem(planId: string, item: PlanItem, taskId: string): Promise<void> {
    const task = this.orch.get(taskId);
    if (!this.orch.ownsTask(task)) return;
    const url = prUrlOf(task);
    if (await this.advanceDoneItem(task, planId, item, url)) return;
    const target = this.reconcilePrTarget(url);
    if (!target || this.prCheckIsFresh(task)) return;
    this.prChecked.set(task.task_id, Date.now());
    await this.reconcileMergedItem(task, planId, item, target);
  }
  async reconcilePlans(): Promise<void> {
    await guardPlanStep(
      this.planFailures,
      "recoverOrphanLaunches",
      "recoverOrphanLaunches",
      null,
      () => this.recoverOrphanLaunches(),
      (...args) => this.notifyPlanFailure(...args),
    );
    for (const planId of this.planStore.list()) {
      await guardPlanStep(
        this.planFailures,
        `reconcilePlans:${planId}`,
        "reconcilePlans",
        planId,
        async () => {
          for (const item of trackedItems(this.planStore.show(planId))) {
            const taskId = item.task_id;
            if (!taskId) continue;
            await guardPlanStep(
              this.planFailures,
              `reconcilePlans:${planId}/${item.id}`,
              "reconcilePlans",
              planId,
              () => this.reconcileItem(planId, item, taskId),
              (...args) => this.notifyPlanFailure(...args),
            );
          }
        },
        (...args) => this.notifyPlanFailure(...args),
      );
    }
    // keep: item pendente por falta de vaga é lançado quando uma tarefa termina, sem turno de LLM.
    await this.advancePlans();
  }
  async gateDoneWithoutPr(task: TaskRecord, planId: string, item: PlanItem): Promise<void> {
    const step = scopeStep(item.scope, task.verification);
    if (step.action === "wait") return;
    if (step.action === "request") return this.requestScopeReview(task, planId, item);
    if (step.action === "block") return this.blockScopeReview(task, planId, item, step.reason);
    await this.completeDoneWithoutPr(task, planId, item);
  }
  async recordScopeVerdict(taskId: string, raw: string): Promise<string> {
    const v = parseScopeVerdict(raw);
    const touched = this.planStore.recordScope(taskId, v.verdict, v.reason);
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
    const ticket = ticketFacts(t);
    const result = await requestIntegration(
      {
        repo: `${pr.owner}/${pr.name}`,
        number: pr.number,
        expected_head_sha: head,
        policy: repoPolicyFor(this.mergePolicies, `${pr.owner}/${pr.name}`, t.task_id, ticket.auto_merge),
        ticket,
        review: { head_sha: head, approved: true, assessment },
      },
      { github: ghMergeGithub(remote, t.project_path), store: this.integrations },
    );
    const route = integrationRoute(result);
    if (route.kind === "merge_requested") {
      this.planStore.recordDelivery({ name: "merge_eligible", task_id: t.task_id, head_sha: head });
      return;
    }
    const key = `${t.task_id}@${head}`;
    if (this.reviewNoticed.has(key)) return;
    this.reviewNoticed.add(key);
    if (await this.askWorkerToFixMerge(t, source, pr, head, route)) return;
    if (route.kind === "ask_user") this.emitReviewApproved(t, source, pr, route);
  }
  async applyReview(
    t: TaskRecord,
    source: string,
    pr: { owner: string; name: string; number: number },
    remote: string,
    head: string,
    review: ReviewResult,
  ): Promise<void> {
    const out = this.fixLoop.apply(t.task_id, reviewEvent(review));
    if (out.action.kind === "approved")
      return this.mergeApproved(t, source, pr, remote, head, reviewAssessment(review));
    this.recordFix(t.task_id, out.action);
    if (out.action.kind === "send_findings") await this.sendReviewFindings(t, source, pr, head, review, out.previous);
    if (out.action.kind === "blocked") this.reportBlockedReview(t, source, pr, out.action.reason);
  }
  async checkPr(t: TaskRecord, source: string, pr: { owner: string; name: string; number: number }): Promise<void> {
    const remote = originUrl(t.project_path);
    const s = await fetchPrState(remote, pr.number, pr.owner, pr.name, t.project_path);
    const verdict = prVerdict(s);
    if (verdict === "merged") return this.handleMergedPr(t, source, pr, s);
    await this.handleOpenPr(t, source, pr, remote, s, verdict);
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
      this.prWatch.forget(t.task_id);
      this.fixLoop.apply(t.task_id, { type: "revoke", reason: "PR mergeada" });
      const outcome = await this.orch.closeMerged(t.task_id);
      const plan = this.planStore.markMerged(t.task_id).map((m) => `plano ${m.plan}, item ${m.item}`);
      this.planStore.recordDelivery({ name: "merged", task_id: t.task_id, pr: source });
      await this.advancePlans();
      const closed = outcome.closed ? "Fechei a aba do worker" : "A aba já não existia";
      const planLine = plan.length > 0 ? ` Atualizei ${plan.join("; ")}.` : "";
      const headline = taskHeadline(t, source, `PR #${pr.number} mergeada`);
      this.emitMergedNotice(headline, closed, planLine, plan.length > 0);
    } catch (err) {
      mergeNotices.release(noticeKey);
      throw err;
    }
    return;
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

  private async trackOpenPr(...args: OpenPrParams): Promise<boolean> {
    const [t, source, pr, remote, s, verdict] = args;
    this.planStore.recordDelivery({ name: "pr_open", task_id: t.task_id, pr: source, head_sha: s.headRefOid });
    if (verdict === "pending" || this.planStore.pausedFor(t.task_id)) return false;
    const head = this.fixLoop.apply(t.task_id, { type: "head", head_sha: s.headRefOid });
    this.recordFix(t.task_id, head.action);
    const review = readReview(this.stateDir, pr, s.headRefOid);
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
    if (this.dryRun || this.idleChecking) return;
    this.idleChecking = true;
    try {
      await this.checkIdleSurfaces();
    } catch {
      this.reportIdleFailure();
    } finally {
      this.idleChecking = false;
    }
  }
  startIdleWatch(): void {
    if (this.dryRun || this.idleTimer) return;
    this.idleTimer = setInterval(() => void this.checkIdle(), IDLE_CHECK_MS);
    this.idleTimer.unref();
  }
  async startHook(): Promise<void> {
    if (this.dryRun || this.hookHandle) return;
    this.hookHandle = await startHook0(
      this.hookToken,
      async (taskId) => {
        const event = await this.orch.noticeFor(taskId);
        if (event) await this.announce(event);
      },
      Number(process.env.PI_ORCH_HOOK_PORT ?? 0),
    );
    this.orch.setHook(this.hookHandle.url, this.hookToken);
  }
  async startTask(input: DelegateInput): Promise<string> {
    const task = await this.orch.delegate(input);
    return task.task_id;
  }
  private orchUsage: ReturnType<typeof orchestratorUsage> | null = null;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  wire(): void {
    this.pi.registerEntryRenderer(UI_ENTRY, (entry) => {
      const text = (entry.data as { content?: string } | undefined)?.content ?? "";
      return { render: () => text.split("\n"), invalidate: () => {} };
    });
    this.pi.on("session_start", (_event, ctx) => {
      this.orchUsage = orchestratorUsage(ctx.sessionManager.getEntries());
    });
    this.pi.on("agent_end", (_event, ctx) => {
      this.orchUsage = orchestratorUsage(ctx.sessionManager.getEntries());
    });
    this.pi.on("session_start", async (_event, ctx) => {
      if (this.dryRun) return;
      const key = scopeKey(ctx.cwd);
      this.ownerDir = scopeOwnerDir(this.stateDir, key);
      const own = acquireOwnership(this.ownerDir);
      this.owner = own.owner;
      this.ownerPid = own.holder?.pid;
      if (!this.owner) {
        emitEvent(this.eventSink, EVENT_POLICY["readonly-session"], {
          customType: "orch-event",
          content: `Outra sessão do orquestrador (pid ${this.ownerPid}) já cuida deste projeto (${ctx.cwd}). Esta sessão está em modo somente leitura: consulta sim; não lança, não responde, não cancela e não avisa.`,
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
      this.orch.setScope(key, (projectPath) => ownsByRepo(projectPath, key, ctx.cwd));
      this.orch.adoptUnowned(legacyAdopter({ key, cwd: ctx.cwd, stateDir: this.stateDir }));
      void this.reapOrphans();
      await this.checkIdle();
      this.startIdleWatch();
      await this.startHook();
      this.startSweep();
      this.startReaper();
      const pane = process.env.HERDR_PANE_ID;
      if (pane) {
        // keep: só o pane próprio da sessão; nunca renomeia pane de worker ou de terceiros.
        execFile(
          "herdr",
          ["agent", "rename", pane, orchestratorAgentName(ctx.cwd)],
          { timeout: 15_000 },
          () => undefined,
        );
        execFile("herdr", ["pane", "rename", pane, ORCHESTRATOR_PANE_LABEL], { timeout: 15_000 }, () => undefined);
      }
      await this.orch.reconcile();
      const pending = await this.orch.pendingNotices();
      if (pending.length > 0) {
        emitEvent(this.eventSink, EVENT_POLICY["pending-replay"], {
          customType: "orch-event",
          content: pending.map((e) => (e.kind === "ask" ? this.askTextFor(e) : modelMessageFor(e))).join("\n\n---\n\n"),
          display: false,
          details: { pending: pending.map((e) => e.task_id) },
        });
        for (const e of pending) this.orch.markEventDelivered(e);
      }
    });
    this.pi.on("cache_warming_decision", () => cacheWarmingOverride());
    this.pi.on("tool_call", (event, ctx) => {
      const toolReason = orchestratorToolGate(event.toolName, event.input as { command?: unknown });
      if (toolReason) return { block: true, reason: toolReason };
      if (event.toolName !== "subagent") return undefined;
      const reason = oracleCallGate({ agent: event.input.agent, cwd: ctx.cwd });
      if (reason) return { block: true, reason };
      return undefined;
    });
    this.pi.on("before_agent_start", (event) => {
      if (event.systemPrompt.includes(ORCHESTRATOR_ROLE)) return;
      return { systemPrompt: `${event.systemPrompt}\n\n${ORCHESTRATOR_ROLE}` };
    });
    this.pi.on("session_shutdown", () => {
      this.lifecycle.dispose();
      for (const left of this.notices.drain()) this.orch.reopenNotice(left.event.task_id);
      if (this.owner && !this.dryRun && this.ownerDir) releaseOwnership(this.ownerDir);
      this.hookHandle?.close();
      this.hookHandle = undefined;
      if (this.reapTimer) clearInterval(this.reapTimer);
      this.reapTimer = undefined;
      if (this.sweepTimer) clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
      if (this.idleTimer) clearInterval(this.idleTimer);
      this.idleTimer = undefined;
      this.idleWatch.reset();
    });
    registerOrchestratorTools(this.pi, {
      orch: this.orch,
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
      usage: () => this.orchUsage,
    });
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
    const fix = this.fixLoop.apply(t.task_id, { type: "ci_red", head_sha: s.headRefOid, checks: red });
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
      await this.orch.send(t.task_id, text);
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

  private async checkIdleSurfaces(): Promise<void> {
    const herdr = new HerdrCli();
    const live = { tabIds: await herdr.tabIds(), panes: await herdr.panes() };
    this.forgetDeadTabs(live);
    this.reportIdleSurfaces(live);
    const running = this.orch.owned().filter((t) => t.status === "running");
    this.stallWatch.prune(new Set(running.map((t) => t.task_id)));
    await this.reportStalledWorkers(running);
    await this.checkWatchedPrs();
    await this.reconcilePlans();
  }
  private forgetDeadTabs(live: { tabIds: Set<string>; panes: Awaited<ReturnType<HerdrCli["panes"]>> }): void {
    for (const id of deadTabTaskIds(this.orch.owned(), live)) this.orch.forgetDeadTab(id);
  }
  private reportIdleSurfaces(live: { tabIds: Set<string>; panes: Awaited<ReturnType<HerdrCli["panes"]>> }): void {
    const idle = idleSurfaces(this.orch.owned(), live);
    if (this.idleWatch.observe(idle))
      emitEvent(this.eventSink, EVENT_POLICY["idle-candidates"], {
        customType: "orch-event",
        content: idleNoticeFor(idle),
        display: true,
      });
  }
  private async reportStalledWorkers(running: TaskRecord[]): Promise<void> {
    const stalled: { task_id: string; project_id: string }[] = [];
    for (const task of running) {
      const text = await this.orch.logs(task.task_id, 30).catch(() => null);
      if (text !== null && this.stallWatch.observe(task.task_id, text, Date.now(), STALL_MIN * 60_000))
        stalled.push(task);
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

  private requestScopeReview(task: TaskRecord, planId: string, item: PlanItem): void {
    this.planStore.requestScope(planId, item.id);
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
        vision: readVision(task.project_path),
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
  private blockScopeReview(task: TaskRecord, planId: string, item: PlanItem, reason: string): void {
    this.planStore.blocked(planId, item.id, reason);
    emitEvent(this.eventSink, EVENT_POLICY["scope-blocked"], {
      customType: "orch-event",
      content: `Plano ${planId}, item ${item.id} (${item.title}): tarefa ${task.task_id} ${reason}. O plano não avança. Decida: corrigir, ajustar spec ou seguir manualmente.`,
      display: true,
    });
  }
  private async completeDoneWithoutPr(task: TaskRecord, planId: string, item: PlanItem): Promise<void> {
    if (this.planStore.markTaskDone(task.task_id).length === 0) return;
    const scopeLine = item.scope?.verdict === "aligned" ? ` Escopo conferido: ${item.scope.reason}.` : "";
    emitEvent(this.eventSink, EVENT_POLICY["plan-transition"], {
      customType: "orch-event",
      content: `Plano ${planId}, item ${item.id}: tarefa ${task.task_id} concluída sem PR.${scopeLine} Lançando o próximo passo.`,
      display: true,
    });
    await this.advancePlans();
  }

  private reconcilePrTarget(url: string | null): NonNullable<ReturnType<typeof prFromUrl>> | null {
    if (!url) return null;
    return prFromUrl(url);
  }
  private async advanceDoneItem(
    task: TaskRecord,
    planId: string,
    item: PlanItem,
    url: string | null,
  ): Promise<boolean> {
    if (task.status !== "done" || url) return false;
    await this.gateDoneWithoutPr(task, planId, item);
    return true;
  }
  private async reconcileMergedItem(
    task: TaskRecord,
    planId: string,
    item: PlanItem,
    pr: NonNullable<ReturnType<typeof prFromUrl>>,
  ): Promise<void> {
    const state = await fetchPrStateAt(task.project_path, pr);
    if (prVerdict(state) !== "merged") return;
    if (this.planStore.markMerged(task.task_id).length === 0) return;
    emitEvent(this.eventSink, EVENT_POLICY["plan-transition"], {
      customType: "orch-event",
      content: `Plano ${planId}, item ${item.id}: PR #${pr.number} mergeada (tarefa ${task.task_id}). Lançando o próximo passo.`,
      display: true,
    });
    await this.advancePlans();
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
      await this.orch.send(t.task_id, findingsText(source, head, review));
    } catch (err) {
      this.fixLoop.restore(t.task_id, previous);
      emitEvent(this.eventSink, EVENT_POLICY["send-failed"], {
        customType: "orch-event",
        content: `${taskHeadline(t, source, `PR #${pr.number} reprovada pelo review`)} Não consegui enviar os achados ao worker: ${err instanceof Error ? err.message : String(err)}. Decida: orch_send manual.`,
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
    route: Exclude<ReturnType<typeof integrationRoute>, { kind: "merge_requested" }>,
  ): Promise<boolean> {
    if (route.kind !== "ask_worker") return false;
    try {
      await this.orch.send(t.task_id, integrationFixText(source, head, route.reasons));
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
    route: Extract<ReturnType<typeof integrationRoute>, { kind: "ask_user" }>,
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
