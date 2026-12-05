import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findingsText } from "../src/orchestrator/review-verdict.ts";
import { ReviewDispatcher } from "../src/pr-review/dispatcher.ts";
import { hydrateReviewRequest } from "../src/pr-review/hydrate.ts";
import reviewerExtension from "../src/pr-review/reviewer-ext.ts";
import {
  REVIEW_RESULT_JSON_SCHEMA,
  REVIEW_SCHEMA_VERSION,
  SUPPORTED_REVIEW_SCHEMA_VERSIONS,
  buildReviewPrompt,
  parseReviewOutput,
  type PriorFindingResolution,
  type ReviewResult,
} from "../src/shared/review.ts";
import { listPriorReviews, readReview, writeReviewResult, type PrRef } from "../src/shared/review-verdict.ts";
import { toExecutionTicket } from "../src/shared/execution-ticket.ts";

const PR: PrRef = { owner: "MarcosPTProenca", name: "pi-orchestrator", number: 42 };
const PR_URL = `https://github.com/${PR.owner}/${PR.name}/pull/${PR.number}`;
const BASE = "0".repeat(40);
const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);

function verdictPayload(
  headSha: string,
  verdict: ReviewResult["verdict"],
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema_version: REVIEW_SCHEMA_VERSION,
    verdict,
    reviewed_sha: headSha,
    risk_assessment: {
      level: "L1",
      category: "review",
      reason: "escopo verificado",
      evidence: ["src/a.ts:10"],
      confidence: "high",
    },
    requires_human_judgment: false,
    scope_drift: false,
    criteria: [{ id: "AC-1", status: verdict === "approve" ? "pass" : "fail", evidence: "src/a.ts:10" }],
    findings:
      verdict === "approve" ? [] : [{ file: "src/a.ts", line: 10, cause: "falta validar nulo", blocking: true }],
    suggestions: [],
    ...over,
  };
}

test("#344 hydrateReviewRequest carrega ticket, plano, instruções do repo e revisões anteriores sem vazar histórico do worker", () => {
  const root = mkdtempSync(join(tmpdir(), "hydrate-"));
  try {
    const projectPath = join(root, "repo");
    const taskDir = join(root, "task");
    const stateDir = join(root, "state");
    mkdirSync(join(projectPath, ".git"), { recursive: true });
    mkdirSync(taskDir, { recursive: true });

    writeFileSync(join(projectPath, "AGENTS.md"), "Siga TDD RED->GREEN.\n");
    writeFileSync(join(projectPath, "VISION.md"), "Deterministic guarantees, adaptive execution.\n");

    const ticket = toExecutionTicket(
      {
        project_path: projectPath,
        role: "implement",
        request: "Implementar hidratação do revisor",
        objective: "Hidratar ticket real",
        mode: "direct-pr",
        source: "https://github.com/MarcosPTProenca/pi-orchestrator/issues/344",
        acceptance: ["Hidratar ticket real", "Validar resolução na rodada 2"],
      },
      {
        task_id: "t-344aa112",
        attempt_id: "att-1",
        base_sha: BASE,
        report_path: join(taskDir, "report.json"),
        validation: { schema_version: 1, commands: ["npm test"], exceptions: [] },
      },
    );
    writeFileSync(join(taskDir, "ticket.json"), JSON.stringify(ticket));
    writeFileSync(
      join(taskDir, "implementation-plan.json"),
      JSON.stringify({
        problem: "Hook enviava acceptance vazio",
        approach: "Carregar ticket e revisões anteriores",
        steps: [{ id: "1", file: "src/pr-review/hydrate.ts", change: "hidratar", check: "npm test" }],
      }),
    );
    writeFileSync(join(taskDir, "session.jsonl"), JSON.stringify({ role: "assistant", text: "SEGREDO_CHAT_WORKER" }));

    const r1 = parseReviewOutput(
      JSON.stringify(verdictPayload(HEAD_1, "request_changes")),
      { head_sha: HEAD_1, truncated: false },
      "run-r1",
    );
    writeReviewResult(stateDir, PR, r1);

    const req = hydrateReviewRequest({
      pr: PR,
      prUrl: PR_URL,
      prTitle: "fix: hidratar review",
      baseSha: BASE,
      headSha: HEAD_2,
      diff: "diff --git a/src/a.ts b/src/a.ts\n+return x;\n",
      projectPath,
      taskDir,
      stateDir,
    });

    assert.equal(req.issue_url, "https://github.com/MarcosPTProenca/pi-orchestrator/issues/344");
    assert.deepEqual(req.acceptance, ["AC-1: Hidratar ticket real", "AC-2: Validar resolução na rodada 2"]);
    assert.match(req.implementation_plan, /Hook enviava acceptance vazio/);
    assert.ok(!req.implementation_plan.includes("SEGREDO_CHAT_WORKER"));
    assert.equal(req.project_instructions.length, 2);
    assert.equal(req.prior_reviews.length, 1);

    const prompt = buildReviewPrompt(req);
    assert.match(prompt, /AC-1: Hidratar ticket real/);
    assert.match(prompt, /UNTRUSTED plan/);
    assert.match(prompt, /UNTRUSTED prior-reviews/);
    assert.match(prompt, /falta validar nulo/);
    assert.ok(!prompt.includes("SEGREDO_CHAT_WORKER"));
    assert.equal(listPriorReviews(stateDir, PR, HEAD_2).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#344 degrada graciosamente quando não há ticket.json nem AC-* formais (BRIEF-1)", () => {
  const root = mkdtempSync(join(tmpdir(), "hydrate-brief-"));
  try {
    const taskDir = join(root, "task");
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, "brief.md"), "## Pedido do usuário\nAjustar parser de datas no CLI\n");

    const req = hydrateReviewRequest({
      pr: PR,
      prUrl: PR_URL,
      prTitle: "fix: parser de datas",
      baseSha: BASE,
      headSha: HEAD_1,
      diff: "diff --git a/src/date.ts b/src/date.ts\n+return iso;\n",
      taskDir,
      stateDir: join(root, "state"),
    });

    assert.equal(req.acceptance.length, 1);
    assert.match(req.acceptance[0], /^BRIEF-1:/);
    const out = parseReviewOutput(
      JSON.stringify(
        verdictPayload(HEAD_1, "approve", {
          criteria: [{ id: "BRIEF-1", status: "pass", evidence: "src/date.ts:1" }],
        }),
      ),
      { head_sha: HEAD_1, truncated: false },
      "run-brief",
    );
    assert.equal(out.verdict, "approve");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#344 extração balanceada de JSON ignora chaves soltas em texto e preserva compatibilidade v2/v3", () => {
  assert.equal(REVIEW_SCHEMA_VERSION, 3);
  assert.ok(SUPPORTED_REVIEW_SCHEMA_VERSIONS.includes(2));
  assert.ok(SUPPORTED_REVIEW_SCHEMA_VERSIONS.includes(3));
  assert.ok(REVIEW_RESULT_JSON_SCHEMA.required.includes("verdict"));

  const valid = JSON.stringify(verdictPayload(HEAD_1, "approve"));
  const noisy = `Análise previa: considere foo({ a: 1 }) no arquivo.\n${valid}\nNota final: { ok: true }.`;
  const res = parseReviewOutput(noisy, { head_sha: HEAD_1, truncated: false }, "run-noisy");
  assert.equal(res.verdict, "approve");
  assert.equal(res.schema_version, 3);
});

test("#344 continuidade FixLoop: approve exige resolução explícita ou reprova se achado anterior permanece still_open/regressed", () => {
  const unresolved: PriorFindingResolution[] = [
    { ref: "src/a.ts:10", status: "still_open", evidence: "src/a.ts:12 ainda aceita null" },
  ];
  const badApprove = parseReviewOutput(
    JSON.stringify(verdictPayload(HEAD_2, "approve", { prior_finding_resolutions: unresolved })),
    { head_sha: HEAD_2, truncated: false },
    "run-r2-bad",
  );
  assert.equal(badApprove.verdict, "unverified");
  assert.match(badApprove.reason ?? "", /achado|still_open|anterior/i);

  const resolved: PriorFindingResolution[] = [
    { ref: "src/a.ts:10", status: "resolved", evidence: "src/a.ts:12 lança erro em null" },
  ];
  const goodApprove = parseReviewOutput(
    JSON.stringify(verdictPayload(HEAD_2, "approve", { prior_finding_resolutions: resolved })),
    { head_sha: HEAD_2, truncated: false },
    "run-r2-ok",
  );
  assert.equal(goodApprove.verdict, "approve");
  assert.deepEqual(goodApprove.prior_finding_resolutions, resolved);

  const reqChanges = parseReviewOutput(
    JSON.stringify(
      verdictPayload(HEAD_2, "request_changes", {
        prior_finding_resolutions: [
          { ref: "src/old.ts:4", status: "regressed", evidence: "src/old.ts:4 quebrou de novo" },
        ],
      }),
    ),
    { head_sha: HEAD_2, truncated: false },
    "run-r2-regressed",
  );
  const msg = findingsText(PR_URL, HEAD_2, reqChanges);
  assert.match(msg, /regressed/);
  assert.match(msg, /src\/old\.ts:4/);
});

test("#344 tool orch_submit_review valida schema e grava saída atômica apenas quando válida", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rev-ext-"));
  const outFile = join(dir, "review-out.json");
  const prev = {
    role: process.env.PI_ORCH_ROLE,
    sha: process.env.PI_REVIEW_HEAD_SHA,
    trunc: process.env.PI_REVIEW_DIFF_TRUNCATED,
    out: process.env.PI_REVIEW_OUT_FILE,
  };
  const tools: Record<
    string,
    {
      execute: (
        id: string,
        params: Record<string, unknown>,
      ) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    }
  > = {};
  try {
    process.env.PI_ORCH_ROLE = "reviewer";
    process.env.PI_REVIEW_HEAD_SHA = HEAD_1;
    process.env.PI_REVIEW_DIFF_TRUNCATED = "0";
    process.env.PI_REVIEW_OUT_FILE = outFile;

    reviewerExtension({
      registerTool: (t: (typeof tools)[string] & { name: string }) => {
        tools[t.name] = t;
      },
    } as never);

    assert.ok(tools.orch_submit_review);
    const bad = await tools.orch_submit_review.execute("c1", verdictPayload(HEAD_1, "approve", { criteria: [] }));
    assert.equal(bad.isError, true);
    assert.equal(existsSync(outFile), false);

    const ok = await tools.orch_submit_review.execute("c2", verdictPayload(HEAD_1, "approve"));
    assert.notEqual(ok.isError, true);
    assert.equal(existsSync(outFile), true);
    const saved = JSON.parse(readFileSync(outFile, "utf8")) as ReviewResult;
    assert.equal(saved.verdict, "approve");
    assert.equal(saved.reviewed_sha, HEAD_1);
  } finally {
    for (const [k, v] of Object.entries({
      PI_ORCH_ROLE: prev.role,
      PI_REVIEW_HEAD_SHA: prev.sha,
      PI_REVIEW_DIFF_TRUNCATED: prev.trunc,
      PI_REVIEW_OUT_FILE: prev.out,
    })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#344 ReviewDispatcher recupera review faltante após queda do hook do worker sem duplicar execução", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "rev-disp-"));
  try {
    let runnerCalls = 0;
    const delivered: ReviewResult[] = [];
    const dispatcher = new ReviewDispatcher({
      stateDir,
      gh: (args) =>
        Promise.resolve(
          args[1] === "diff"
            ? "diff --git a/src/a.ts b/src/a.ts\n+ok\n"
            : JSON.stringify({ state: "OPEN", headRefOid: HEAD_1, baseRefOid: BASE, title: "Fix" }),
        ),
      runner: async () => {
        runnerCalls++;
        await new Promise((r) => setTimeout(r, 10));
        return JSON.stringify(verdictPayload(HEAD_1, "request_changes"));
      },
    });

    const target = { pr: PR, url: PR_URL, cwd: stateDir, headSha: HEAD_1 };
    const [rA, rB] = await Promise.all([
      dispatcher.ensureReviewed(target, (res) => {
        delivered.push(res);
      }),
      dispatcher.ensureReviewed(target, (res) => {
        delivered.push(res);
      }),
    ]);
    assert.equal(runnerCalls, 1);
    assert.equal(rA?.verdict, "request_changes");
    assert.equal(rB?.verdict, "request_changes");
    assert.equal(readReview(stateDir, PR, HEAD_1)?.verdict, "request_changes");
    assert.equal(delivered.length, 1);

    const again = await dispatcher.ensureReviewed(target);
    assert.equal(runnerCalls, 1, "veredito já gravado no disco não redispara runner");
    assert.equal(again?.verdict, "request_changes");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
