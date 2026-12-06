import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { riskAssessmentKey } from "./merge-risk-store.ts";
import type { MergeRiskAssessment } from "./merge-risk.ts";

export type ReviewRoute = "auto_merge_eligible" | "human_pr_review" | "human_spec_and_pr_review" | "blocked_unverified";

type ApprovalScope = "pr_only" | "spec_and_pr";

interface HumanApprovalRecord {
  schema_version: 1;
  target: string;
  head_sha: string;
  base_sha: string;
  policy_version: string;
  docs_fingerprint: string;
  scope: ApprovalScope;
  approved_by: string;
  approved_at: string;
}

type HumanApprovalReadResult =
  { status: "found"; approval: HumanApprovalRecord } | { status: "missing" } | { status: "unreadable"; error: string };

interface ExpectedRiskBinding {
  target: string;
  head_sha: string;
  base_sha: string;
  policy_version: string;
  docs_fingerprint: string;
}

export interface RiskRouteDecision {
  route: ReviewRoute;
  can_execute_auto_merge: boolean;
  approval_satisfied: boolean;
  high_risk_timing: "early" | "retrospective" | null;
  reasons: string[];
}

export interface RiskRouteInput {
  assessment:
    | { status: "found"; assessment: MergeRiskAssessment }
    | { status: "missing" }
    | { status: "unreadable"; error: string };
  expected: ExpectedRiskBinding;
  authorization_allows_auto_merge: boolean;
  approval: HumanApprovalReadResult;
  prior_route?: ReviewRoute;
  allow_monotone_downgrade?: boolean;
  assessed_stage?: "early" | "post_diff";
}

export interface TaskRiskRouteSummary {
  route: ReviewRoute;
  high_risk_timing: "early" | "retrospective" | null;
  approval_satisfied: boolean;
  head_sha: string;
}

const ROUTE_RANK: Record<Exclude<ReviewRoute, "blocked_unverified">, number> = {
  auto_merge_eligible: 0,
  human_pr_review: 1,
  human_spec_and_pr_review: 2,
};

export function isRiskGateExperimentalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_ORCH_RISK_GATE_EXPERIMENTAL !== "0";
}

function bindingMatches(
  a: Pick<ExpectedRiskBinding, "target" | "head_sha" | "base_sha" | "policy_version" | "docs_fingerprint">,
  b: ExpectedRiskBinding,
): boolean {
  return (
    a.target === b.target &&
    a.head_sha === b.head_sha &&
    a.base_sha === b.base_sha &&
    a.policy_version === b.policy_version &&
    a.docs_fingerprint === b.docs_fingerprint
  );
}

function unverifiedReason(input: RiskRouteInput): string | null {
  if (input.approval.status === "unreadable") return `aprovação humana ilegível: ${input.approval.error}`;
  if (input.assessment.status === "missing") return "avaliação de risco ausente";
  if (input.assessment.status === "unreadable") return `avaliação de risco ilegível: ${input.assessment.error}`;
  const a = input.assessment.assessment;
  if (a.truncated) return "diff truncado torna risco não verificado";
  if (!bindingMatches(a, input.expected)) return "avaliação obsoleta para alvo, SHA, política ou docs atuais";
  const d = a.dimensions;
  if (
    d.blast_radius.level === "unverified" ||
    d.behavioral_complexity.level === "unverified" ||
    d.potential_damage.level === "unverified"
  ) {
    return "uma ou mais dimensões de risco estão unverified";
  }
  return null;
}

function baseRouteFor(a: MergeRiskAssessment): Exclude<ReviewRoute, "blocked_unverified"> {
  const d = a.dimensions;
  const bothNonDamageHigh = d.blast_radius.level === "high" && d.behavioral_complexity.level === "high";
  if (
    d.potential_damage.level === "high" ||
    a.critical_triggers.length > 0 ||
    a.static_floor === "L3" ||
    bothNonDamageHigh
  ) {
    return "human_spec_and_pr_review";
  }
  const anyNonLow =
    d.blast_radius.level !== "low" || d.behavioral_complexity.level !== "low" || d.potential_damage.level !== "low";
  if (anyNonLow || a.static_floor === "L2") return "human_pr_review";
  return "auto_merge_eligible";
}

function applyMonotonicity(
  route: Exclude<ReviewRoute, "blocked_unverified">,
  prior: ReviewRoute | undefined,
  allowDowngrade: boolean | undefined,
): { route: Exclude<ReviewRoute, "blocked_unverified">; preserved: boolean } {
  if (!prior || prior === "blocked_unverified" || allowDowngrade) return { route, preserved: false };
  if (ROUTE_RANK[prior] > ROUTE_RANK[route]) return { route: prior, preserved: true };
  return { route, preserved: false };
}

function approvalSatisfies(
  route: Exclude<ReviewRoute, "blocked_unverified">,
  approval: HumanApprovalReadResult,
  expected: ExpectedRiskBinding,
): boolean {
  if (route === "auto_merge_eligible") return true;
  if (approval.status !== "found") return false;
  if (!bindingMatches(approval.approval, expected)) return false;
  if (route === "human_spec_and_pr_review") return approval.approval.scope === "spec_and_pr";
  return approval.approval.scope === "pr_only" || approval.approval.scope === "spec_and_pr";
}

export function decideReviewRoute(input: RiskRouteInput): RiskRouteDecision {
  const blocked = unverifiedReason(input);
  if (blocked) {
    return {
      route: "blocked_unverified",
      can_execute_auto_merge: false,
      approval_satisfied: false,
      high_risk_timing: null,
      reasons: [blocked],
    };
  }
  const assessment = (input.assessment as { status: "found"; assessment: MergeRiskAssessment }).assessment;
  const rawRoute = baseRouteFor(assessment);
  const { route, preserved } = applyMonotonicity(rawRoute, input.prior_route, input.allow_monotone_downgrade);
  const approvalOk = approvalSatisfies(route, input.approval, input.expected);
  const timing =
    route === "human_spec_and_pr_review" ? (input.assessed_stage === "early" ? "early" : "retrospective") : null;
  const reasons: string[] = [];
  if (preserved) reasons.push(`rota anterior ${input.prior_route} mantida por monotonicidade`);
  if (route === "human_spec_and_pr_review" && !approvalOk) {
    reasons.push("alto risco exige aprovação humana explícita de spec e entrega");
  } else if (route === "human_pr_review" && !approvalOk) {
    reasons.push("risco médio exige aprovação humana da entrega");
  }
  return {
    route,
    can_execute_auto_merge: route === "auto_merge_eligible" && input.authorization_allows_auto_merge,
    approval_satisfied: approvalOk,
    high_risk_timing: timing,
    reasons,
  };
}

export class HumanApprovalStore {
  constructor(private readonly dir: string) {}

  pathFor(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  read(key: string): HumanApprovalReadResult {
    const file = this.pathFor(key);
    if (!existsSync(file)) return { status: "missing" };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as HumanApprovalRecord;
      if (
        parsed.schema_version !== 1 ||
        !parsed.target ||
        !parsed.head_sha ||
        !parsed.approved_by ||
        (parsed.scope !== "pr_only" && parsed.scope !== "spec_and_pr")
      ) {
        return { status: "unreadable", error: "formato inválido de aprovação humana" };
      }
      return { status: "found", approval: parsed };
    } catch (err) {
      return { status: "unreadable", error: err instanceof Error ? err.message : String(err) };
    }
  }

  record(approval: HumanApprovalRecord): string {
    if (
      approval.schema_version !== 1 ||
      !approval.approved_by.trim() ||
      Number.isNaN(Date.parse(approval.approved_at))
    ) {
      throw new Error("aprovação humana inválida");
    }
    const key = riskAssessmentKey(approval);
    const file = this.pathFor(key);
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(approval, null, 2)}\n`);
    renameSync(tmp, file);
    return key;
  }
}
