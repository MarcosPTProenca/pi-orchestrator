import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { atomicWriteJson, withFileLock } from "../shared/file-lock.ts";
import { join, resolve } from "node:path";
import { MAX_AUTO_RELAUNCH } from "../policy/failure.ts";
import type { DeliveryEvent, DeliveryName } from "./delivery.ts";
import { makeLaunchKey } from "../shared/outbox.ts";
import type { ItemTrackerClose } from "../shared/tracker-close.ts";

const RISK_LEVELS = ["L0", "L1", "L2", "L3"] as const;
export interface PlanAuthorizationGrant {
  policy_version: 1;
  approved_by: string;
  approved_at: string;
  item_ids: string[];
  close_ticket_on_verified_delivery: boolean;
  cleanup_workers: boolean;
  recovery_budget: number;
  integration_platforms: ("github_pr" | "direct_push")[];
}

interface PlanAuthorization extends PlanAuthorizationGrant {
  items_fingerprint: string;
}

export const ITEM_STATUSES = [
  "pending",
  "in_progress",
  "pr_open",
  "merged",
  "done",
  "blocked",
  "blocked_by_dependency",
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
type ItemStage =
  "pending" | "reserved" | "in_progress" | "verified" | "reviewed" | "completed" | "blocked" | "blocked_by_dependency";

const MODES = ["report", "direct-pr", "direct-push", "design"] as const;

export interface PlanDelegate {
  project_path: string;
  role?: string;
  request: string;
  objective: string;
  mode: string;
  model?: string;
  source?: string;
  branch?: string;
  acceptance?: string[];
}

interface ItemDelivery {
  phase: DeliveryName;
  head_sha: string | null;
  pr: string | null;
  reason: string | null;
}

export type ScopeVerdict = "aligned" | "out_of_scope" | "unverified";

// keep: revisão de escopo entre o done do worker e o avanço do plano; pending enquanto o LLM do orquestrador não devolve o parecer.
export interface ScopeReview {
  verdict: "pending" | ScopeVerdict;
  reason: string | null;
  requested_at: string;
  task_id?: string | null;
  artifact?: string | null;
  head_sha?: string | null;
  docs_fingerprint?: string | null;
  remediation?: string | null;
}

export interface ScopeBinding {
  task_id?: string | null;
  artifact?: string | null;
  head_sha?: string | null;
  docs_fingerprint?: string | null;
}

export interface PlanItem {
  id: string;
  title: string;
  status: ItemStatus;
  stage?: ItemStage;
  task_id: string | null;
  launch_key?: string | null;
  launch_attempt?: number;
  pr: string | null;
  depends_on: string[];
  blocked_by?: string | null;
  delegate: PlanDelegate | null;
  error: string | null;
  delivery: ItemDelivery | null;
  scope: ScopeReview | null;
  tracker_close?: ItemTrackerClose | null;
  worker_cleaned_at?: string | null;
  cleanup_note?: string | null;
  updated_at: string;
}

export type PlanState = "draft" | "approved" | "paused" | "cancelled" | "completed";
export type PlanAction = "approve" | "pause" | "cancel";

export interface Plan {
  id: string;
  title: string;
  created_at: string;
  state: PlanState;
  auto_merge: boolean;
  // keep: teto de risco concedido na aprovação; ausente = sem teto (planos anteriores) (issue #308).
  max_risk?: (typeof RISK_LEVELS)[number];
  // keep: autorização por operação; ausente = planos antigos, sem restrição extra (issue #308).
  operations?: {
    publish?: boolean;
    integrate?: boolean;
    integration_platforms?: ("github_pr" | "direct_push")[];
    items?: string[];
  };
  authorization?: PlanAuthorization;
  items: PlanItem[];
}

const TRANSITIONS: Record<PlanAction, { from: PlanState[]; to: PlanState }> = {
  approve: { from: ["draft", "paused"], to: "approved" },
  pause: { from: ["approved"], to: "paused" },
  cancel: { from: ["draft", "approved", "paused"], to: "cancelled" },
};

export function nextState(state: PlanState, action: PlanAction): PlanState {
  const rule = TRANSITIONS[action];
  if (!rule.from.includes(state)) throw new Error(`não é possível ${actionLabel(action)} um plano ${state}`);
  return rule.to;
}

function actionLabel(action: PlanAction): string {
  return { approve: "aprovar", pause: "pausar", cancel: "cancelar" }[action];
}
function itemsFingerprint(plan: Plan, authorization: PlanAuthorizationGrant): string {
  const items = plan.items.map(({ id, title, depends_on, delegate }) => ({ id, title, depends_on, delegate }));
  return createHash("sha256")
    .update(
      JSON.stringify({
        items,
        auto_merge: plan.auto_merge,
        max_risk: plan.max_risk,
        operations: plan.operations,
        authorization,
      }),
    )
    .digest("hex");
}

export function assertPlanAuthorization(plan: Plan): void {
  const auth = plan.authorization;
  if (!auth) return;
  if (auth.policy_version !== 1) throw new Error("authorization.policy_version não suportada");
  if (typeof auth.approved_by !== "string" || !auth.approved_by.trim() || Number.isNaN(Date.parse(auth.approved_at)))
    throw new Error("authorization identity inválida");
  if (
    !Array.isArray(auth.item_ids) ||
    !Array.isArray(auth.integration_platforms) ||
    auth.integration_platforms.some((platform) => !["github_pr", "direct_push"].includes(platform)) ||
    typeof auth.items_fingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(auth.items_fingerprint) ||
    typeof auth.close_ticket_on_verified_delivery !== "boolean" ||
    typeof auth.cleanup_workers !== "boolean"
  )
    throw new Error("authorization fields inválidos");
  if (!Number.isInteger(auth.recovery_budget) || auth.recovery_budget < 0 || auth.recovery_budget > MAX_AUTO_RELAUNCH)
    throw new Error(`authorization.recovery_budget inválido (máximo ${MAX_AUTO_RELAUNCH})`);
  const { items_fingerprint, ...grant } = auth;
  const ids = plan.items.map((item) => item.id).sort();
  if (
    JSON.stringify([...auth.item_ids].sort()) !== JSON.stringify(ids) ||
    items_fingerprint !== itemsFingerprint(plan, grant)
  )
    throw new Error("authorization dos itens foi alterada; exija nova aprovação");
}

export function launchable(plan: Plan): PlanItem[] {
  assertPlanAuthorization(plan);
  return plan.state === "approved"
    ? readyItems(plan).filter((item) => !plan.authorization || plan.authorization.item_ids.includes(item.id))
    : [];
}

// keep: reservado (in_progress) sem task_id por mais que o limiar = processo caiu entre reserve() e orch.delegate; inFlight são lançamentos ainda em curso nesta sessão.
export function orphanLaunches(
  plan: Plan,
  nowMs: number,
  thresholdMs: number,
  inFlight: ReadonlySet<string>,
): PlanItem[] {
  return plan.items.filter(
    (i) =>
      i.status === "in_progress" &&
      i.task_id === null &&
      i.delegate !== null &&
      !inFlight.has(i.id) &&
      nowMs - Date.parse(i.updated_at) >= thresholdMs,
  );
}

export interface OwnedLaunch {
  task_id: string;
  role: string;
  project_path: string;
  created_at: string;
  launch_key?: string | null;
}

// keep: com launch_key, reconcilia estritamente pela chave idempotente; legado sem launch_key usa heurística anterior.
export function findOwnedLaunch(
  item: PlanItem,
  planId: string,
  tasks: OwnedLaunch[],
  taken: ReadonlySet<string> = new Set(),
): string | null {
  const spec = item.delegate;
  if (!spec) return null;
  if (item.launch_key) {
    const keyed = tasks.find((t) => !taken.has(t.task_id) && t.launch_key === item.launch_key);
    return keyed?.task_id ?? null;
  }
  const role = spec.role ?? `plano-${planId}`;
  const since = Date.parse(item.updated_at);
  const hit = tasks.find(
    (t) =>
      !taken.has(t.task_id) &&
      !t.launch_key &&
      t.role === role &&
      resolve(t.project_path) === resolve(spec.project_path) &&
      Date.parse(t.created_at) >= since,
  );
  return hit?.task_id ?? null;
}

export function trackedItems(plan: Plan): PlanItem[] {
  return plan.items.filter((i) => i.task_id !== null && (i.status === "in_progress" || i.status === "pr_open"));
}

export type ProjectOwnership = (projectPath: string) => boolean;

export function itemOwnedBy(item: PlanItem, owns: ProjectOwnership): boolean {
  return item.delegate !== null && owns(item.delegate.project_path);
}

export function planOwnedBy(plan: Plan, owns: ProjectOwnership): boolean {
  return plan.items.some((i) => itemOwnedBy(i, owns));
}

function inferStage(item: PlanItem): ItemStage {
  if (item.status === "done" || item.status === "merged") return "completed";
  if (item.status === "blocked") return "blocked";
  if (item.status === "blocked_by_dependency") return "blocked_by_dependency";
  if (item.scope?.verdict && item.scope.verdict !== "pending") return "reviewed";
  if (item.scope?.verdict === "pending") return "verified";
  if (item.status === "in_progress" || item.status === "pr_open") {
    return item.task_id === null ? "reserved" : "in_progress";
  }
  return "pending";
}

function findRootBlocker(item: PlanItem, byId: ReadonlyMap<string, PlanItem>): string | null {
  for (const depId of item.depends_on) {
    const dep = byId.get(depId);
    if (!dep) continue;
    if (dep.status === "blocked") return dep.id;
    if (dep.status === "blocked_by_dependency") return dep.blocked_by ?? dep.id;
  }
  return null;
}

function isComplete(plan: Plan): boolean {
  return (
    plan.state === "approved" &&
    plan.items.length > 0 &&
    plan.items.every(
      (i) => (i.status === "merged" || i.status === "done") && i.tracker_close?.status !== "pending_retry",
    )
  );
}

function readyItems(plan: Plan): PlanItem[] {
  const done = new Set(plan.items.filter((i) => DONE_FOR_DEPENDENCY.includes(i.status)).map((i) => i.id));
  return plan.items.filter(
    (i) => i.status === "pending" && i.delegate !== null && i.depends_on.every((d) => done.has(d)),
  );
}

export interface ItemInput {
  title: string;
  depends_on?: string[];
  delegate?: PlanDelegate;
}

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DONE_FOR_DEPENDENCY: readonly ItemStatus[] = ["merged", "done"];

function checkId(id: string, what: string): void {
  if (!ID.test(id)) throw new Error(`${what} inválido: use minúsculas, números e hífen (até 63 caracteres)`);
}

function checkDelegate(d: PlanDelegate, where: string): void {
  for (const key of ["project_path", "request", "objective"] as const) {
    if (typeof d[key] !== "string" || d[key].trim() === "") throw new Error(`${where}: delegate.${key} obrigatório`);
  }
  if (!(MODES as readonly string[]).includes(d.mode)) throw new Error(`${where}: delegate.mode inválido: ${d.mode}`);
  if (d.acceptance === undefined) return;
  if (!Array.isArray(d.acceptance)) throw new Error(`${where}: delegate.acceptance precisa ser lista de textos`);
  d.acceptance.forEach((a, i) => {
    if (typeof a !== "string" || a.trim() === "")
      throw new Error(`${where}: delegate.acceptance[${i}] vazio ou inválido`);
  });
}

function normalize(input: string | ItemInput, index: number): ItemInput {
  if (typeof input === "string") return { title: input };
  if (typeof input !== "object" || input === null || typeof input.title !== "string" || input.title.trim() === "")
    throw new Error(`item ${index + 1} sem título`);
  if (
    input.depends_on !== undefined &&
    (!Array.isArray(input.depends_on) || !input.depends_on.every((d) => typeof d === "string"))
  )
    throw new Error(`item ${index + 1}: depends_on deve ser lista de ids`);
  return input;
}

const ISSUE_URL =
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$|^https:\/\/[^/]+\/[^/]+\/projects\/[^/]+\/issues\/[^/]+$|^https:\/\/[^/]+\/[^/]+\/browse\/[A-Z][A-Z0-9]*-\d+$/i;

// keep: com link de origem informado, valida URL canônica e critérios verificáveis; sem link, a spec em texto é aceita (#331).
export function requireIssueSources(items: (string | ItemInput)[]): void {
  items.forEach((raw, i) => {
    if (typeof raw === "string" || !raw.delegate) return;
    const src = raw.delegate.source?.trim();
    if (!src) return;
    if (!ISSUE_URL.test(src))
      throw new Error(
        `item ${i + 1}: delegate.source inválido (${src}): URL canônica de issue do GitHub (/issues/N) ou Plane (/projects/<id>/issues/<id> ou /browse/<KEY>-<N>)`,
      );
    // keep: direct-pr gera ticket.json e o gate de contrato exige critérios; report segue sem eles (#255).
    const criteria = raw.delegate.acceptance;
    if (["direct-pr", "direct-push"].includes(raw.delegate.mode) && (!criteria || criteria.length === 0))
      throw new Error(
        `item ${i + 1}: delegate.acceptance obrigatório em ${raw.delegate.mode}: critérios verificáveis da issue`,
      );
  });
}

function deliveryOf(item: PlanItem, ev: DeliveryEvent): ItemDelivery {
  return {
    phase: ev.name,
    head_sha: ev.head_sha ?? null,
    pr: ev.pr ?? item.pr,
    reason: ev.reason ?? null,
  };
}

type PlanOperations = NonNullable<Plan["operations"]>;

function validateOperations(plan: Plan, operations: PlanOperations): void {
  if (operations.publish !== undefined && typeof operations.publish !== "boolean")
    throw new Error("operations.publish precisa ser booleano");
  if (operations.integrate !== undefined && typeof operations.integrate !== "boolean")
    throw new Error("operations.integrate precisa ser booleano");
  if (
    operations.integration_platforms !== undefined &&
    (!Array.isArray(operations.integration_platforms) ||
      operations.integration_platforms.some((platform) => !["github_pr", "direct_push"].includes(platform)))
  )
    throw new Error("operations.integration_platforms inválida");
  // keep: #375, lista vazia cobria zero itens em delegateAuthority e zerava a autorização aprovada; a recusa acontece na aprovação, não na delegação.
  // shortcut: lista vazia é recusada em vez de significar "todos"; omitir items cobre todos os itens aprovados.
  if (operations.items !== undefined && operations.items.length === 0)
    throw new Error("operations.items vazio: omita o campo para cobrir os itens aprovados, ou liste os ids");
  if (operations.items !== undefined && !operations.items.every((item) => typeof item === "string"))
    throw new Error("operations.items precisa ser lista de ids de item");
  const known = new Set(plan.items.map((item) => item.id));
  if (operations.items?.some((item) => !known.has(item)))
    throw new Error("operations.items cita item que não existe no plano");
}

function applyOperations(plan: Plan, operations: PlanOperations): void {
  validateOperations(plan, operations);
  plan.operations = {
    ...(operations.publish === undefined ? {} : { publish: operations.publish }),
    ...(operations.integrate === undefined ? {} : { integrate: operations.integrate }),
    ...(operations.integration_platforms === undefined
      ? {}
      : { integration_platforms: [...operations.integration_platforms] }),
    ...(operations.items === undefined ? {} : { items: [...operations.items] }),
  };
}

function applyAuthorization(plan: Plan, authorization: PlanAuthorizationGrant): void {
  if (authorization.policy_version !== 1) throw new Error("authorization.policy_version inválida");
  if (!authorization.approved_by.trim()) throw new Error("authorization.approved_by obrigatório");
  if (Number.isNaN(Date.parse(authorization.approved_at))) throw new Error("authorization.approved_at inválido");
  if (
    !Array.isArray(authorization.item_ids) ||
    authorization.item_ids.some((id) => !plan.items.some((item) => item.id === id))
  )
    throw new Error("authorization.item_ids inválido");
  if (
    !Array.isArray(authorization.integration_platforms) ||
    authorization.integration_platforms.some((platform) => !["github_pr", "direct_push"].includes(platform))
  )
    throw new Error("authorization.integration_platforms inválida");
  if (
    typeof authorization.close_ticket_on_verified_delivery !== "boolean" ||
    typeof authorization.cleanup_workers !== "boolean"
  )
    throw new Error("authorization fields inválidos");
  if (
    !Number.isInteger(authorization.recovery_budget) ||
    authorization.recovery_budget < 0 ||
    authorization.recovery_budget > MAX_AUTO_RELAUNCH
  )
    throw new Error(`authorization.recovery_budget inválido (máximo ${MAX_AUTO_RELAUNCH})`);
  plan.authorization = {
    ...authorization,
    item_ids: [...authorization.item_ids],
    integration_platforms: [...authorization.integration_platforms],
    items_fingerprint: itemsFingerprint(plan, authorization),
  };
}

function validateUpdateFields(fields: { status?: ItemStatus; task_id?: string; pr?: string }): void {
  if (fields.status !== undefined && !(ITEM_STATUSES as readonly string[]).includes(fields.status))
    throw new Error(`status inválido: ${fields.status}`);
  if (fields.task_id !== undefined && !/^t-[0-9a-f]{8}$/.test(fields.task_id))
    throw new Error(`task_id inválido: ${fields.task_id} (formato t-xxxxxxxx)`);
  if (fields.pr !== undefined && !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(fields.pr))
    throw new Error(`pr inválida: ${fields.pr} (URL de PR do GitHub)`);
}

function clearBlockFields(item: PlanItem): void {
  item.error = null;
  item.blocked_by = null;
}

function assignItemTaskId(item: PlanItem, nextTaskId: string): void {
  if (item.task_id !== null && nextTaskId !== item.task_id) {
    item.delivery = null;
    item.scope = null;
  }
  item.task_id = nextTaskId;
}

export class PlanStore {
  constructor(
    private readonly dir: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private file(id: string): string {
    checkId(id, "id do plano");
    return join(this.dir, `${id}.json`);
  }

  private write(plan: Plan): void {
    mkdirSync(this.dir, { recursive: true });
    atomicWriteJson(this.file(plan.id), plan);
  }

  private itemOf(plan: Plan, itemId: string): PlanItem {
    const item = plan.items.find((i) => i.id === itemId);
    if (!item) throw new Error(`item ${itemId} não existe no plano ${plan.id}`);
    return item;
  }

  // keep: read-modify-write de um plano sob lock; sem ele dois workers atualizando itens do mesmo plano perdem uma das escritas.
  private mutate<T>(planId: string, fn: () => T): T {
    return withFileLock(this.file(planId), fn);
  }

  create(id: string, title: string, rawItems: (string | ItemInput)[], autoMerge = false): Plan {
    if (existsSync(this.file(id))) throw new Error(`plano ${id} já existe`);
    if (rawItems.length === 0) throw new Error("plano sem itens");
    const at = this.now();
    const ids = rawItems.map((_, i) => `${i + 1}`);
    const items: PlanItem[] = rawItems.map((raw, i) => {
      const input = normalize(raw, i);
      const depends = input.depends_on ?? [];
      for (const dep of depends) {
        const at_ = ids.indexOf(dep);
        if (at_ === -1) throw new Error(`item ${ids[i]}: depende de ${dep}, que não existe`);
        if (at_ >= i) throw new Error(`item ${ids[i]}: só pode depender de itens anteriores (${dep})`);
      }
      if (input.delegate) checkDelegate(input.delegate, `item ${ids[i]}`);
      return {
        id: ids[i],
        title: input.title,
        status: "pending",
        stage: "pending",
        task_id: null,
        pr: null,
        depends_on: depends,
        blocked_by: null,
        delegate: input.delegate ?? null,
        error: null,
        delivery: null,
        scope: null,
        tracker_close: null,
        worker_cleaned_at: null,
        cleanup_note: null,
        updated_at: at,
      };
    });
    const plan: Plan = { id, title, created_at: at, state: "draft", auto_merge: autoMerge, items };
    return this.mutate(id, () => {
      if (existsSync(this.file(id))) throw new Error(`plano ${id} já existe`);
      this.write(plan);
      return plan;
    });
  }

  show(id: string): Plan {
    const path = this.file(id);
    if (!existsSync(path)) throw new Error(`plano ${id} não existe`);
    const plan = JSON.parse(readFileSync(path, "utf8")) as Plan;
    for (const item of plan.items) {
      item.depends_on ??= [];
      item.blocked_by ??= null;
      item.stage ??= inferStage(item);
      item.delegate ??= null;
      item.error ??= null;
      item.delivery ??= null;
      item.scope ??= null;
      item.tracker_close ??= null;
      item.worker_cleaned_at ??= null;
      item.cleanup_note ??= null;
      plan.auto_merge ??= false;
    }
    plan.state ??= "draft";
    return plan;
  }

  list(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .sort();
  }

  ready(plan: Plan): PlanItem[] {
    return readyItems(plan);
  }
  act(
    planId: string,
    action: PlanAction,
    autoMerge?: boolean,
    maxRisk?: string,
    operations?: PlanOperations,
    authorization?: PlanAuthorizationGrant,
  ): Plan {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      plan.state = nextState(plan.state, action);
      if (action === "approve") {
        if (autoMerge !== undefined) plan.auto_merge = autoMerge;
        if (operations !== undefined) applyOperations(plan, operations);
        if (maxRisk !== undefined) {
          if (!(RISK_LEVELS as readonly string[]).includes(maxRisk)) throw new Error(`max_risk inválido: ${maxRisk}`);
          plan.max_risk = maxRisk as (typeof RISK_LEVELS)[number];
        }
        if (authorization !== undefined) applyAuthorization(plan, authorization);
      }
      this.write(plan);
      return plan;
    });
  }
  complete(planId: string): Plan {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      if (!isComplete(plan)) return plan;
      plan.state = "completed";
      this.write(plan);
      return plan;
    });
  }

  // keep: true só na transição para concluído; varreduras seguintes do mesmo plano devolvem false, então o aviso sai uma vez.
  completedNow(planId: string): boolean {
    if (this.show(planId).state === "completed") return false;
    return this.complete(planId).state === "completed";
  }

  update(planId: string, itemId: string, fields: { status?: ItemStatus; task_id?: string; pr?: string }): PlanItem {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      const item = this.itemOf(plan, itemId);
      validateUpdateFields(fields);
      if (fields.task_id !== undefined) assignItemTaskId(item, fields.task_id);
      if (fields.status !== undefined) {
        item.status = fields.status;
        if (fields.status !== "blocked" && fields.status !== "blocked_by_dependency") clearBlockFields(item);
      }
      if (fields.pr !== undefined) item.pr = fields.pr;
      item.stage = inferStage(item);
      item.updated_at = this.now();
      this.write(plan);
      return item;
    });
  }

  reserve(planId: string, itemId: string): PlanItem {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      const item = this.itemOf(plan, itemId);
      if (item.status !== "pending" || item.delegate === null)
        throw new Error(`item ${itemId} não está disponível para reserva`);
      const attempt = (item.launch_attempt ?? 0) + 1;
      item.launch_attempt = attempt;
      item.launch_key = makeLaunchKey(planId, itemId, attempt);
      item.status = "in_progress";
      item.stage = "reserved";
      item.updated_at = this.now();
      this.write(plan);
      return item;
    });
  }

  recordDelivery(ev: DeliveryEvent): void {
    for (const planId of this.list()) {
      this.mutate(planId, () => {
        const plan = this.show(planId);
        const changed = plan.items
          .filter((item) => item.task_id === ev.task_id)
          .map((item) => this.applyDelivery(item, ev))
          .some((c) => c);
        if (changed) this.write(plan);
      });
    }
  }

  private applyDelivery(item: PlanItem, ev: DeliveryEvent): boolean {
    const next = deliveryOf(item, ev);
    const promote = ev.name === "pr_open" && item.status === "in_progress";
    if (ev.name === "pr_open" && !promote && item.delivery !== null) return false;
    if (!promote && JSON.stringify(item.delivery) === JSON.stringify(next)) return false;
    if (promote) item.status = "pr_open";
    if (ev.name === "pr_open" && ev.pr !== undefined) item.pr = ev.pr;
    item.delivery = next;
    item.updated_at = this.now();
    return true;
  }

  pausedFor(taskId: string): boolean {
    return this.list().some((planId) => {
      const plan = this.show(planId);
      return (plan.state === "paused" || plan.state === "cancelled") && plan.items.some((i) => i.task_id === taskId);
    });
  }

  launched(planId: string, itemId: string, taskId: string): PlanItem {
    return this.update(planId, itemId, { status: "in_progress", task_id: taskId });
  }

  // keep: só item ativo (in_progress ou pr_open) com tarefa associada entra na revisão; o parecer vincula entrega e head (#309).
  requestScope(planId: string, itemId: string, binding?: ScopeBinding): PlanItem {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      const item = this.itemOf(plan, itemId);
      if ((item.status !== "in_progress" && item.status !== "pr_open") || item.task_id === null)
        throw new Error(`item ${itemId} não está em execução com tarefa; não há o que revisar`);
      item.scope = {
        verdict: "pending",
        reason: null,
        requested_at: this.now(),
        ...(binding ? { task_id: binding.task_id ?? item.task_id } : {}),
        ...(binding?.artifact !== undefined ? { artifact: binding.artifact } : {}),
        ...(binding?.head_sha !== undefined ? { head_sha: binding.head_sha } : {}),
        ...(binding?.docs_fingerprint !== undefined ? { docs_fingerprint: binding.docs_fingerprint } : {}),
      };
      item.stage = "verified";
      item.updated_at = this.now();
      this.write(plan);
      return item;
    });
  }

  planItemsForTask(taskId: string): { plan: string; item: PlanItem }[] {
    const hits: { plan: string; item: PlanItem }[] = [];
    for (const planId of this.list()) {
      for (const item of this.show(planId).items) {
        if (item.task_id === taskId && (item.status === "in_progress" || item.status === "pr_open")) {
          hits.push({ plan: planId, item });
        }
      }
    }
    return hits;
  }

  inProgressFor(taskId: string): { plan: string; item: PlanItem }[] {
    return this.planItemsForTask(taskId).filter(({ item }) => item.status === "in_progress");
  }

  recordScope(
    taskId: string,
    verdict: ScopeVerdict,
    reason: string,
    remediation?: string | null,
  ): { plan: string; item: string }[] {
    const touched: { plan: string; item: string }[] = [];
    for (const { plan, item } of this.planItemsForTask(taskId)) {
      const found = this.mutate(plan, () => {
        const p = this.show(plan);
        const target = p.items.find((i) => i.id === item.id);
        // keep: o scope vem do plano lido dentro do lock; usar o snapshot de antes faria um escopo concorrente ser sobrescrito.
        const pending = target?.scope;
        if (!target || pending?.verdict !== "pending") return false;
        target.scope = {
          ...pending,
          verdict,
          reason,
          requested_at: pending.requested_at,
          ...(remediation ? { remediation } : {}),
        };
        target.stage = "reviewed";
        target.updated_at = this.now();
        this.write(p);
        return true;
      });
      if (found) touched.push({ plan, item: item.id });
    }
    return touched;
  }

  recordTrackerClose(planId: string, itemId: string, record: ItemTrackerClose): PlanItem {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      const item = this.itemOf(plan, itemId);
      item.tracker_close = record;
      item.updated_at = this.now();
      this.write(plan);
      return item;
    });
  }

  recordWorkerCleanup(planId: string, itemId: string, cleanedAt: string | null, note: string | null): PlanItem {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      const item = this.itemOf(plan, itemId);
      if ((item.worker_cleaned_at ?? null) === cleanedAt && (item.cleanup_note ?? null) === note) return item;
      item.worker_cleaned_at = cleanedAt;
      item.cleanup_note = note;
      item.updated_at = this.now();
      this.write(plan);
      return item;
    });
  }

  planForTask(taskId: string): Plan | null {
    for (const planId of this.list()) {
      const plan = this.show(planId);
      if (plan.items.some((item) => item.task_id === taskId)) return plan;
    }
    return null;
  }

  blocked(planId: string, itemId: string, error: string): PlanItem {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      const item = this.itemOf(plan, itemId);
      item.status = "blocked";
      item.stage = "blocked";
      item.blocked_by = null;
      item.error = error;
      item.updated_at = this.now();
      this.write(plan);
      return item;
    });
  }

  propagateBlocks(planId: string): { item: string; blocked_by: string | null }[] {
    return this.mutate(planId, () => {
      const plan = this.show(planId);
      const byId = new Map(plan.items.map((i) => [i.id, i]));
      const touched: { item: string; blocked_by: string | null }[] = [];
      for (const item of plan.items) {
        if (item.status !== "pending" && item.status !== "blocked_by_dependency") continue;
        const blocker = findRootBlocker(item, byId);
        if (blocker && (item.status !== "blocked_by_dependency" || item.blocked_by !== blocker)) {
          item.status = "blocked_by_dependency";
          item.stage = "blocked_by_dependency";
          item.blocked_by = blocker;
          item.error = `bloqueado por dependência ${blocker}`;
          item.updated_at = this.now();
          touched.push({ item: item.id, blocked_by: blocker });
        } else if (!blocker && item.status === "blocked_by_dependency") {
          item.status = "pending";
          item.stage = "pending";
          item.blocked_by = null;
          item.error = null;
          item.updated_at = this.now();
          touched.push({ item: item.id, blocked_by: null });
        }
      }
      if (touched.length > 0) this.write(plan);
      return touched;
    });
  }

  markTaskDone(taskId: string): { plan: string; item: string }[] {
    return this.transition(taskId, "in_progress", "done");
  }

  markMerged(taskId: string): { plan: string; item: string }[] {
    return this.transition(taskId, "*", "merged");
  }

  private transition(taskId: string, from: ItemStatus | "*", to: ItemStatus): { plan: string; item: string }[] {
    const touched: { plan: string; item: string }[] = [];
    for (const planId of this.list()) {
      try {
        const hit = this.mutate(planId, () => {
          const plan = this.show(planId);
          const found: { plan: string; item: string }[] = [];
          for (const item of plan.items) {
            const matches = item.task_id === taskId && (from === "*" ? item.status !== to : item.status === from);
            if (matches) {
              item.status = to;
              if (to !== "blocked" && to !== "blocked_by_dependency") clearBlockFields(item);
              item.stage = inferStage(item);
              item.updated_at = this.now();
              found.push({ plan: planId, item: item.id });
            }
          }
          if (found.length > 0) this.write(plan);
          return found;
        });
        touched.push(...hit);
      } catch {
        continue;
      }
    }
    return touched;
  }
}

// keep: operations.integrate do plano só restringe; auto_merge efetivo nunca passa do que o plano aprovou (issue #308).
export function effectiveAutoMerge(plan: Plan): boolean {
  assertPlanAuthorization(plan);
  return (
    plan.auto_merge &&
    plan.operations?.integrate !== false &&
    (!plan.authorization || plan.authorization.integration_platforms.includes("github_pr"))
  );
}

// keep: autorização do plano só cobre os itens aprovados; item fora da lista nasce sem autorização extra (issue #308).
export function delegateAuthority(plan: Plan, itemId: string): Record<string, boolean> {
  assertPlanAuthorization(plan);
  const ops = plan.operations;
  const covered = ops?.items === undefined || ops.items.includes(itemId);
  if (!covered) return { auto_merge: false, publish: false, integrate: false };
  return {
    auto_merge: effectiveAutoMerge(plan),
    ...(ops?.publish === undefined ? {} : { publish: ops.publish }),
    ...(plan.authorization
      ? {
          integrate:
            plan.operations?.integrate !== false &&
            plan.authorization.integration_platforms.includes(
              plan.items.find((item) => item.id === itemId)?.delegate?.mode === "direct-push"
                ? "direct_push"
                : "github_pr",
            ),
        }
      : ops?.integrate === undefined
        ? {}
        : { integrate: ops.integrate }),
  };
}

function dependencySummary(dep: PlanItem): string | null {
  if (dep.status !== "merged" && dep.status !== "done") return null;
  const artifact = dep.pr ?? dep.delivery?.head_sha ?? dep.task_id ?? dep.id;
  const scopeNote =
    dep.scope?.verdict === "aligned" && dep.scope.reason ? `; escopo: ${dep.scope.reason.slice(0, 120)}` : "";
  const trackerNote =
    dep.tracker_close?.target &&
    (dep.tracker_close.status === "closed" || dep.tracker_close.status === "already_closed")
      ? `; ticket: ${dep.tracker_close.target}`
      : "";
  return `Dependência ${dep.id} (${dep.title}) verificada: ${artifact}${scopeNote}${trackerNote}.`;
}

export function dependencyHandoffNotes(plan: Plan, item: PlanItem): string[] {
  const byId = new Map(plan.items.map((i) => [i.id, i]));
  return item.depends_on
    .map((depId) => byId.get(depId))
    .filter((dep): dep is PlanItem => dep !== undefined)
    .map(dependencySummary)
    .filter((line): line is string => line !== null);
}

export function effectiveRecoveryBudget(plan: Plan | null | undefined, fallback: number): number {
  if (!plan?.authorization) return fallback;
  assertPlanAuthorization(plan);
  return Math.min(plan.authorization.recovery_budget, fallback);
}
