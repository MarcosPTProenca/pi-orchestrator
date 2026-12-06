import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approvePrDelivery } from "../src/orchestrator/delivery.ts";
import { PlanDagRunner } from "../src/orchestrator/plan-dag-runner.ts";
import { PlanFailureWatch } from "../src/orchestrator/plan-failures.ts";
import { PlanStore, type PlanDelegate } from "../src/orchestrator/plans.ts";
import { isScopeReviewCurrent, parseScopeVerdict, scopeReviewText, scopeStep } from "../src/orchestrator/scope.ts";
import type { TaskRecord } from "../src/shared/contract.ts";
import { evaluateUiDeliveryGate, hasUnreadableRequiredDoc, readDeliveryDocs } from "../src/shared/delivery-docs.ts";
import { IntegrationStore, type MergeGithub, type MergeSnapshot } from "../src/shared/merge-gate.ts";
import { defaultMergePolicy, type MergePolicyStore, type ReviewAssessment } from "../src/shared/merge-policy.ts";
import { Store } from "../src/shared/store.ts";
import { seedTaskRecord } from "./durable-fixtures.ts";

const SHA_1 = "a".repeat(40);
const SHA_2 = "b".repeat(40);
const PR_URL = "https://github.com/o/r/pull/91";
const DEL_PR: PlanDelegate = {
  project_path: "",
  request: "implementar feature",
  objective: "feature entregue",
  mode: "direct-pr",
};
const DEL_PUSH: PlanDelegate = {
  project_path: "",
  request: "publicar branch Azure",
  objective: "branch alinhada",
  mode: "direct-push",
};
const ASSESS: ReviewAssessment = {
  level: "L1",
  category: "local",
  reason: "ok",
  confidence: "high",
  requires_human_judgment: false,
  scope_drift: false,
};

function makePrSnapshot(
  headSha: string,
  files: { path: string; kind: "modified" | "added"; additions: number; deletions: number }[],
): MergeSnapshot {
  return {
    pr: {
      repo: "o/r",
      number: 91,
      state: "OPEN",
      is_draft: false,
      head_ref: "feat/x",
      head_sha: headSha,
      base_ref: "master",
      mergeable: "MERGEABLE",
      merge_state_status: "CLEAN",
      auto_merge_enabled: false,
      linked_issue: 309,
      changed_files: files.length,
      files,
      check_runs: [
        { name: "test", app_slug: "github-actions", head_sha: headSha, status: "COMPLETED", conclusion: "SUCCESS" },
      ],
    },
    repo: { allow_auto_merge: true, default_branch: "master" },
    protection: { status: "protected", required_contexts: ["test"] },
  };
}

function makePlanWithTask(dir: string, projectDir: string, mode: "direct-pr" | "direct-push") {
  const planStore = new PlanStore(join(dir, "plans"), () => "2026-12-05T00:00:00.000Z");
  const store = new Store(join(dir, "state.json"));
  const taskDir = join(dir, "tasks", "t-00000001");
  mkdirSync(taskDir, { recursive: true });
  const baseDel =
    mode === "direct-pr" ? { ...DEL_PR, project_path: projectDir } : { ...DEL_PUSH, project_path: projectDir };
  planStore.create("p1", "Plano 309", [
    { title: "A", delegate: baseDel },
    { title: "B", depends_on: ["1"], delegate: { ...baseDel, request: "passo dependente" } },
  ]);
  planStore.act("p1", "approve", true);
  planStore.reserve("p1", "1");
  planStore.launched("p1", "1", "t-00000001");
  seedTaskRecord(store, "t-00000001", taskDir, {
    project_path: projectDir,
    branch: "feat/x",
    mode,
    auto_merge: true,
    max_risk: "L1",
    verification: { verdict: "approved", reason: "evidência válida" },
  });
  return { planStore, store, taskDir, task: store.load().tasks["t-00000001"] };
}

test("#309 readDeliveryDocs lê VISION/PRODUCT/DESIGN, fingerprint ignora DESIGN em backend e detecta ilegível", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-309-"));
  try {
    const empty = readDeliveryDocs(dir, ["src/api/server.ts"]);
    assert.equal(empty.vision.status, "missing");
    assert.equal(empty.product.status, "missing");
    assert.equal(empty.ui_applicable, false);
    assert.equal(hasUnreadableRequiredDoc(empty), null);

    writeFileSync(join(dir, "VISION.md"), "# Visão\nFoco em entregas determinísticas.");
    writeFileSync(join(dir, "PRODUCT.md"), "# Produto\nCLI e extensão Pi.");
    writeFileSync(join(dir, "DESIGN.md"), "# Design v1\nTokens simples.");

    const backendA = readDeliveryDocs(dir, ["src/api/server.ts"]);
    writeFileSync(join(dir, "DESIGN.md"), "# Design v2\nMudou sem tocar UI.");
    const backendB = readDeliveryDocs(dir, ["src/api/server.ts"]);
    assert.equal(
      backendA.docs_fingerprint,
      backendB.docs_fingerprint,
      "DESIGN.md fora de UI não invalida parecer backend",
    );

    const uiBefore = readDeliveryDocs(dir, ["src/components/Panel.tsx"]);
    assert.equal(uiBefore.ui_applicable, true);
    writeFileSync(join(dir, "DESIGN.md"), "# Design v3\nNova paleta.");
    const uiAfter = readDeliveryDocs(dir, ["src/components/Panel.tsx"]);
    assert.notEqual(uiBefore.docs_fingerprint, uiAfter.docs_fingerprint, "DESIGN.md alterado invalida parecer UI");

    rmSync(join(dir, "DESIGN.md"), { recursive: true, force: true });
    // keep: diretório no lugar do arquivo força EISDIR em qualquer usuário/root sem depender de chmod.
    mkdirSync(join(dir, "DESIGN.md"));
    const unreadableBackend = readDeliveryDocs(dir, ["src/api/server.ts"]);
    assert.equal(hasUnreadableRequiredDoc(unreadableBackend), null);
    const unreadableUi = readDeliveryDocs(dir, ["src/components/Panel.tsx"]);
    assert.match(hasUnreadableRequiredDoc(unreadableUi) ?? "", /DESIGN\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#309 #229 evaluateUiDeliveryGate exige gate/evidência visual só em UI e dispensa screenshot no backend", () => {
  const dir = mkdtempSync(join(tmpdir(), "ui-gate-309-"));
  try {
    const docsBackend = readDeliveryDocs(dir, ["src/server/handler.ts"]);
    assert.equal(
      evaluateUiDeliveryGate({ uiPaths: docsBackend.ui_paths, docs: docsBackend, evidence: null }).status,
      "not_applicable",
    );

    const docsUi = readDeliveryDocs(dir, ["src/ui/Dashboard.tsx"]);
    assert.equal(
      evaluateUiDeliveryGate({ uiPaths: docsUi.ui_paths, docs: docsUi, evidence: null }).status,
      "unverified",
    );
    assert.equal(
      evaluateUiDeliveryGate({
        uiPaths: docsUi.ui_paths,
        docs: docsUi,
        evidence: { status: "failed", reason: "contraste insuficiente" },
      }).status,
      "rejected",
    );
    assert.equal(
      evaluateUiDeliveryGate({
        uiPaths: docsUi.ui_paths,
        docs: docsUi,
        evidence: { status: "passed", visual_evidence_required: true, visual_evidence: [] },
      }).status,
      "rejected",
    );
    assert.equal(
      evaluateUiDeliveryGate({
        uiPaths: docsUi.ui_paths,
        docs: docsUi,
        evidence: { status: "passed", visual_evidence_required: true, visual_evidence: ["shots/home.png"] },
      }).status,
      "passed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#309 novo push ou mudança de documento invalida parecer anterior e verification rejected bloqueia mesmo após aligned", () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-bind-309-"));
  try {
    const store = new PlanStore(dir, () => "2026-12-05T00:00:00.000Z");
    store.create("p1", "Plano", [{ title: "A", delegate: { ...DEL_PR, project_path: dir } }]);
    store.act("p1", "approve");
    store.launched("p1", "1", "t-00000001");
    store.requestScope("p1", "1", {
      task_id: "t-00000001",
      artifact: PR_URL,
      head_sha: SHA_1,
      docs_fingerprint: "doc-v1",
    });
    const parsed = parseScopeVerdict('{"verdict":"out_of_scope","reason":"fora","remediation":"remover rota extra"}');
    assert.equal(parsed.remediation, "remover rota extra");
    store.recordScope("t-00000001", "aligned", "tudo ok");

    const aligned = store.show("p1").items[0].scope!;
    assert.equal(
      isScopeReviewCurrent(aligned, {
        task_id: "t-00000001",
        artifact: PR_URL,
        head_sha: SHA_1,
        docs_fingerprint: "doc-v1",
      }),
      true,
    );
    assert.equal(
      isScopeReviewCurrent(aligned, {
        task_id: "t-00000001",
        artifact: PR_URL,
        head_sha: SHA_2,
        docs_fingerprint: "doc-v1",
      }),
      false,
    );
    assert.equal(
      scopeStep(
        aligned,
        { verdict: "approved", reason: "ok" },
        { task_id: "t-00000001", artifact: PR_URL, head_sha: SHA_2, docs_fingerprint: "doc-v1" },
      ).action,
      "request",
    );
    assert.equal(
      scopeStep(
        aligned,
        { verdict: "approved", reason: "ok" },
        { task_id: "t-00000001", artifact: PR_URL, head_sha: SHA_1, docs_fingerprint: "doc-v2" },
      ).action,
      "request",
    );
    assert.equal(scopeStep(aligned, { verdict: "rejected", reason: "teste falhou" }).action, "block");

    const docs = readDeliveryDocs(dir, ["src/ui/App.tsx"]);
    const promptText = scopeReviewText({
      taskId: "t-00000001",
      planId: "p1",
      itemId: "1",
      itemTitle: "A",
      projectLabel: "app",
      projectPath: dir,
      request: "req",
      objective: "obj",
      source: null,
      branch: "feat/x",
      artifacts: [PR_URL],
      vision: docs.vision,
      headSha: SHA_1,
      docs,
    });
    assert.match(promptText, new RegExp(SHA_1));
    assert.match(promptText, /DESIGN\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#309 direct-pr aprovado no CI mas out_of_scope é bloqueado antes do merge; novo head alinhado libera merge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-unified-309-"));
  const proj = join(dir, "proj");
  mkdirSync(join(proj, ".git"), { recursive: true });
  writeFileSync(join(proj, "VISION.md"), "# Visão\nSem dependências novas.");
  try {
    const { planStore, store } = makePlanWithTask(dir, proj, "direct-pr");
    planStore.recordDelivery({ name: "pr_open", task_id: "t-00000001", pr: PR_URL, head_sha: SHA_1 });
    writeFileSync(
      join(dir, "tasks", "t-00000001", "implementation-plan.json"),
      JSON.stringify({ task_id: "t-00000001", steps: [{ id: "1", files: ["src/a.ts"] }] }),
    );
    const task = store.load().tasks["t-00000001"];
    const merges: string[][] = [];
    let currentSha = SHA_1;
    const github: MergeGithub = {
      snapshot: () =>
        Promise.resolve(
          makePrSnapshot(currentSha, [{ path: "src/a.ts", kind: "modified", additions: 5, deletions: 1 }]),
        ),
      merge: (args) => {
        merges.push(args);
        return Promise.resolve("merged");
      },
    };
    const policyStore = {
      load: () => ({ ...defaultMergePolicy("o/r"), auto_merge: true }),
      save: (p: unknown) => p,
    } as unknown as MergePolicyStore;
    const integrations = new IntegrationStore(join(dir, "integration"));
    const scopeRequests: { headSha: string | null }[] = [];
    const blocks: string[] = [];

    const runApprove = (t: TaskRecord, head: string) =>
      approvePrDelivery(
        {
          task: t,
          source: PR_URL,
          pr: { owner: "o", name: "r", number: 91 },
          head,
          assessment: ASSESS,
          policyStore,
          integrations,
          planStore,
          github,
          reviewNoticed: new Set(),
        },
        {
          requestScope: (planId, item, binding) => {
            planStore.requestScope(planId, item.id, binding);
            scopeRequests.push({ headSha: binding.head_sha ?? null });
          },
          onBlocked: (planId, item, reason) => {
            planStore.blocked(planId, item.id, reason);
            planStore.propagateBlocks(planId);
            blocks.push(reason);
          },
          onMergeEligible: () => undefined,
          askWorkerToFixMerge: () => Promise.resolve(false),
          emitReviewApproved: () => undefined,
        },
      );

    await runApprove(task, SHA_1);
    assert.equal(merges.length, 0, "não integra antes do parecer de escopo");
    assert.equal(scopeRequests.length, 1);
    assert.equal(planStore.show("p1").items[0].scope?.verdict, "pending");

    planStore.recordScope("t-00000001", "out_of_scope", "trouxe escopo extra", "remover arquivo extra");
    await runApprove(task, SHA_1);
    assert.equal(merges.length, 0, "out_of_scope bloqueia merge mesmo com CI e review verdes");
    assert.equal(planStore.show("p1").items[0].status, "blocked");
    assert.equal(planStore.show("p1").items[1].status, "blocked_by_dependency");
    assert.match(blocks[0], /remover arquivo extra/);

    planStore.update("p1", "1", { status: "pr_open" });
    planStore.propagateBlocks("p1");
    currentSha = SHA_2;
    await runApprove(task, SHA_2);
    assert.equal(merges.length, 0);
    assert.equal(scopeRequests.length, 2, "novo SHA pede nova revisão");

    planStore.recordScope("t-00000001", "aligned", "alinhado à visão e spec");
    await runApprove(task, SHA_2);
    assert.equal(merges.length, 1, "SHA alinhado libera o merge");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#309 direct-pr com arquivo de interface e ui-gate reprovado bloqueia antes de pedir merge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-ui-block-309-"));
  const proj = join(dir, "proj");
  mkdirSync(join(proj, ".git"), { recursive: true });
  writeFileSync(join(proj, "VISION.md"), "# Visão\nUI acessível.");
  writeFileSync(join(proj, "DESIGN.md"), "# Design\nContraste AA.");
  try {
    const { planStore, store, taskDir } = makePlanWithTask(dir, proj, "direct-pr");
    planStore.recordDelivery({ name: "pr_open", task_id: "t-00000001", pr: PR_URL, head_sha: SHA_1 });
    writeFileSync(
      join(taskDir, "ui-gate.json"),
      JSON.stringify({ status: "failed", reason: "contraste abaixo do mínimo" }),
    );
    const task = store.load().tasks["t-00000001"];
    const merges: string[][] = [];
    const blocks: string[] = [];
    const docs = readDeliveryDocs(proj, ["src/ui/Button.tsx"]);
    planStore.requestScope("p1", "1", {
      task_id: "t-00000001",
      artifact: PR_URL,
      head_sha: SHA_1,
      docs_fingerprint: docs.docs_fingerprint,
    });
    planStore.recordScope("t-00000001", "aligned", "escopo ok");

    await approvePrDelivery(
      {
        task,
        source: PR_URL,
        pr: { owner: "o", name: "r", number: 91 },
        head: SHA_1,
        assessment: ASSESS,
        policyStore: {
          load: () => ({ ...defaultMergePolicy("o/r"), auto_merge: true }),
          save: (p: unknown) => p,
        } as unknown as MergePolicyStore,
        integrations: new IntegrationStore(join(dir, "integration")),
        planStore,
        github: {
          snapshot: () =>
            Promise.resolve(
              makePrSnapshot(SHA_1, [{ path: "src/ui/Button.tsx", kind: "modified", additions: 8, deletions: 2 }]),
            ),
          merge: (args) => {
            merges.push(args);
            return Promise.resolve("ok");
          },
        },
        reviewNoticed: new Set(),
      },
      {
        requestScope: () => undefined,
        onBlocked: (planId, item, reason) => {
          planStore.blocked(planId, item.id, reason);
          blocks.push(reason);
        },
        onMergeEligible: () => undefined,
        askWorkerToFixMerge: () => Promise.resolve(false),
        emitReviewApproved: () => undefined,
      },
    );

    assert.equal(merges.length, 0);
    assert.match(blocks[0] ?? "", /contraste abaixo do mínimo/);
    assert.equal(planStore.show("p1").items[0].status, "blocked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDirectPushRunner(dir: string, planStore: PlanStore, store: Store, onScope: (head: string | null) => void) {
  const events: { kind: string; content: string }[] = [];
  const runner = new PlanDagRunner({
    planStore,
    planFailures: new PlanFailureWatch(),
    maxActive: 4,
    orphanLaunchMs: 120_000,
    ownsProject: () => true,
    ownsTask: () => true,
    activeCount: () => 0,
    ownedTasks: () => Object.values(store.load().tasks),
    getTask: (id) => store.load().tasks[id],
    delegate: (input) => {
      const id = "t-00000002";
      seedTaskRecord(store, id, join(dir, "tasks", id), { project_path: input.project_path, mode: input.mode });
      return Promise.resolve(store.load().tasks[id]);
    },
    prUrlOf: () => null,
    reconcilePrTarget: () => null,
    isPrCheckFresh: () => false,
    markPrChecked: () => undefined,
    isPrMerged: () => Promise.resolve(false),
    requestScopeReview: (_t, planId, item, binding) => {
      planStore.requestScope(planId, item.id, binding);
      onScope(binding?.head_sha ?? null);
    },
    visionNote: () => "",
    onEvent: (kind, content) => events.push({ kind, content }),
    onPlanFailure: (f) => {
      throw new Error(f.error);
    },
  });
  return { runner, events };
}

function setupPushPlan(prefix: string, setupVision: (proj: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const proj = join(dir, "proj");
  mkdirSync(join(proj, ".git"), { recursive: true });
  setupVision(proj);
  const { planStore, store, taskDir } = makePlanWithTask(dir, proj, "direct-push");
  writeFileSync(
    join(taskDir, "publish-state.json"),
    JSON.stringify({ branch: "feat/azure-x", pushed_sha: SHA_1, pr_url: null }),
  );
  store.mutate((s) => {
    s.tasks["t-00000001"].status = "done";
  });
  return { dir, proj, planStore, store, taskDir };
}

test("#309 direct-push Azure valida SHA remoto, documentos e invalida parecer após novo push no PlanDagRunner", async () => {
  const { dir, planStore, store, taskDir } = setupPushPlan("push-dag-309-", (proj) =>
    writeFileSync(join(proj, "VISION.md"), "# Visão v1\nBranch Azure verificada."),
  );
  try {
    const scopeRequests: { head: string | null }[] = [];
    const { runner, events } = makeDirectPushRunner(dir, planStore, store, (head) => scopeRequests.push({ head }));

    await runner.reconcilePlans();
    assert.equal(scopeRequests.length, 1);
    assert.equal(scopeRequests[0].head, SHA_1);

    planStore.recordScope("t-00000001", "aligned", "branch ok");
    writeFileSync(
      join(taskDir, "publish-state.json"),
      JSON.stringify({ branch: "feat/azure-x", pushed_sha: SHA_2, pr_url: null }),
    );
    await runner.reconcilePlans();
    assert.equal(scopeRequests.length, 2, "push novo no SHA invalida parecer anterior");
    assert.equal(scopeRequests[1].head, SHA_2);
    assert.equal(planStore.show("p1").items[1].status, "pending");

    planStore.recordScope("t-00000001", "aligned", "novo SHA ok");
    await runner.reconcilePlans();
    assert.equal(planStore.show("p1").items[0].status, "done");
    assert.equal(planStore.show("p1").items[1].status, "in_progress");
    assert.ok(events.some((e) => e.kind === "plan-transition"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#309 VISION.md ilegível bloqueia avanço como unverified em direct-push sem chamar dependentes", async () => {
  // keep: diretório no lugar do arquivo força EISDIR ao tentar ler VISION.md.
  const { dir, planStore, store } = setupPushPlan("unreadable-vision-309-", (proj) =>
    mkdirSync(join(proj, "VISION.md")),
  );
  try {
    const { runner, events } = makeDirectPushRunner(dir, planStore, store, () => {
      throw new Error("documento obrigatório ilegível deve falhar fechado antes da revisão");
    });
    await runner.reconcilePlans();
    const after = planStore.show("p1");
    assert.equal(after.items[0].status, "blocked");
    assert.match(after.items[0].error ?? "", /unverified.*VISION\.md/);
    assert.equal(after.items[1].status, "blocked_by_dependency");
    assert.ok(events.some((e) => e.kind === "scope-blocked"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
