import { launchRoom } from "../policy/cap.ts";
import type { TaskRecord } from "../shared/contract.ts";
import type { DelegateInput } from "../shared/task.ts";
import { projectLabel } from "./messages.ts";
import { guardPlanStep, type PlanFailure, type PlanFailureWatch } from "./plan-failures.ts";
import {
  delegateAuthority,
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
} from "./plans.ts";
import { scopeStep } from "./scope.ts";

export interface PrRef {
  owner: string;
  name: string;
  number: number;
}

export type PlanDagEventKind =
  "plan-launched" | "launch-failed" | "plan-completed" | "scope-blocked" | "plan-transition";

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
  requestScopeReview: (task: TaskRecord, planId: string, item: PlanItem) => void;
  visionNote: (projectPath: string) => string;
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
      const task = await this.d.delegate({
        ...spec,
        role: spec.role ?? `plano-${planId}`,
        mode: spec.mode as DelegateInput["mode"],
        ...delegateAuthority(plan, item.id),
        ...(plan.max_risk === undefined ? {} : { max_risk: plan.max_risk }),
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
      },
      (failure) => this.d.onPlanFailure(failure),
    );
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
    const pr = this.d.reconcilePrTarget(url);
    if (!pr || this.d.isPrCheckFresh(task)) return;
    this.d.markPrChecked(task.task_id);
    if (!(await this.d.isPrMerged(task, pr))) return;
    if (this.d.planStore.markMerged(task.task_id).length === 0) return;
    this.d.onEvent(
      "plan-transition",
      `Plano ${planId}, item ${item.id}: PR #${pr.number} mergeada (tarefa ${task.task_id}). Lançando o próximo passo.`,
    );
    await this.advancePlans();
  }

  async gateDoneWithoutPr(task: TaskRecord, planId: string, item: PlanItem): Promise<void> {
    const step = scopeStep(item.scope, task.verification);
    if (step.action === "wait") return;
    if (step.action === "request") return this.d.requestScopeReview(task, planId, item);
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
    const scopeLine = item.scope?.verdict === "aligned" ? ` Escopo conferido: ${item.scope.reason}.` : "";
    this.d.onEvent(
      "plan-transition",
      `Plano ${planId}, item ${item.id}: tarefa ${task.task_id} concluída sem PR.${scopeLine} Lançando o próximo passo.`,
    );
    await this.advancePlans();
  }
}
