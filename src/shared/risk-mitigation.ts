import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MergeRiskAssessment, RiskDimensionLevel, RiskDimensionName } from "./merge-risk.ts";
import { decideReviewRoute, type ReviewRoute, type RiskRouteDecision, type RiskRouteInput } from "./risk-merge-gate.ts";

type MitigationStrategy =
  "scope_split" | "dependency_discovery" | "simplify_state" | "concurrency_tests" | "reversible_design" | "cosmetic";

export interface MitigationAction {
  strategy: MitigationStrategy;
  target_dimension: RiskDimensionName;
  changes_code: boolean;
  verifiable: boolean;
  within_ticket_scope: boolean;
  description: string;
}

interface MitigationRoundRecord {
  round: number;
  target: string;
  strategy: MitigationStrategy;
  before_head_sha: string;
  after_head_sha: string;
  before_route: ReviewRoute;
  after_route: ReviewRoute;
  clamped: string[];
  cost_usd: number;
  recorded_at: string;
}

interface MitigationBudget {
  max_rounds: number;
  max_cost_usd: number;
}

interface MitigationRoundInput {
  enabled?: boolean;
  before_assessment: MergeRiskAssessment;
  before_route: RiskRouteDecision;
  action: MitigationAction;
  acting_worker_id: string;
  owner_worker_id: string;
  history: MitigationRoundRecord[];
  budget: MitigationBudget;
  round_cost_usd: number;
  next_assessment?: MergeRiskAssessment;
  authorization_allows_auto_merge: boolean;
  approval: RiskRouteInput["approval"];
  allow_monotone_downgrade?: boolean;
  now?: () => string;
}

type MitigationStatus =
  | "mitigated"
  | "stopped_disabled"
  | "rejected_cosmetic"
  | "blocked_ownership"
  | "escalated_human"
  | "stopped_budget"
  | "invalidated_sha"
  | "stopped_stagnation";

interface MitigationRoundResult {
  status: MitigationStatus;
  reason: string;
  clamped: string[];
  record: MitigationRoundRecord | null;
  decision: RiskRouteDecision;
}

const DIM_RANK: Record<RiskDimensionLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  unverified: 3,
};

const ROUTE_SEVERITY: Record<ReviewRoute, number> = {
  auto_merge_eligible: 0,
  human_pr_review: 1,
  human_spec_and_pr_review: 2,
  blocked_unverified: 3,
};

export function isRiskMitigationExperimentalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_ORCH_RISK_MITIGATION_EXPERIMENTAL === "1";
}

export function planRiskMitigations(
  assessment: MergeRiskAssessment,
  route: RiskRouteDecision,
  opts?: { within_ticket_scope?: boolean },
): MitigationAction[] {
  if (route.route === "auto_merge_eligible") return [];
  const inScope = opts?.within_ticket_scope ?? true;
  const actions: MitigationAction[] = [];
  const d = assessment.dimensions;
  if (d.blast_radius.level === "unverified") {
    actions.push({
      strategy: "dependency_discovery",
      target_dimension: "blast_radius",
      changes_code: false,
      verifiable: true,
      within_ticket_scope: inScope,
      description: "descobrir e evidenciar consumidores afetados sem alterar código",
    });
  } else if (d.blast_radius.level === "high" || d.blast_radius.level === "medium") {
    actions.push({
      strategy: "scope_split",
      target_dimension: "blast_radius",
      changes_code: true,
      verifiable: true,
      within_ticket_scope: inScope,
      description: "dividir alteração ampla em fatias independentes",
    });
  }
  if (d.behavioral_complexity.level !== "low") {
    actions.push({
      strategy: "simplify_state",
      target_dimension: "behavioral_complexity",
      changes_code: true,
      verifiable: true,
      within_ticket_scope: inScope,
      description: "simplificar fluxo de estado, travas ou transições",
    });
    actions.push({
      strategy: "concurrency_tests",
      target_dimension: "behavioral_complexity",
      changes_code: true,
      verifiable: true,
      within_ticket_scope: inScope,
      description: "adicionar testes determinísticos de concorrência para reduzir incerteza",
    });
  }
  if (d.potential_damage.level === "high" || d.potential_damage.level === "medium") {
    actions.push({
      strategy: "reversible_design",
      target_dimension: "potential_damage",
      changes_code: true,
      verifiable: true,
      within_ticket_scope: inScope,
      description: "tornar mudança reversível ou separar alteração destrutiva de migração",
    });
  }
  return actions;
}

export function enforceAntiDowngrade(
  before: MergeRiskAssessment,
  after: MergeRiskAssessment,
  action: MitigationAction,
): { assessment: MergeRiskAssessment; clamped: string[] } {
  const dims = { ...after.dimensions };
  const clamped: string[] = [];
  if (action.strategy === "concurrency_tests") {
    if (DIM_RANK[dims.potential_damage.level] < DIM_RANK[before.dimensions.potential_damage.level]) {
      dims.potential_damage = before.dimensions.potential_damage;
      clamped.push("potential_damage_not_downgradable_by_tests");
    }
    const priorComplex = before.dimensions.behavioral_complexity.level;
    if (priorComplex !== "unverified" && DIM_RANK[dims.behavioral_complexity.level] < DIM_RANK[priorComplex]) {
      dims.behavioral_complexity = before.dimensions.behavioral_complexity;
      clamped.push("behavioral_complexity_not_dropped_by_tests");
    }
  }
  if ((after.static_floor === "L3" || after.critical_triggers.length > 0) && dims.potential_damage.level !== "high") {
    dims.potential_damage = {
      ...dims.potential_damage,
      level: "high",
      justification: after.critical_triggers.join("; ") || "piso crítico L3 mantido",
    };
    clamped.push("l3_or_critical_trigger_floor");
  }
  return { assessment: { ...after, dimensions: dims }, clamped };
}

function precheckMitigation(input: MitigationRoundInput): MitigationRoundResult | null {
  const on = input.enabled ?? isRiskMitigationExperimentalEnabled();
  const stop = (status: MitigationStatus, reason: string): MitigationRoundResult => ({
    status,
    reason,
    clamped: [],
    record: null,
    decision: input.before_route,
  });
  if (!on) return stop("stopped_disabled", "loop de mitigação experimental desligado por padrão");
  if (!input.action.verifiable || input.action.strategy === "cosmetic") {
    return stop("rejected_cosmetic", "ação cosmética ou não verificável não mitiga risco");
  }
  if (input.action.changes_code && input.acting_worker_id !== input.owner_worker_id) {
    return stop("blocked_ownership", "apenas o worker dono da entrega pode alterar código na worktree");
  }
  if (!input.action.within_ticket_scope) {
    return stop("escalated_human", "mitigação fora do escopo do ticket requer decisão humana");
  }
  const spent = input.history.reduce((sum, r) => sum + r.cost_usd, 0);
  if (input.history.length >= input.budget.max_rounds || spent + input.round_cost_usd > input.budget.max_cost_usd) {
    return stop("stopped_budget", "orçamento de rodadas ou custo de mitigação atingido");
  }
  if (
    input.action.changes_code &&
    (!input.next_assessment || input.next_assessment.head_sha === input.before_assessment.head_sha)
  ) {
    return stop("invalidated_sha", "alteração de código exige nova avaliação sobre novo head_sha");
  }
  return null;
}

function hasRiskImprovement(
  before: MergeRiskAssessment,
  after: MergeRiskAssessment,
  beforeRoute: ReviewRoute,
  afterRoute: ReviewRoute,
): boolean {
  if (ROUTE_SEVERITY[afterRoute] < ROUTE_SEVERITY[beforeRoute]) return true;
  for (const key of ["blast_radius", "behavioral_complexity", "potential_damage"] as const) {
    if (DIM_RANK[after.dimensions[key].level] < DIM_RANK[before.dimensions[key].level]) return true;
  }
  return false;
}

export function evaluateMitigationRound(input: MitigationRoundInput): MitigationRoundResult {
  const blocked = precheckMitigation(input);
  if (blocked) return blocked;
  const candidate = input.next_assessment ?? input.before_assessment;
  const { assessment, clamped } = enforceAntiDowngrade(input.before_assessment, candidate, input.action);
  const rerouteAllowed =
    input.allow_monotone_downgrade === true ||
    (input.action.changes_code && assessment.head_sha !== input.before_assessment.head_sha && clamped.length === 0);
  const decision = decideReviewRoute({
    assessment: { status: "found", assessment },
    expected: {
      target: assessment.target,
      head_sha: assessment.head_sha,
      base_sha: assessment.base_sha,
      policy_version: assessment.policy_version,
      docs_fingerprint: assessment.docs_fingerprint,
    },
    authorization_allows_auto_merge: input.authorization_allows_auto_merge,
    approval: input.approval,
    prior_route: input.before_route.route,
    allow_monotone_downgrade: rerouteAllowed,
  });
  const record: MitigationRoundRecord = {
    round: input.history.length + 1,
    target: assessment.target,
    strategy: input.action.strategy,
    before_head_sha: input.before_assessment.head_sha,
    after_head_sha: assessment.head_sha,
    before_route: input.before_route.route,
    after_route: decision.route,
    clamped,
    cost_usd: input.round_cost_usd,
    recorded_at: (input.now ?? (() => new Date().toISOString()))(),
  };
  const improved = hasRiskImprovement(input.before_assessment, assessment, input.before_route.route, decision.route);
  return {
    status: improved ? "mitigated" : "stopped_stagnation",
    reason: improved ? `risco mitigado por ${input.action.strategy}` : "rodada sem redução verificável de risco",
    clamped,
    record,
    decision,
  };
}

export class RiskMitigationHistoryStore {
  constructor(private readonly dir: string) {}

  pathFor(target: string): string {
    const hash = createHash("sha256").update(target).digest("hex").slice(0, 24);
    return join(this.dir, `${hash}.jsonl`);
  }

  append(record: MitigationRoundRecord): void {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.pathFor(record.target), `${JSON.stringify(record)}\n`);
  }

  read(target: string): { status: "ok"; records: MitigationRoundRecord[] } | { status: "unreadable"; error: string } {
    const file = this.pathFor(target);
    if (!existsSync(file)) return { status: "ok", records: [] };
    try {
      const records = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as MitigationRoundRecord);
      return { status: "ok", records };
    } catch (err) {
      return { status: "unreadable", error: err instanceof Error ? err.message : String(err) };
    }
  }
}
