import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assessMergeRisk, type MergeRiskAssessment } from "../src/shared/merge-risk.ts";
import { decideReviewRoute } from "../src/shared/risk-merge-gate.ts";
import {
  RiskMitigationHistoryStore,
  enforceAntiDowngrade,
  evaluateMitigationRound,
  isRiskMitigationExperimentalEnabled,
  planRiskMitigations,
  type MitigationAction,
} from "../src/shared/risk-mitigation.ts";

const SHA_1 = "1".repeat(40);
const SHA_2 = "2".repeat(40);
const BASE = "0".repeat(40);
const DOCS_FP = "docs-1";
const POLICY_VER = "v1-p";

async function makeAssessment(over: Partial<Parameters<typeof assessMergeRisk>[0]> = {}): Promise<MergeRiskAssessment> {
  return assessMergeRisk(
    {
      target: "direct-push:item-339",
      mode: "direct-push",
      head_sha: SHA_1,
      base_sha: BASE,
      policy_version: POLICY_VER,
      docs_fingerprint: DOCS_FP,
      diff: [{ path: "src/queue/lock.ts", kind: "modified", additions: 10, deletions: 2 }],
      diff_text: "+withMutex(key, () => retry());",
      external_consumers_observed: true,
      ...over,
    },
    { now: () => "2026-12-06T01:10:00.000Z" },
  );
}

function routeFor(a: MergeRiskAssessment) {
  return decideReviewRoute({
    assessment: { status: "found", assessment: a },
    expected: {
      target: a.target,
      head_sha: a.head_sha,
      base_sha: a.base_sha,
      policy_version: a.policy_version,
      docs_fingerprint: a.docs_fingerprint,
    },
    authorization_allows_auto_merge: false,
    approval: { status: "missing" },
  });
}

function runRound(
  before: MergeRiskAssessment,
  action: MitigationAction,
  over: Partial<Parameters<typeof evaluateMitigationRound>[0]> = {},
) {
  return evaluateMitigationRound({
    enabled: true,
    before_assessment: before,
    before_route: routeFor(before),
    action,
    acting_worker_id: "w-1",
    owner_worker_id: "w-1",
    history: [],
    budget: { max_rounds: 3, max_cost_usd: 5 },
    round_cost_usd: 0.2,
    authorization_allows_auto_merge: false,
    approval: { status: "missing" },
    now: () => "2026-12-06T01:12:00.000Z",
    ...over,
  });
}

test("#339 flag de mitigação vem ligada por padrão e respeita kill-switch", async () => {
  assert.equal(isRiskMitigationExperimentalEnabled({}), true);
  assert.equal(isRiskMitigationExperimentalEnabled({ PI_ORCH_RISK_MITIGATION_EXPERIMENTAL: "1" }), true);
  assert.equal(isRiskMitigationExperimentalEnabled({ PI_ORCH_RISK_MITIGATION_EXPERIMENTAL: "0" }), false);

  const prev = process.env.PI_ORCH_RISK_MITIGATION_EXPERIMENTAL;
  delete process.env.PI_ORCH_RISK_MITIGATION_EXPERIMENTAL;
  try {
    const before = await makeAssessment({ external_consumers_observed: false });
    const next = await makeAssessment({ head_sha: SHA_2 });
    const action = planRiskMitigations(before, routeFor(before))[0];

    const resOn = runRound(before, action, {
      enabled: undefined,
      next_assessment: next,
      authorization_allows_auto_merge: true,
    });
    assert.equal(resOn.status, "mitigated");

    const resOverrideOff = runRound(before, action, {
      enabled: false,
      next_assessment: next,
      authorization_allows_auto_merge: true,
    });
    assert.equal(resOverrideOff.status, "stopped_disabled");

    process.env.PI_ORCH_RISK_MITIGATION_EXPERIMENTAL = "0";
    const resEnvOff = runRound(before, action, {
      enabled: undefined,
      next_assessment: next,
      authorization_allows_auto_merge: true,
    });
    assert.equal(resEnvOff.status, "stopped_disabled");
  } finally {
    if (prev !== undefined) process.env.PI_ORCH_RISK_MITIGATION_EXPERIMENTAL = prev;
    else delete process.env.PI_ORCH_RISK_MITIGATION_EXPERIMENTAL;
  }
});

test("#339 planeja ações verificáveis por dimensão e rejeita mudança cosmética", async () => {
  const unverifiedBlast = await makeAssessment({ external_consumers_observed: false });
  const actionsUnverified = planRiskMitigations(unverifiedBlast, routeFor(unverifiedBlast));
  assert.ok(actionsUnverified.some((a) => a.strategy === "dependency_discovery" && !a.changes_code && a.verifiable));

  const authHigh = await makeAssessment({
    diff: [{ path: "src/auth/token.ts", kind: "modified", additions: 5, deletions: 1 }],
    diff_text: "+validateToken()",
  });
  const actionsAuth = planRiskMitigations(authHigh, routeFor(authHigh));
  assert.ok(actionsAuth.some((a) => a.strategy === "reversible_design" && a.changes_code && a.verifiable));
  assert.equal(
    actionsAuth.some((a) => a.strategy === "concurrency_tests" && a.target_dimension === "potential_damage"),
    false,
  );

  const rejected = runRound(authHigh, {
    strategy: "cosmetic",
    target_dimension: "potential_damage",
    changes_code: true,
    verifiable: false,
    within_ticket_scope: true,
    description: "renomear variáveis",
  });
  assert.equal(rejected.status, "rejected_cosmetic");
});

test("#339 anti-downgrade impede que testes reduzam potential_damage ou removam complexity ou ignorem L3", async () => {
  const before = await makeAssessment({
    diff: [
      { path: "src/auth/token.ts", kind: "modified", additions: 5, deletions: 1 },
      { path: "src/queue/lock.ts", kind: "modified", additions: 8, deletions: 2 },
    ],
    diff_text: "+withMutex(() => issueToken())",
  });
  const attemptedAfter = await makeAssessment({
    head_sha: SHA_2,
    diff: [{ path: "test/token-lock.test.ts", kind: "added", additions: 20, deletions: 0 }],
    diff_text: "+assert.ok(true)",
  });
  const testAction: MitigationAction = {
    strategy: "concurrency_tests",
    target_dimension: "behavioral_complexity",
    changes_code: true,
    verifiable: true,
    within_ticket_scope: true,
    description: "adicionar testes de concorrência",
  };

  const clamped = enforceAntiDowngrade(before, attemptedAfter, testAction);
  assert.equal(clamped.assessment.dimensions.potential_damage.level, "high");
  assert.equal(
    clamped.assessment.dimensions.behavioral_complexity.level,
    before.dimensions.behavioral_complexity.level,
  );
  assert.ok(clamped.clamped.length > 0);

  const round = runRound(before, testAction, { next_assessment: attemptedAfter });
  assert.equal(round.status, "stopped_stagnation");
  assert.equal(round.decision.route, "human_spec_and_pr_review");

  const l3Clamped = enforceAntiDowngrade(
    before,
    { ...attemptedAfter, static_floor: "L3", critical_triggers: ["src/auth/token.ts: auth"] },
    { ...testAction, strategy: "reversible_design" },
  );
  assert.equal(l3Clamped.assessment.dimensions.potential_damage.level, "high");
  assert.ok(l3Clamped.clamped.includes("l3_or_critical_trigger_floor"));
});

test("#339 exige novo head_sha em mudança de código, protege ownership do worker e escala fora do escopo", async () => {
  const before = await makeAssessment();
  const simplify: MitigationAction = {
    strategy: "simplify_state",
    target_dimension: "behavioral_complexity",
    changes_code: true,
    verifiable: true,
    within_ticket_scope: true,
    description: "remover mutex desnecessário",
  };

  const staleSha = runRound(before, simplify, {
    next_assessment: await makeAssessment({
      head_sha: SHA_1,
      diff: [{ path: "docs/simple.md", kind: "modified", additions: 1, deletions: 1 }],
      diff_text: "plain",
    }),
  });
  assert.equal(staleSha.status, "invalidated_sha");

  const nextSha = await makeAssessment({ head_sha: SHA_2 });
  assert.equal(
    runRound(before, simplify, { acting_worker_id: "w-other", next_assessment: nextSha }).status,
    "blocked_ownership",
  );
  assert.equal(
    runRound(before, { ...simplify, within_ticket_scope: false }, { next_assessment: nextSha }).status,
    "escalated_human",
  );

  const legitimateNext = await makeAssessment({
    head_sha: SHA_2,
    diff: [{ path: "docs/simple.md", kind: "modified", additions: 1, deletions: 1 }],
    diff_text: "+clean deterministic flow",
  });
  const staleApproval = {
    status: "found" as const,
    approval: {
      schema_version: 1 as const,
      target: before.target,
      head_sha: SHA_1,
      base_sha: BASE,
      policy_version: POLICY_VER,
      docs_fingerprint: DOCS_FP,
      scope: "pr_only" as const,
      approved_by: "marcos",
      approved_at: "2026-12-06T01:00:00.000Z",
    },
  };
  const validReduction = runRound(before, simplify, {
    next_assessment: legitimateNext,
    authorization_allows_auto_merge: true,
    approval: staleApproval,
  });
  assert.equal(validReduction.status, "mitigated");
  assert.equal(validReduction.decision.route, "auto_merge_eligible");

  const medNewSha = await makeAssessment({
    head_sha: SHA_2,
    diff: [{ path: "src/shared/contract.ts", kind: "modified", additions: 2, deletions: 1 }],
    diff_text: "+type Ok = number;",
  });
  const staleGate = decideReviewRoute({
    assessment: { status: "found", assessment: medNewSha },
    expected: {
      target: medNewSha.target,
      head_sha: medNewSha.head_sha,
      base_sha: medNewSha.base_sha,
      policy_version: medNewSha.policy_version,
      docs_fingerprint: medNewSha.docs_fingerprint,
    },
    authorization_allows_auto_merge: false,
    approval: staleApproval,
  });
  assert.equal(staleGate.route, "human_pr_review");
  assert.equal(staleGate.approval_satisfied, false);
});

test("#339 orçamento limitado, mitigação legítima, histórico append-only e report sem PR", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mitigation-hist-"));
  try {
    const store = new RiskMitigationHistoryStore(dir);
    const reportUnverified = await makeAssessment({
      target: "report:item-9",
      mode: "report",
      diff: [{ path: "docs/audit.md", kind: "added", additions: 5, deletions: 0 }],
      diff_text: "+audit summary",
      external_consumers_observed: false,
    });
    const reportVerified = await makeAssessment({
      target: "report:item-9",
      mode: "report",
      diff: [{ path: "docs/audit.md", kind: "added", additions: 5, deletions: 0 }],
      diff_text: "+audit summary",
      external_consumers_observed: true,
    });
    const discovery: MitigationAction = {
      strategy: "dependency_discovery",
      target_dimension: "blast_radius",
      changes_code: false,
      verifiable: true,
      within_ticket_scope: true,
      description: "mapear consumidores externos",
    };

    const okRound = runRound(reportUnverified, discovery, {
      budget: { max_rounds: 2, max_cost_usd: 1.0 },
      round_cost_usd: 0.4,
      next_assessment: reportVerified,
      authorization_allows_auto_merge: true,
    });
    assert.equal(okRound.status, "mitigated");
    assert.equal(okRound.decision.route, "auto_merge_eligible");
    assert.ok(okRound.record);
    store.append(okRound.record);

    const reopened = new RiskMitigationHistoryStore(dir).read("report:item-9");
    assert.equal(reopened.status, "ok");
    if (reopened.status === "ok") {
      assert.equal(reopened.records.length, 1);
      assert.equal(reopened.records[0].after_route, "auto_merge_eligible");
    }

    const overBudget = runRound(reportUnverified, discovery, {
      history: okRound.record ? [okRound.record] : [],
      budget: { max_rounds: 2, max_cost_usd: 0.5 },
      round_cost_usd: 0.3,
      next_assessment: reportVerified,
      authorization_allows_auto_merge: true,
    });
    assert.equal(overBudget.status, "stopped_budget");

    writeFileSync(store.pathFor("report:item-9"), "{invalid\n");
    const corrupt = store.read("report:item-9");
    assert.equal(corrupt.status, "unreadable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
