import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildStatus, compactStatus } from "../src/orchestrator/status.ts";
import type { TaskRecord } from "../src/shared/contract.ts";
import { decideIntegration, type IntegrationInput } from "../src/shared/merge-gate.ts";
import { defaultMergePolicy, type MergePolicy } from "../src/shared/merge-policy.ts";
import { riskAssessmentKey } from "../src/shared/merge-risk-store.ts";
import { assessMergeRisk, type MergeRiskAssessment } from "../src/shared/merge-risk.ts";
import {
  HumanApprovalStore,
  decideReviewRoute,
  isRiskGateExperimentalEnabled,
  type RiskRouteInput,
} from "../src/shared/risk-merge-gate.ts";

const TARGET = "github:MarcosPTProenca/pi-orchestrator#200";
const REPO = "MarcosPTProenca/pi-orchestrator";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE = "0".repeat(40);
const POLICY_VER = "v1-policy";
const DOCS_FP = "docs-fp-1";

async function lowAssessment(over: Partial<Parameters<typeof assessMergeRisk>[0]> = {}): Promise<MergeRiskAssessment> {
  return assessMergeRisk(
    {
      target: TARGET,
      mode: "direct-pr",
      head_sha: HEAD_A,
      base_sha: BASE,
      policy_version: POLICY_VER,
      docs_fingerprint: DOCS_FP,
      diff: [{ path: "docs/guide.md", kind: "modified", additions: 2, deletions: 1 }],
      diff_text: "+typo",
      external_consumers_observed: true,
      ...over,
    },
    { now: () => "2026-12-06T00:00:00.000Z" },
  );
}

function routeInput(assessment: MergeRiskAssessment, over: Partial<RiskRouteInput> = {}): RiskRouteInput {
  return {
    assessment: { status: "found", assessment },
    expected: {
      target: assessment.target,
      head_sha: assessment.head_sha,
      base_sha: assessment.base_sha,
      policy_version: assessment.policy_version,
      docs_fingerprint: assessment.docs_fingerprint,
    },
    authorization_allows_auto_merge: false,
    approval: { status: "missing" },
    ...over,
  };
}

function prGateInput(over: Partial<IntegrationInput> = {}): IntegrationInput {
  const pol: MergePolicy = {
    ...defaultMergePolicy(REPO, "t-338"),
    auto_merge: true,
    authorization: { granted_by: "user", ticket_id: "t-338" },
  };
  return {
    policy: pol,
    ticket: { id: "t-338", state: "done", branch: "feat/x", allowed_paths: ["docs/"] },
    pr: {
      repo: REPO,
      number: 200,
      state: "OPEN",
      is_draft: false,
      head_ref: "feat/x",
      head_sha: HEAD_A,
      base_ref: "master",
      mergeable: "MERGEABLE",
      merge_state_status: "CLEAN",
      auto_merge_enabled: false,
      linked_issue: 338,
      changed_files: 1,
      files: [{ path: "docs/guide.md", kind: "modified", additions: 2, deletions: 1 }],
      check_runs: [
        { name: "test", app_slug: "github-actions", head_sha: HEAD_A, status: "COMPLETED", conclusion: "SUCCESS" },
      ],
    },
    repo: { allow_auto_merge: true, default_branch: "master" },
    protection: { status: "protected", required_contexts: ["test"] },
    reviewer: null,
    review: {
      head_sha: HEAD_A,
      approved: true,
      assessment: {
        level: "L0",
        category: "docs",
        reason: "ok",
        confidence: "high",
        requires_human_judgment: false,
        scope_drift: false,
      },
    },
    expected_head_sha: HEAD_A,
    ...over,
  };
}

test("#338 Low só vira auto_merge_eligible; execução exige autorização explícita", async () => {
  const low = await lowAssessment();
  const withoutAuth = decideReviewRoute(routeInput(low, { authorization_allows_auto_merge: false }));
  assert.equal(withoutAuth.route, "auto_merge_eligible");
  assert.equal(withoutAuth.can_execute_auto_merge, false);

  const withAuth = decideReviewRoute(routeInput(low, { authorization_allows_auto_merge: true }));
  assert.equal(withAuth.route, "auto_merge_eligible");
  assert.equal(withAuth.can_execute_auto_merge, true);
});

test("#338 Medium exige human_pr_review e aceita aprovação vinculada ao mesmo SHA/política/docs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "risk-gate-med-"));
  try {
    const med = await lowAssessment({
      diff: [{ path: "src/shared/contract.ts", kind: "modified", additions: 5, deletions: 1 }],
      diff_text: "+export type X = string;",
    });
    const unapproved = decideReviewRoute(routeInput(med, { authorization_allows_auto_merge: true }));
    assert.equal(unapproved.route, "human_pr_review");
    assert.equal(unapproved.approval_satisfied, false);
    assert.equal(unapproved.can_execute_auto_merge, false);

    const store = new HumanApprovalStore(dir);
    const key = riskAssessmentKey(med);
    store.record({
      schema_version: 1,
      target: med.target,
      head_sha: med.head_sha,
      base_sha: med.base_sha,
      policy_version: med.policy_version,
      docs_fingerprint: med.docs_fingerprint,
      scope: "pr_only",
      approved_by: "marcos",
      approved_at: "2026-12-06T00:05:00.000Z",
    });

    const satisfied = decideReviewRoute(routeInput(med, { approval: store.read(key) }));
    assert.equal(satisfied.route, "human_pr_review");
    assert.equal(satisfied.approval_satisfied, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#338 High exige human_spec_and_pr_review, recusa pr_only e não aceita média ponderada", async () => {
  const dir = mkdtempSync(join(tmpdir(), "risk-gate-high-"));
  try {
    const authHigh = await lowAssessment({
      diff: [{ path: "src/auth/token.ts", kind: "modified", additions: 2, deletions: 1 }],
      diff_text: "+return allow();",
    });
    const store = new HumanApprovalStore(dir);
    const key = riskAssessmentKey(authHigh);
    store.record({
      schema_version: 1,
      target: authHigh.target,
      head_sha: authHigh.head_sha,
      base_sha: authHigh.base_sha,
      policy_version: authHigh.policy_version,
      docs_fingerprint: authHigh.docs_fingerprint,
      scope: "pr_only",
      approved_by: "marcos",
      approved_at: "2026-12-06T00:05:00.000Z",
    });

    const prOnlyRes = decideReviewRoute(routeInput(authHigh, { approval: store.read(key) }));
    assert.equal(prOnlyRes.route, "human_spec_and_pr_review");
    assert.equal(prOnlyRes.approval_satisfied, false);

    store.record({
      schema_version: 1,
      target: authHigh.target,
      head_sha: authHigh.head_sha,
      base_sha: authHigh.base_sha,
      policy_version: authHigh.policy_version,
      docs_fingerprint: authHigh.docs_fingerprint,
      scope: "spec_and_pr",
      approved_by: "marcos",
      approved_at: "2026-12-06T00:06:00.000Z",
    });
    const fullRes = decideReviewRoute(routeInput(authHigh, { approval: store.read(key) }));
    assert.equal(fullRes.route, "human_spec_and_pr_review");
    assert.equal(fullRes.approval_satisfied, true);

    const blastAndComplexityHigh = await lowAssessment();
    blastAndComplexityHigh.dimensions.blast_radius.level = "high";
    blastAndComplexityHigh.dimensions.behavioral_complexity.level = "high";
    const comboRes = decideReviewRoute(routeInput(blastAndComplexityHigh));
    assert.equal(comboRes.route, "human_spec_and_pr_review");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#338 falha fechado para blocked_unverified e invalida aprovação anterior ao mudar SHA/política", async () => {
  const dir = mkdtempSync(join(tmpdir(), "risk-gate-fail-"));
  try {
    const low = await lowAssessment();
    const unverified = await lowAssessment({ external_consumers_observed: false });

    assert.equal(
      decideReviewRoute({ ...routeInput(low), assessment: { status: "missing" } }).route,
      "blocked_unverified",
    );
    assert.equal(
      decideReviewRoute({ ...routeInput(low), assessment: { status: "unreadable", error: "JSON inválido" } }).route,
      "blocked_unverified",
    );
    assert.equal(
      decideReviewRoute(routeInput(low, { expected: { ...routeInput(low).expected, head_sha: HEAD_B } })).route,
      "blocked_unverified",
    );
    assert.equal(decideReviewRoute(routeInput(unverified)).route, "blocked_unverified");

    const store = new HumanApprovalStore(dir);
    const badKey = riskAssessmentKey({ ...low, head_sha: HEAD_B });
    writeFileSync(store.pathFor(badKey), "{corrupt");
    const unreadableApproval = store.read(badKey);
    assert.equal(unreadableApproval.status, "unreadable");
    assert.equal(decideReviewRoute(routeInput(low, { approval: unreadableApproval })).route, "blocked_unverified");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#338 monotonicidade impede rebaixamento silencioso após exigir revisão humana e marca early vs retrospective", async () => {
  const low = await lowAssessment();
  const kept = decideReviewRoute(routeInput(low, { prior_route: "human_spec_and_pr_review" }));
  assert.equal(kept.route, "human_spec_and_pr_review");

  const unlocked = decideReviewRoute(
    routeInput(low, {
      prior_route: "human_spec_and_pr_review",
      allow_monotone_downgrade: true,
      authorization_allows_auto_merge: true,
    }),
  );
  assert.equal(unlocked.route, "auto_merge_eligible");
  assert.equal(unlocked.can_execute_auto_merge, true);

  const high = await lowAssessment({
    diff: [{ path: "src/auth/token.ts", kind: "modified", additions: 2, deletions: 1 }],
    diff_text: "+allow()",
  });
  assert.equal(decideReviewRoute(routeInput(high, { assessed_stage: "early" })).high_risk_timing, "early");
  assert.equal(decideReviewRoute(routeInput(high, { assessed_stage: "post_diff" })).high_risk_timing, "retrospective");
});

test("#338 integração aditiva em merge-gate fica ligada por padrão e respeita kill-switch", async () => {
  assert.equal(isRiskGateExperimentalEnabled({}), true);
  assert.equal(isRiskGateExperimentalEnabled({ PI_ORCH_RISK_GATE_EXPERIMENTAL: "1" }), true);
  assert.equal(isRiskGateExperimentalEnabled({ PI_ORCH_RISK_GATE_EXPERIMENTAL: "0" }), false);

  const low = await lowAssessment();
  const unverified = await lowAssessment({ external_consumers_observed: false });
  const blockedDecision = decideReviewRoute(routeInput(unverified));
  const medium = await lowAssessment({
    diff: [{ path: "src/shared/contract.ts", kind: "modified", additions: 3, deletions: 1 }],
  });
  const humanDecision = decideReviewRoute(routeInput(medium));
  const okDecision = decideReviewRoute(routeInput(low, { authorization_allows_auto_merge: true }));

  const prev = process.env.PI_ORCH_RISK_GATE_EXPERIMENTAL;
  delete process.env.PI_ORCH_RISK_GATE_EXPERIMENTAL;
  try {
    const defaultBlocked = decideIntegration(prGateInput({ risk_gate: { decision: blockedDecision } }));
    assert.equal(defaultBlocked.decision, "blocked", "ligada por padrão bloqueia risco unverified");
    assert.equal(defaultBlocked.risk_route, "blocked_unverified");

    const disabledByOverride = decideIntegration(
      prGateInput({ risk_gate: { enabled: false, decision: blockedDecision } }),
    );
    assert.equal(disabledByOverride.decision, "merge_requested");
    assert.equal("risk_route" in disabledByOverride, false);

    process.env.PI_ORCH_RISK_GATE_EXPERIMENTAL = "0";
    const disabledByEnv = decideIntegration(prGateInput({ risk_gate: { decision: blockedDecision } }));
    assert.equal(disabledByEnv.decision, "merge_requested", "kill-switch 0 desliga o gate");
    assert.equal("risk_route" in disabledByEnv, false);
    delete process.env.PI_ORCH_RISK_GATE_EXPERIMENTAL;

    const gatedManual = decideIntegration(prGateInput({ risk_gate: { decision: humanDecision } }));
    assert.equal(gatedManual.decision, "manual_approval");
    assert.equal(gatedManual.risk_route, "human_pr_review");

    const gatedEligible = decideIntegration(prGateInput({ risk_gate: { decision: okDecision } }));
    assert.equal(gatedEligible.decision, "merge_requested");
    assert.equal(gatedEligible.risk_route, "auto_merge_eligible");
  } finally {
    if (prev !== undefined) process.env.PI_ORCH_RISK_GATE_EXPERIMENTAL = prev;
    else delete process.env.PI_ORCH_RISK_GATE_EXPERIMENTAL;
  }
});

test("#338 funciona em direct-push e report sem PR e aparece de forma concisa no orch_status", async () => {
  for (const mode of ["direct-pr", "direct-push", "report"] as const) {
    const assessment = await lowAssessment({ target: `${mode}:item-1`, mode });
    const decision = decideReviewRoute(routeInput(assessment, { authorization_allows_auto_merge: true }));
    assert.equal(decision.route, "auto_merge_eligible");
  }

  const now = Date.parse("2026-12-06T01:00:00.000Z");
  const baseTask = {
    project_path: "/repo",
    worker_id: "w-1",
    workspace_id: "",
    tab_id: "",
    terminal_id: "",
    error: null,
    last_report_key: null,
    notified: false,
    task_dir: "",
    brief_path: "",
    status: "done",
    role: "impl",
    project_id: "alpha",
    model: null,
    pane_id: "",
    question: null,
    deadline_at: null,
    verification: null,
    result: null,
    artifacts: [],
    created_at: "2026-12-06T00:00:00.000Z",
    updated_at: "2026-12-06T00:50:00.000Z",
  } as unknown as TaskRecord;

  const withRisk: TaskRecord = {
    ...baseTask,
    task_id: "t-risk",
    risk_route: {
      route: "human_spec_and_pr_review",
      high_risk_timing: "early",
      approval_satisfied: false,
      head_sha: HEAD_A,
    },
  };
  const withoutRisk: TaskRecord = { ...baseTask, task_id: "t-plain" };

  const status = buildStatus([withRisk, withoutRisk], now, {});
  const rows = status.flatMap((g) => g.tasks);
  assert.equal(rows.find((r) => r.task_id === "t-risk")?.risk_route?.route, "human_spec_and_pr_review");
  assert.equal("risk_route" in (rows.find((r) => r.task_id === "t-plain") ?? {}), false);

  const compact = compactStatus(status).flatMap((g) => g.tasks);
  assert.equal(compact.find((r) => r.task_id === "t-risk")?.risk_route?.high_risk_timing, "early");
  assert.equal("risk_route" in (compact.find((r) => r.task_id === "t-plain") ?? {}), false);
});
