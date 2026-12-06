import { launchRoom } from "../policy/cap.ts";
import type { TaskRecord } from "../shared/contract.ts";
import {
  changedPathsForHead,
  evaluateUiDeliveryGate,
  hasUnreadableRequiredDoc,
  readDeliveryDocs,
  readUiGateEvidence,
  type DeliveryDocs,
  type UiDeliveryResult,
} from "../shared/delivery-docs.ts";
import { readPublishState } from "../shared/publish.ts";
import type { TrackerCloser } from "../shared/tracker-close.ts";
import type { LeaseFacts } from "../shared/worktrees.ts";
import type { DelegateInput } from "../shared/task.ts";
import { projectLabel } from "./messages.ts";
import { guardPlanStep, type PlanFailure, type PlanFailureWatch } from "./plan-failures.ts";
import {
  delegateAuthority,
  dependencyHandoffNotes,
  findOwnedLaunch,
  itemOwnedBy,
  launchable,
  orphanLaunches,
  planOwnedBy,
  trackedItems,
  type OwnedLaunch,
  type Plan,
  type PlanItem,
  type PlanStore,
  type ScopeBinding,
} from "./plans.ts";
import { blockedScopeReason, scopeStep } from "./scope.ts";
import { executeTrackerClose } from "./tracker-close.ts";

export interface PrRef {
  owner: string;
  name: string;
  number: number;
}

export type PlanDagEventKind =
  | "plan-launched"
  | "launch-failed"
  | "plan-completed"
  | "scope-blocked"
  | "plan-transition"
  | "tracker-closed"
  | "tracker-close-pending"
  | "worker-cleaned";

export interface PlanDagRunnerDeps {
  planStore: PlanStore;
  planFailures: PlanFailureWatch;
  maxActive: number;
  orphanLaunchMs: number;
  ownsProject: (projectPath: string) => boolean;
  ownsTask: (task: TaskRecord) => boolean;
  activeCount: () => number;
  ownedTasks: () => OwnedLaunch[];
  getTask: (taskId: string) => TaskRecord;
  delegate: (input: DelegateInput) => Promise<TaskRecord>;
  prUrlOf: (task: TaskRecord) => string | null;
  reconcilePrTarget: (url: string | null) => PrRef | null;
  isPrCheckFresh: (task: TaskRecord) => boolean;
  markPrChecked: (taskId: string) => void;
  isPrMerged: (task: TaskRecord, pr: PrRef) => Promise<boolean>;
  requestScopeReview: (
    task: TaskRecord,
    planId: string,
    item: PlanItem,
    binding?: ScopeBinding,
    docs?: DeliveryDocs,
    uiGate?: UiDeliveryResult,
  ) => void;
  visionNote: (projectPath: string) => string;
  trackerCloser?: TrackerCloser;
  inspectWorktree?: (task: TaskRecord) => LeaseFacts | null;
  closeWorker?: (taskId: string) => Promise<{ closed: boolean; reason: string | null }>;
  onEvent: (kind: PlanDagEventKind, content: string) => void;
  onPlanFailure: (failure: PlanFailure) => void;
}

const UNSAFE_VERDICTS = new Set(["rejected", "unverified"]);

export class PlanDagRunner {
  private readonly launching = new Set<string>();

  constructor(private readonly d: PlanDagRunnerDeps) {}

  async launchReadyItems(planId: string): Promise<void> {
    this.d.planStore.propagateBlocks(planId);
    const plan = this.d.planStore.show(planId);
    for (const item of launchable(plan).filter((i) => itemOwnedBy(i, (p) => this.d.ownsProject(p)))) {
      if (launchRoom(this.d.maxActive, this.d.activeCount()) === 0) break;
      await this.launchItem(plan, item);
    }
  }

  private async launchItem(plan: Plan, item: PlanItem): Promise<void> {
    const planId = plan.id;
    const spec = item.delegate;
    if (!spec) return;
    let reserved: PlanItem;
    try {
      reserved = this.d.planStore.reserve(planId, item.id);
    } catch {
      return;
    }
    const key = `${planId}/${item.id}`;
    this.launching.add(key);
    try {
      const handoff = dependencyHandoffNotes(plan, item);
      const task = await this.d.delegate({
        ...spec,
        role: spec.role ?? `plano-${planId}`,
        mode: spec.mode as DelegateInput["mode"],
        ...delegateAuthority(plan, item.id),
        ...(plan.max_risk === undefined ? {} : { max_risk: plan.max_risk }),
        ...(handoff.length > 0 ? { constraints: handoff } : {}),
        launch_key: reserved.launch_key ?? undefined,
      });
      this.d.planStore.launched(planId, item.id, task.task_id);
      this.d.onEvent(
        "plan-launched",
        `Plano ${planId}, item ${item.id} (${item.title}): lancei a tarefa ${task.task_id} (${projectLabel(task.project_id)}).${this.d.visionNote(spec.project_path)}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.d.planStore.blocked(planId, item.id, msg);
      this.d.planStore.propagateBlocks(planId);
      this.d.onEvent(
        "launch-failed",
        `Plano ${planId}, item ${item.id} (${item.title}) não foi lançado: ${msg}. Decida: corrigir a especificação ou seguir manualmente.`,
      );
    } finally {
      this.launching.delete(key);
    }
  }

  launchReady(planId: string): Promise<void> {
    return guardPlanStep(
      this.d.planFailures,
      `launchReady:${planId}`,
      "launchReady",
      planId,
      () => this.launchReadyItems(planId),
      (failure) => this.d.onPlanFailure(failure),
    );
  }

  recoverOrphanLaunches(): void {
    for (const planId of this.d.planStore.list()) this.recoverOrphanLaunchesForPlan(planId);
  }

  private recoverOrphanLaunchesForPlan(planId: string): void {
    const plan = this.d.planStore.show(planId);
    if (!planOwnedBy(plan, (p) => this.d.ownsProject(p))) return;
    const inFlight = new Set(
      [...this.launching].filter((k) => k.startsWith(`${planId}/`)).map((k) => k.slice(planId.length + 1)),
    );
    for (const item of orphanLaunches(plan, Date.now(), this.d.orphanLaunchMs, inFlight)) {
      const taken = new Set(this.d.planStore.show(planId).items.flatMap((i) => (i.task_id ? [i.task_id] : [])));
      const taskId = findOwnedLaunch(item, planId, this.d.ownedTasks(), taken);
      if (taskId) {
        this.d.planStore.launched(planId, item.id, taskId);
        this.d.onEvent(
          "plan-launched",
          `Plano ${planId}, item ${item.id} (${item.title}): reserva interrompida recuperada; tarefa ${taskId} já existia.`,
        );
        continue;
      }
      const msg = "lançamento interrompido antes de criar a tarefa";
      this.d.planStore.blocked(planId, item.id, msg);
      this.d.planStore.propagateBlocks(planId);
      this.d.onEvent(
        "launch-failed",
        `Plano ${planId}, item ${item.id} (${item.title}) não foi lançado: ${msg}. Não relancei para evitar duplicata. Decida: relançar ou seguir manualmente.`,
      );
    }
  }

  async advancePlans(): Promise<void> {
    for (const planId of this.d.planStore.list()) {
      await guardPlanStep(
        this.d.planFailures,
        `advancePlans:${planId}`,
        "advancePlans",
        planId,
        async () => {
          if (!planOwnedBy(this.d.planStore.show(planId), (p) => this.d.ownsProject(p))) return;
          await this.launchReady(planId);
          if (!this.d.planStore.completedNow(planId)) return;
          const plan = this.d.planStore.show(planId);
          this.d.onEvent(
            "plan-completed",
            `Plano ${planId} (${plan.title}) concluído: ${plan.items.map((i) => `${i.id} ${i.title}${i.pr ? ` (${i.pr})` : ""}`).join("; ")}.`,
          );
        },
        (failure) => this.d.onPlanFailure(failure),
      );
    }
  }

  async reconcilePlans(): Promise<void> {
    await guardPlanStep(
      this.d.planFailures,
      "recoverOrphanLaunches",
      "recoverOrphanLaunches",
      null,
      () => this.recoverOrphanLaunches(),
      (failure) => this.d.onPlanFailure(failure),
    );
    for (const planId of this.d.planStore.list()) {
      await this.reconcileOnePlan(planId);
    }
    await this.advancePlans();
  }

  private async reconcileOnePlan(planId: string): Promise<void> {
    await guardPlanStep(
      this.d.planFailures,
      `reconcilePlans:${planId}`,
      "reconcilePlans",
      planId,
      async () => {
        this.d.planStore.propagateBlocks(planId);
        for (const item of trackedItems(this.d.planStore.show(planId))) {
          const taskId = item.task_id;
          if (!taskId) continue;
          await guardPlanStep(
            this.d.planFailures,
            `reconcilePlans:${planId}/${item.id}`,
            "reconcilePlans",
            planId,
            () => this.reconcileItem(planId, item, taskId),
            (failure) => this.d.onPlanFailure(failure),
          );
        }
        await this.retryPendingTrackers(planId);
        await this.cleanupPendingWorkers(planId);
      },
      (failure) => this.d.onPlanFailure(failure),
    );
  }

  private nonPrContext(task: TaskRecord) {
    const published = task.mode === "direct-push" ? readPublishState(task.task_dir) : null;
    const headSha = published?.pushed_sha ?? null;
    const changed = headSha ? changedPathsForHead(task.worktree_path ?? task.project_path, headSha) : [];
    const docs = readDeliveryDocs(task.project_path, changed);
    const uiGate = evaluateUiDeliveryGate({
      uiPaths: docs.ui_paths,
      docs,
      evidence: readUiGateEvidence(task.task_dir),
    });
    const artifact = published?.branch ? `branch:${published.branch}` : (task.artifacts[0] ?? null);
    const binding: ScopeBinding = {
      task_id: task.task_id,
      artifact,
      head_sha: headSha,
      docs_fingerprint: docs.docs_fingerprint,
    };
    return { docs, uiGate, binding };
  }

  private async reconcileItem(planId: string, item: PlanItem, taskId: string): Promise<void> {
    const task = this.d.getTask(taskId);
    if (!this.d.ownsTask(task)) return;
    const url = this.d.prUrlOf(task);
    if (task.status === "done" && !url) {
      await this.gateDoneWithoutPr(task, planId, item);
      return;
    }
    if ((task.status === "failed" || task.status === "cancelled") && !url) {
      const reason = task.error ? `${task.status}: ${task.error}` : `tarefa encerrada como ${task.status}`;
      this.blockItem(task, planId, item, reason);
      return;
    }
    if (url && (item.scope?.verdict === "out_of_scope" || item.scope?.verdict === "unverified")) {
      this.blockItem(task, planId, item, blockedScopeReason(item.scope));
      return;
    }
    await this.reconcilePrItem(planId, item, task, url);
  }

  private async reconcilePrItem(planId: string, item: PlanItem, task: TaskRecord, url: string | null): Promise<void> {
    const pr = this.d.reconcilePrTarget(url);
    if (!pr || this.d.isPrCheckFresh(task)) return;
    this.d.markPrChecked(task.task_id);
    if (!(await this.d.isPrMerged(task, pr))) return;
    if (this.d.planStore.markMerged(task.task_id).length === 0) return;
    await this.closeItemTracker(planId, item.id, url ?? `pr#${pr.number}`, `PR #${pr.number} mergeada e verificada`);
    await this.cleanupCompletedItem(planId, item.id);
    this.d.onEvent(
      "plan-transition",
      `Plano ${planId}, item ${item.id}: PR #${pr.number} mergeada (tarefa ${task.task_id}). Lançando o próximo passo.`,
    );
    await this.advancePlans();
  }

  async gateDoneWithoutPr(task: TaskRecord, planId: string, item: PlanItem): Promise<void> {
    const { docs, uiGate, binding } = this.nonPrContext(task);
    if (uiGate.status === "rejected" || uiGate.status === "unverified") {
      return this.blockItem(task, planId, item, `${uiGate.status}: ${uiGate.reason}`);
    }
    const step = scopeStep(item.scope, task.verification, {
      ...binding,
      unreadable_doc_reason: hasUnreadableRequiredDoc(docs),
    });
    if (step.action === "wait") return;
    if (step.action === "request") return this.d.requestScopeReview(task, planId, item, binding, docs, uiGate);
    if (step.action === "block") return this.blockItem(task, planId, item, step.reason);
    await this.completeDoneWithoutPr(task, planId, item);
  }

  private blockItem(task: TaskRecord, planId: string, item: PlanItem, reason: string): void {
    this.d.planStore.blocked(planId, item.id, reason);
    this.d.planStore.propagateBlocks(planId);
    this.d.onEvent(
      "scope-blocked",
      `Plano ${planId}, item ${item.id} (${item.title}): tarefa ${task.task_id} ${reason}. O plano não avança. Decida: corrigir, ajustar spec ou seguir manualmente.`,
    );
  }

  private async completeDoneWithoutPr(task: TaskRecord, planId: string, item: PlanItem): Promise<void> {
    const verdict = task.verification?.verdict;
    if (!verdict || UNSAFE_VERDICTS.has(verdict)) {
      this.blockItem(task, planId, item, `verificação inválida para avanço sem PR (${verdict ?? "ausente"})`);
      return;
    }
    if (this.d.planStore.markTaskDone(task.task_id).length === 0) return;
    const published = task.mode === "direct-push" ? readPublishState(task.task_dir) : null;
    const deliveryRef = published?.pushed_sha ?? task.artifacts[0] ?? task.task_id;
    await this.closeItemTracker(
      planId,
      item.id,
      deliveryRef,
      `Entrega ${task.mode ?? "sem PR"} verificada (${deliveryRef})`,
    );
    await this.cleanupCompletedItem(planId, item.id);
    const scopeLine = item.scope?.verdict === "aligned" ? ` Escopo conferido: ${item.scope.reason}.` : "";
    this.d.onEvent(
      "plan-transition",
      `Plano ${planId}, item ${item.id}: tarefa ${task.task_id} concluída sem PR.${scopeLine} Lançando o próximo passo.`,
    );
    await this.advancePlans();
  }

  private safeTask(taskId: string): TaskRecord | null {
    try {
      return this.d.getTask(taskId);
    } catch {
      return null;
    }
  }

  private async retryPendingTrackers(planId: string): Promise<void> {
    if (!this.d.trackerCloser) return;
    const pending = this.d.planStore
      .show(planId)
      .items.filter(
        (i) => (i.status === "merged" || i.status === "done") && i.tracker_close?.status === "pending_retry",
      );
    for (const item of pending) {
      const ref = item.pr ?? item.delivery?.head_sha ?? item.task_id ?? item.id;
      await this.closeItemTracker(planId, item.id, ref, `Entrega verificada (${ref})`);
    }
  }

  async closeTrackerForTask(taskId: string, deliveryRef: string, evidenceNote: string): Promise<void> {
    for (const planId of this.d.planStore.list()) {
      for (const item of this.d.planStore.show(planId).items) {
        if (item.task_id === taskId && (item.status === "merged" || item.status === "done")) {
          await this.closeItemTracker(planId, item.id, deliveryRef, evidenceNote);
        }
      }
    }
  }

  private async closeItemTracker(
    planId: string,
    itemId: string,
    deliveryRef: string,
    evidenceNote: string,
  ): Promise<void> {
    if (!this.d.trackerCloser) return;
    const plan = this.d.planStore.show(planId);
    const item = plan.items.find((i) => i.id === itemId);
    if (!item) return;
    const task = item.task_id ? this.safeTask(item.task_id) : null;
    const record = await executeTrackerClose(
      { plan, item, task, delivery_ref: deliveryRef, verified: true, evidence_note: evidenceNote },
      { closer: this.d.trackerCloser, now: () => new Date().toISOString() },
    );
    if (!record) return;
    this.d.planStore.recordTrackerClose(planId, itemId, record);
    if (record.status === "closed" || record.status === "already_closed") {
      this.d.onEvent(
        "tracker-closed",
        `Plano ${planId}, item ${item.id} (${item.title}): ticket ${record.target ?? ""} (${record.status}).`,
      );
      return;
    }
    if (record.status === "pending_retry") {
      this.d.onEvent(
        "tracker-close-pending",
        `Plano ${planId}, item ${item.id} (${item.title}): entrega verificada, mas fechamento de ${record.target ?? "ticket"} ficou pendente (${record.reason ?? "indisponível"}). Nova tentativa automática no próximo ciclo.`,
      );
    }
  }

  private worktreePreservationReason(task: TaskRecord): string | null {
    if (!this.d.inspectWorktree) return null;
    try {
      const lease = this.d.inspectWorktree(task);
      if (lease && (lease.dirty || lease.unpushed > 0)) {
        return "worktree preservada: alterações não commitadas ou commits não publicados";
      }
      return null;
    } catch (err) {
      return `worktree preservada: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private canCleanupItem(plan: Plan, item: PlanItem | undefined): item is PlanItem {
    return Boolean(
      this.d.closeWorker &&
      plan.authorization?.cleanup_workers === true &&
      item &&
      (item.status === "merged" || item.status === "done") &&
      item.tracker_close?.status !== "pending_retry" &&
      !item.worker_cleaned_at &&
      item.task_id,
    );
  }

  private async cleanupCompletedItem(planId: string, itemId: string): Promise<void> {
    const plan = this.d.planStore.show(planId);
    const item = plan.items.find((i) => i.id === itemId);
    if (!this.canCleanupItem(plan, item) || !this.d.closeWorker) return;
    const taskId = item.task_id!;
    const task = this.safeTask(taskId);
    const preserve = task ? this.worktreePreservationReason(task) : null;
    if (preserve) {
      this.d.planStore.recordWorkerCleanup(planId, itemId, null, preserve);
      return;
    }
    try {
      const res = await this.d.closeWorker(taskId);
      this.d.planStore.recordWorkerCleanup(planId, itemId, new Date().toISOString(), res.reason);
      this.d.onEvent("worker-cleaned", `Plano ${planId}, item ${item.id}: worker ${taskId} encerrado após entrega.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.d.planStore.recordWorkerCleanup(planId, itemId, null, msg);
    }
  }

  private async cleanupPendingWorkers(planId: string): Promise<void> {
    const plan = this.d.planStore.show(planId);
    for (const item of plan.items) {
      if (this.canCleanupItem(plan, item)) await this.cleanupCompletedItem(planId, item.id);
    }
  }
}
