import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateDirectPushAuthorization, repoPolicyFor, ticketFacts } from "../src/orchestrator/delivery.ts";
import { defaultMergePolicy, evaluateMergeGate, type MergePolicyStore } from "../src/shared/merge-policy.ts";
import { parseExecutionTicket, toExecutionTicket } from "../src/shared/execution-ticket.ts";
import { makeHarness, readJson, reopenHarness, writeManifest, writeReport } from "./fakes.ts";
import { PlanStore, effectiveAutoMerge, delegateAuthority, launchable } from "../src/orchestrator/plans.ts";
import type { TaskRecord } from "../src/shared/contract.ts";

// keep: fixture mínimo da tarefa gravada pelo orquestrador; só os campos que ticketFacts lê.
function taskWith(taskDir: string, autoMerge: boolean | undefined): TaskRecord {
  return {
    task_id: "t-adulterada",
    project_id: "project",
    project_path: "/project",
    status: "done",
    task_dir: taskDir,
    branch: null,
    ...(autoMerge === undefined ? {} : { auto_merge: autoMerge }),
  } as unknown as TaskRecord;
}

test("worker que adultera ticket.json não ganha integração automática (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-tamper-"));
  try {
    // keep: o worker escreve auto_merge: true no ticket; o orquestrador gravou false na tarefa.
    writeFileSync(join(dir, "ticket.json"), JSON.stringify({ task_id: "t-adulterada", auto_merge: true }));
    const facts = ticketFacts(taskWith(dir, false));
    assert.notEqual(facts.auto_merge, true, "ticket.json adulterado não pode conceder auto_merge");
    assert.equal(facts.auto_merge, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sem autorização gravada pelo orquestrador, ticket.json não concede nada (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-tamper-"));
  try {
    writeFileSync(join(dir, "ticket.json"), JSON.stringify({ task_id: "t-adulterada", auto_merge: true }));
    assert.notEqual(ticketFacts(taskWith(dir, undefined)).auto_merge, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delegate grava auto_merge na tarefa do orquestrador, a fonte que o gate lê (issue #308)", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "a",
    request: "x",
    objective: "y",
    mode: "report",
    auto_merge: true,
  });
  assert.equal(h.orch.get(t.task_id).auto_merge, true);
});

test("approve com max_risk grava o teto no plano; valor inválido é recusado (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-plan-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-29T00:00:00.000Z");
    store.create("p1", "Plano", ["item A"], false);
    const approved = store.act("p1", "approve", true, "L1");
    assert.equal(approved.max_risk, "L1");
    store.create("p2", "Plano 2", ["item B"], false);
    assert.throws(() => store.act("p2", "approve", true, "L9"), /max_risk/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aprovação versionada persiste aprovador, conjunto de itens e permissões diferidas (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-versioned-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-30T00:00:00.000Z");
    store.create("p-versioned", "Plano", ["item A", "item B"], false);
    const items = store.show("p-versioned").items.map((item) => item.id);
    const approved = store.act("p-versioned", "approve", true, "L1", undefined, {
      policy_version: 1,
      approved_by: "marcos",
      approved_at: "2026-11-30T00:00:00.000Z",
      item_ids: items,
      close_ticket_on_verified_delivery: true,
      cleanup_workers: false,
      recovery_budget: 1,
      integration_platforms: ["github_pr"],
    });
    const reopened = new PlanStore(dir).show("p-versioned");
    assert.deepEqual(reopened.authorization, approved.authorization);
    assert.equal(reopened.authorization?.approved_by, "marcos");
    assert.deepEqual(reopened.authorization?.item_ids, items);
    assert.equal(reopened.authorization?.close_ticket_on_verified_delivery, true);
    assert.equal(reopened.authorization?.cleanup_workers, false);
    assert.equal(reopened.authorization?.recovery_budget, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery_budget versionado não supera o limite de relançamentos configurado (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-recovery-budget-"));
  try {
    const store = new PlanStore(dir);
    store.create("p-budget", "Plano", ["item A"], false);
    assert.throws(
      () =>
        store.act("p-budget", "approve", false, undefined, undefined, {
          policy_version: 1,
          approved_by: "marcos",
          approved_at: "2026-11-30T00:00:00.000Z",
          item_ids: ["1"],
          close_ticket_on_verified_delivery: false,
          cleanup_workers: false,
          recovery_budget: 3,
          integration_platforms: [],
        }),
      /recovery_budget/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("alterar itens após aprovação versionada invalida a autorização antes de lançar (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-stale-items-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-30T00:00:00.000Z");
    store.create("p-stale", "Plano", ["item A"], false);
    const approved = store.act("p-stale", "approve", false, undefined, undefined, {
      policy_version: 1,
      approved_by: "marcos",
      approved_at: "2026-11-30T00:00:00.000Z",
      item_ids: ["1"],
      close_ticket_on_verified_delivery: false,
      cleanup_workers: false,
      recovery_budget: 0,
      integration_platforms: [],
    });
    approved.items[0].title = "item alterado";
    assert.throws(() => launchable(approved), /authorization.*alterad/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mudar o teto ou a plataforma após aprovação invalida a política (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-policy-tamper-"));
  try {
    const store = new PlanStore(dir);
    store.create("p-tamper", "Plano", ["item A"], false);
    const plan = store.act(
      "p-tamper",
      "approve",
      true,
      "L1",
      { integrate: true },
      {
        policy_version: 1,
        approved_by: "marcos",
        approved_at: "2026-11-30T00:00:00.000Z",
        item_ids: ["1"],
        close_ticket_on_verified_delivery: false,
        cleanup_workers: false,
        recovery_budget: 0,
        integration_platforms: ["github_pr"],
      },
    );
    plan.max_risk = "L3";
    assert.throws(() => effectiveAutoMerge(plan), /authorization.*alterad/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("versão de autorização desconhecida falha fechada ao lançar (issue #308)", () => {
  const plan = {
    id: "p-future",
    title: "Plano",
    state: "approved",
    auto_merge: false,
    items: [
      {
        id: "1",
        title: "Item",
        status: "pending",
        task_id: null,
        pr: null,
        depends_on: [],
        delegate: DELEG,
        error: null,
        delivery: null,
        scope: null,
        updated_at: "2026-11-30T00:00:00.000Z",
      },
    ],
    authorization: {
      policy_version: 99,
      approved_by: "marcos",
      approved_at: "2026-11-30T00:00:00.000Z",
      item_ids: ["1"],
      close_ticket_on_verified_delivery: false,
      cleanup_workers: false,
      recovery_budget: 0,
      integration_platforms: [],
    },
  } as never;
  assert.throws(() => launchable(plan), /policy_version/);
});

test("repoPolicyFor leva o teto max_risk da tarefa para a autorização do gate (issue #308)", () => {
  const store = {
    load: () => null,
    save: (p: unknown) => p,
  } as unknown as Parameters<typeof repoPolicyFor>[0];
  const policy = repoPolicyFor(store, "o/r", "t-1", true, "L1");
  assert.equal(policy?.authorization.max_risk, "L1");
  const none = repoPolicyFor(store, "o/r", "t-1", true);
  assert.equal(none?.authorization.max_risk, undefined);
});

// keep: fixture igual à de execution-ticket.test.ts; só o necessário para gerar o ticket.
function ticketInput(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "auth-ticket-"));
  mkdirSync(join(dir, ".git"), { recursive: true });
  return {
    project_path: dir,
    role: "impl",
    request: "Corrigir o bug X",
    objective: "Bug X corrigido",
    mode: "direct-pr" as const,
    acceptance: ["Teste passa", "npm test verde"],
    ...overrides,
  };
}
const ticketCtx = {
  task_id: "t-pub",
  attempt_id: "a-pub",
  report_path: "/tmp/r.json",
  base_sha: "abc123",
  head_sha: null,
  validation: { schema_version: 1 as const, commands: ["npm test"], exceptions: [] },
};

test("plano que restringe publish tira commit, push e open_pr do ticket (issue #308)", () => {
  const t = toExecutionTicket(ticketInput({ publish: false }), ticketCtx);
  assert.deepEqual(t.allowed_actions, ["create_branch"]);
});

test("publish restrito também vale para direct-push (issue #308)", () => {
  const t = toExecutionTicket(ticketInput({ mode: "direct-push", publish: false }), ticketCtx);
  assert.deepEqual(t.allowed_actions, ["create_branch"]);
});

test("sem operations, o ticket mantém as ações do modo (planos antigos não mudam) (issue #308)", () => {
  const t = toExecutionTicket(ticketInput(), ticketCtx);
  assert.deepEqual(t.allowed_actions, ["create_branch", "commit", "push", "open_pr"]);
});

test("publish:true nunca amplia: ações do modo continuam as mesmas (issue #308)", () => {
  const t = toExecutionTicket(ticketInput({ mode: "direct-push", publish: true }), ticketCtx);
  assert.deepEqual(t.allowed_actions, ["create_branch", "commit", "push"]);
});

test("approve grava operations no plano; sem operations o campo fica ausente (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-ops-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-29T00:00:00.000Z");
    store.create("p-ops", "Plano", ["item A"], false);
    const restricted = store.act("p-ops", "approve", false, undefined, { publish: false });
    assert.deepEqual(restricted.operations, { publish: false });
    store.create("p-old", "Plano antigo", ["item B"], false);
    const legacy = store.act("p-old", "approve", false);
    assert.equal(legacy.operations, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plano que restringe integrate tira a autorização de integração do ticket (issue #308)", () => {
  const t = toExecutionTicket(ticketInput({ integrate: false }), ticketCtx);
  assert.deepEqual(t.authority, { execute_plan: true, integrate: false });
});

test("integrate:true não amplia a autorização de integração do modo (issue #308)", () => {
  const t = toExecutionTicket(ticketInput({ mode: "report", integrate: true }), ticketCtx);
  assert.equal(t.authority.integrate, false);
});

test("sem integrate no plano, a autorização do modo é mantida (issue #308)", () => {
  const t = toExecutionTicket(ticketInput(), ticketCtx);
  assert.deepEqual(t.authority, { execute_plan: true, integrate: true });
});

test("effectiveAutoMerge: integrate restrito desliga auto_merge; nunca liga o que o plano não aprovou (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-integ-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-30T00:00:00.000Z");
    store.create("p-int", "Plano", ["item A"], false);
    const restricted = store.act("p-int", "approve", true, undefined, { integrate: false });
    assert.equal(effectiveAutoMerge(restricted), false);
    store.create("p-int2", "Plano 2", ["item B"], false);
    const plain = store.act("p-int2", "approve", true);
    assert.equal(effectiveAutoMerge(plain), true);
    store.create("p-int3", "Plano 3", ["item C"], false);
    const off = store.act("p-int3", "approve", false, undefined, { integrate: true });
    assert.equal(effectiveAutoMerge(off), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approve grava operations.integrate e recusa tipo inválido (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-integ-ops-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-30T00:00:00.000Z");
    store.create("p-io", "Plano", ["item A"], false);
    const ok = store.act("p-io", "approve", true, undefined, { integrate: false });
    assert.deepEqual(ok.operations, { integrate: false });
    store.create("p-io2", "Plano 2", ["item B"], false);
    assert.throws(
      () => store.act("p-io2", "approve", true, undefined, { integrate: "sim" as unknown as boolean }),
      /integrate precisa ser booleano/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autorização do plano vale só para os itens aprovados; item fora da lista não herda nada (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-items-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-30T00:00:00.000Z");
    store.create("p-items", "Plano", ["item A", "item B"], false);
    const plan = store.show("p-items");
    const [a, b] = plan.items.map((i) => i.id);
    const approved = store.act("p-items", "approve", true, undefined, { items: [a] });
    assert.deepEqual(approved.operations?.items, [a]);
    assert.deepEqual(delegateAuthority(approved, a), { auto_merge: true });
    assert.deepEqual(delegateAuthority(approved, b), { auto_merge: false, publish: false, integrate: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plano sem lista de itens mantém a autorização para todos (compatibilidade) (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-items-legacy-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-30T00:00:00.000Z");
    store.create("p-legacy", "Plano", ["item A", "item B"], false);
    const approved = store.act("p-legacy", "approve", true, undefined, { integrate: false });
    const [a, b] = approved.items.map((i) => i.id);
    assert.deepEqual(delegateAuthority(approved, a), { auto_merge: false, integrate: false });
    assert.deepEqual(delegateAuthority(approved, b), { auto_merge: false, integrate: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operations.items recusa lista que não é de ids em texto (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-items-bad-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-30T00:00:00.000Z");
    store.create("p-bad", "Plano", ["item A"], false);
    assert.throws(() => store.act("p-bad", "approve", true, undefined, { items: [1 as never] }), /items/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const DELEG = { project_path: "/p", request: "r", objective: "o", mode: "direct-pr" };

test("reinício: reserva de item não se repete depois de reabrir o store (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-idem-"));
  try {
    const now = () => "2026-11-30T00:00:00.000Z";
    const first = new PlanStore(dir, now);
    first.create("p-idem", "Plano", [{ title: "item A", delegate: DELEG }], false);
    const [a] = first.act("p-idem", "approve", true, undefined, { items: [] }).items.map((i) => i.id);
    first.reserve("p-idem", a);
    // keep: reabrir o store simula reinício do orquestrador; o estado vem só do disco.
    const reopened = new PlanStore(dir, now);
    assert.throws(() => reopened.reserve("p-idem", a), /não está disponível para reserva/);
    assert.equal(reopened.show("p-idem").items[0].status, "in_progress");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reinício: autorização gravada continua valendo depois de reabrir o store (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-idem-auth-"));
  try {
    const now = () => "2026-11-30T00:00:00.000Z";
    const first = new PlanStore(dir, now);
    first.create(
      "p-auth",
      "Plano",
      [
        { title: "item A", delegate: DELEG },
        { title: "item B", delegate: DELEG },
      ],
      false,
    );
    const [a, b] = first.show("p-auth").items.map((i) => i.id);
    first.act("p-auth", "approve", true, "L1", { integrate: false, items: [a] });
    const reopened = new PlanStore(dir, now).show("p-auth");
    assert.deepEqual(delegateAuthority(reopened, a), { auto_merge: false, integrate: false });
    assert.deepEqual(delegateAuthority(reopened, b), { auto_merge: false, publish: false, integrate: false });
    assert.equal(reopened.max_risk, "L1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plano antigo carregado do disco preserva permissões existentes sem política nova (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-legacy-file-"));
  try {
    writeFileSync(
      join(dir, "p-legacy-file.json"),
      JSON.stringify({
        id: "p-legacy-file",
        title: "Plano legado",
        created_at: "2026-11-01T00:00:00.000Z",
        state: "approved",
        auto_merge: true,
        items: [
          {
            id: "1",
            title: "item antigo",
            status: "pending",
            task_id: null,
            pr: null,
            delegate: DELEG,
            updated_at: "2026-11-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const reopened = new PlanStore(dir).show("p-legacy-file");
    assert.equal(reopened.operations, undefined);
    assert.equal(reopened.max_risk, undefined);
    assert.equal(effectiveAutoMerge(reopened), true);
    assert.deepEqual(delegateAuthority(reopened, "1"), { auto_merge: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ticket restrito por plano passa no parser e preserva a restrição (issue #308)", () => {
  const restricted = toExecutionTicket(ticketInput({ integrate: false, publish: false }), ticketCtx);
  const parsed = parseExecutionTicket(JSON.parse(JSON.stringify(restricted)));
  assert.deepEqual(parsed.authority, { execute_plan: true, integrate: false });
  assert.deepEqual(parsed.allowed_actions, ["create_branch"]);
});

test("parser recusa authority acima do modo, mesmo em ticket editado (issue #308)", () => {
  const report = toExecutionTicket(ticketInput({ mode: "report" }), ticketCtx);
  const forged: unknown = {
    ...(JSON.parse(JSON.stringify(report)) as object),
    authority: { execute_plan: false, integrate: true },
  };
  assert.throws(() => parseExecutionTicket(forged), /authority/);
});

test("parser recusa allowed_actions que o modo não concede (issue #308)", () => {
  const report = toExecutionTicket(ticketInput({ mode: "report" }), ticketCtx);
  const forged: unknown = { ...(JSON.parse(JSON.stringify(report)) as object), allowed_actions: ["push"] };
  assert.throws(() => parseExecutionTicket(forged), /allowed_actions/);
});

test("relaunch preserva teto e restrições da tarefa sem ampliar permissão (issue #308)", async () => {
  const h = makeHarness();
  try {
    writeManifest(h.project);
    const t = await h.orch.delegate({
      project_path: h.project,
      role: "impl",
      request: "Corrigir bug",
      objective: "Bug corrigido",
      mode: "direct-pr",
      acceptance: ["npm test verde"],
      auto_merge: false,
      max_risk: "L1",
      publish: false,
      integrate: false,
    });
    const stateFile = join(h.stateDir, "state.json");
    const state = readJson<{ tasks: Record<string, Record<string, unknown>> }>(stateFile);
    const storedInput = state.tasks[t.task_id].delegate_input as Record<string, unknown>;
    storedInput.auto_merge = true;
    storedInput.max_risk = "L3";
    writeFileSync(stateFile, JSON.stringify(state));
    writeReport(t.task_dir, t.task_id, { status: "failed", result: "falha simulada" });
    const fresh = reopenHarness(h);
    fresh.collect(t.task_id);
    const relaunched = await fresh.relaunch(t.task_id);
    assert.equal(relaunched.auto_merge, false);
    assert.equal(relaunched.max_risk, "L1");
    const ticket = readJson<{ authority: { integrate: boolean }; allowed_actions: string[] }>(
      join(relaunched.task_dir, "ticket.json"),
    );
    assert.equal(ticket.authority.integrate, false);
    assert.deepEqual(ticket.allowed_actions, ["create_branch"]);
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});

test("direct-push autorizado aprova branch publicada sem exigir PR nem confundir com merge na base (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-direct-push-"));
  const sha = "a".repeat(40);
  try {
    const store = new PlanStore(dir, () => "2026-12-01T00:00:00.000Z");
    store.create(
      "p-azure",
      "Azure Push",
      [{ title: "Azure", delegate: { project_path: "/p", request: "r", objective: "o", mode: "direct-push" } }],
      false,
    );
    const plan = store.act(
      "p-azure",
      "approve",
      false,
      "L1",
      { integrate: true, integration_platforms: ["direct_push"] },
      {
        policy_version: 1,
        approved_by: "marcos",
        approved_at: "2026-12-01T00:00:00.000Z",
        item_ids: ["1"],
        close_ticket_on_verified_delivery: false,
        cleanup_workers: false,
        recovery_budget: 0,
        integration_platforms: ["direct_push"],
      },
    );
    const l1Diff = [{ path: "src/feature.ts", kind: "modified" as const, additions: 5, deletions: 1 }];
    const ok = evaluateDirectPushAuthorization({
      plan,
      item_id: "1",
      diff: l1Diff,
      branch: "feat/azure-slice",
      head_sha: sha,
      remote_sha: sha,
    });
    assert.equal(ok.decision, "eligible");
    assert.equal(ok.scope, "branch_published_only");
    assert.equal(ok.requires_pr, false);
    assert.equal(ok.merged_into_base, false);
    assert.equal(ok.risk, "L1");

    const l2Diff = [{ path: "src/shared/contract.ts", kind: "modified" as const, additions: 2, deletions: 0 }];
    const overCeiling = evaluateDirectPushAuthorization({
      plan,
      item_id: "1",
      diff: l2Diff,
      branch: "feat/azure-slice",
      head_sha: sha,
      remote_sha: sha,
    });
    assert.equal(overCeiling.decision, "manual_approval");
    assert.equal(overCeiling.risk, "L2");

    const badHead = evaluateDirectPushAuthorization({
      plan,
      item_id: "1",
      diff: l1Diff,
      branch: "HEAD",
      head_sha: sha,
      remote_sha: sha,
    });
    assert.equal(badHead.decision, "blocked");

    const shaMismatch = evaluateDirectPushAuthorization({
      plan,
      item_id: "1",
      diff: l1Diff,
      branch: "feat/azure-slice",
      head_sha: sha,
      remote_sha: "b".repeat(40),
    });
    assert.equal(shaMismatch.decision, "blocked");

    const tampered = { ...plan, max_risk: "L3" as const };
    const rejectedTamper = evaluateDirectPushAuthorization({
      plan: tampered,
      item_id: "1",
      diff: l1Diff,
      branch: "feat/azure-slice",
      head_sha: sha,
      remote_sha: sha,
    });
    assert.equal(rejectedTamper.decision, "blocked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct-push exige plataforma direct_push autorizada no plano (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-direct-push-platform-"));
  const sha = "c".repeat(40);
  try {
    const store = new PlanStore(dir, () => "2026-12-01T00:00:00.000Z");
    store.create(
      "p-gh-only",
      "GitHub Only",
      [{ title: "Azure", delegate: { project_path: "/p", request: "r", objective: "o", mode: "direct-push" } }],
      true,
    );
    const plan = store.act(
      "p-gh-only",
      "approve",
      true,
      "L1",
      { integrate: true, integration_platforms: ["github_pr"] },
      {
        policy_version: 1,
        approved_by: "marcos",
        approved_at: "2026-12-01T00:00:00.000Z",
        item_ids: ["1"],
        close_ticket_on_verified_delivery: false,
        cleanup_workers: false,
        recovery_budget: 0,
        integration_platforms: ["github_pr"],
      },
    );
    const res = evaluateDirectPushAuthorization({
      plan,
      item_id: "1",
      diff: [{ path: "src/feature.ts", kind: "modified", additions: 2, deletions: 0 }],
      branch: "feat/azure-only",
      head_sha: sha,
      remote_sha: sha,
    });
    assert.equal(res.decision, "manual_approval");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("demo #308: aprovar plano misto, reiniciar store e consultar autorização para GitHub PR e branch Azure", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-demo-dual-"));
  const ghSha = "d".repeat(40);
  const azSha = "e".repeat(40);
  try {
    const first = new PlanStore(dir, () => "2026-12-01T00:00:00.000Z");
    first.create(
      "p-dual",
      "GitHub e Azure",
      [
        { title: "PR GitHub", delegate: { project_path: "/p", request: "r1", objective: "o1", mode: "direct-pr" } },
        {
          title: "Branch Azure",
          delegate: { project_path: "/p", request: "r2", objective: "o2", mode: "direct-push" },
        },
      ],
      false,
    );
    first.act(
      "p-dual",
      "approve",
      true,
      "L1",
      { integrate: true, integration_platforms: ["github_pr", "direct_push"] },
      {
        policy_version: 1,
        approved_by: "marcos",
        approved_at: "2026-12-01T00:00:00.000Z",
        item_ids: ["1", "2"],
        close_ticket_on_verified_delivery: true,
        cleanup_workers: false,
        recovery_budget: 1,
        integration_platforms: ["github_pr", "direct_push"],
      },
    );
    // keep: novo PlanStore simula reinício de processo antes de consultar os gates das duas plataformas.
    const reopened = new PlanStore(dir).show("p-dual");
    assert.equal(reopened.authorization?.close_ticket_on_verified_delivery, true);
    assert.deepEqual(delegateAuthority(reopened, "1"), { auto_merge: true, integrate: true });
    assert.deepEqual(delegateAuthority(reopened, "2"), { auto_merge: true, integrate: true });

    const policyStore = {
      load: () => ({ ...defaultMergePolicy("o/r"), auto_merge: true }),
      save: (p: unknown) => p,
    } as unknown as MergePolicyStore;
    const ghPolicy = repoPolicyFor(policyStore, "o/r", "t-1", true, reopened.max_risk);
    const ghGate = evaluateMergeGate({
      policy: ghPolicy,
      ticket: { id: "t-1", state: "done", branch: "feat/1", allowed_paths: ["src/a.ts"], auto_merge: true },
      pr: { repo: "o/r", number: 1, head_branch: "feat/1", head_sha: ghSha, linked_issue: 224 },
      diff: [{ path: "src/a.ts", kind: "modified", additions: 3, deletions: 1 }],
      checks: { head_sha: ghSha, all_green: true },
      review: {
        head_sha: ghSha,
        fresh_approval: true,
        assessment: {
          level: "L1",
          category: "local",
          reason: "ok",
          confidence: "high",
          requires_human_judgment: false,
          scope_drift: false,
        },
      },
    });
    assert.equal(ghGate.decision, "eligible");

    const azGate = evaluateDirectPushAuthorization({
      plan: reopened,
      item_id: "2",
      diff: [{ path: "src/b.ts", kind: "modified", additions: 4, deletions: 0 }],
      branch: "feat/azure-2",
      head_sha: azSha,
      remote_sha: azSha,
    });
    assert.equal(azGate.decision, "eligible");
    assert.equal(azGate.scope, "branch_published_only");
    assert.equal(azGate.requires_pr, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
