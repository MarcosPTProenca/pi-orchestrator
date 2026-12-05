import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replanMessageFor } from "../src/orchestrator/messages.ts";
import { OrchestratorSupervisor } from "../src/orchestrator/supervisor.ts";
import { EVIDENCE_FILE, type Evidence } from "../src/shared/execution-evidence.ts";
import { parseExecutionTicket, toExecutionTicket } from "../src/shared/execution-ticket.ts";
import { stableEventId } from "../src/shared/outbox.ts";
import {
  PLAN_REVISIONS_FILE,
  editBlockReason,
  persistPlan,
  readPhase,
  readPlanRevisions,
  renderPlanMarkdown,
  resolvePlanRevision,
  reusablePlan,
  ticketFingerprint,
  validatePlan,
  type ImplementationPlan,
} from "../src/shared/plan.ts";
import { makeHarness, readJson } from "./fakes.ts";
import { loadWorker } from "./worker-harness.ts";

function makeRepo(name = "replan-"): { root: string; taskDir: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), name));
  const root = join(base, "repo");
  const taskDir = join(base, "task");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(root, "src", "core.ts"), "export const run = () => 1;\n");
  writeFileSync(join(taskDir, "brief.md"), "## Pedido\nAjustar módulo core\n");
  return { root, taskDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function makeTicket(root: string, taskDir: string, mode: "direct-pr" | "report" = "direct-pr") {
  return toExecutionTicket(
    {
      project_path: root,
      role: "impl",
      request: "Atualizar src/core.ts preservando contrato",
      objective: "Atualizar src/core.ts",
      mode,
      acceptance: ["Atualiza retorno preservando compatibilidade"],
      replan_if: ["Contrato público externo exigir assinatura incompatível"],
    },
    {
      task_id: "t-replan1",
      attempt_id: "att-1",
      report_path: join(taskDir, "report.json"),
      base_sha: "abc123",
      validation: { schema_version: 1, commands: ["npm test"], exceptions: [] },
    },
  );
}

function validPlan(root: string, taskDir: string, over: Partial<ImplementationPlan> = {}): ImplementationPlan {
  const t = makeTicket(root, taskDir);
  return {
    schema_version: 1,
    task_id: t.task_id,
    attempt_id: t.attempt_id,
    ticket_fingerprint: ticketFingerprint(t),
    base_sha: t.origin.base_sha,
    head_sha: null,
    kind: "change",
    problem: "Retorno antigo ignora opção",
    diagnosis: [{ ref: "src/core.ts:1", note: "função sem parâmetro de opção" }],
    approach: "Aceitar opção opcional sem quebrar assinatura",
    rejected_alternatives: [{ option: "Nova função separada", reason: "duplica fluxo existente" }],
    reproduction: null,
    test_seams: [],
    steps: [
      {
        id: "S1",
        action: "Adicionar parâmetro opcional em src/core.ts",
        files: ["src/core.ts"],
        verifies: ["AC-1"],
        check: "node --test test/core.test.ts",
      },
    ],
    criteria: [{ id: "AC-1", covered_by: ["S1"], evidence: "teste unitário verde" }],
    expected_tests: ["test/core.test.ts"],
    risks: [],
    replan_if: ["Assinatura de export run() tiver mais de 3 chamadores incompatíveis em src/core.ts"],
    deviations: [],
    blockers: [],
    ...over,
  };
}

test("#345 ExecutionTicket suporta replan_if inicial opcional e validatePlan exige replan_if concreto com compat v1", () => {
  const env = makeRepo();
  try {
    const ticket = makeTicket(env.root, env.taskDir);
    assert.deepEqual(ticket.replan_if, ["Contrato público externo exigir assinatura incompatível"]);
    const roundTrip = parseExecutionTicket(JSON.parse(JSON.stringify(ticket)));
    assert.deepEqual(roundTrip.replan_if, ticket.replan_if);

    const noClause = validatePlan(validPlan(env.root, env.taskDir, { replan_if: [] }), ticket, env.root);
    assert.equal(noClause.ok, false);
    if (!noClause.ok) assert.match(noClause.errors.join("\n"), /replan_if/);

    const vague = validatePlan(
      validPlan(env.root, env.taskDir, { replan_if: ["se algo der errado"] }),
      ticket,
      env.root,
    );
    assert.equal(vague.ok, false);

    const okPlan = validPlan(env.root, env.taskDir);
    assert.equal(validatePlan(okPlan, ticket, env.root).ok, true);
    assert.match(renderPlanMarkdown(okPlan), /## Re-plan If/);

    const legacyPlan = { ...okPlan } as Record<string, unknown>;
    delete legacyPlan.replan_if;
    persistPlan(env.taskDir, legacyPlan as unknown as ImplementationPlan);
    const reused = reusablePlan(env.taskDir, ticket, env.root);
    assert.equal(reused.reuse, true);
  } finally {
    env.cleanup();
  }
});

test("#345 orch_request_replan re-trava edição (PLAN_REVIEW), bloqueia report, preserva orçamento de orch_ask e valida orçamento de replan", async () => {
  const env = makeRepo("replan-worker-");
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  try {
    process.chdir(env.root);
    process.env.PI_ORCH_ROLE = "worker";
    process.env.PI_ORCH_TASK_ID = "t-replan1";
    process.env.PI_ORCH_TASK_DIR = env.taskDir;
    process.env.PI_ORCH_MAX_REPLANS = "1";

    writeFileSync(join(env.taskDir, "ticket.json"), JSON.stringify(makeTicket(env.root, env.taskDir, "report")));
    const reportWorker = loadWorker();
    const deniedReport = await reportWorker.tools.orch_request_replan.execute("r-report", {
      condition: "Premissa quebrada",
      evidence: ["src/core.ts:1"],
      proposal: "Mudar abordagem",
      scope_impact: false,
    });
    assert.match(deniedReport.content[0].text, /report/i);

    writeFileSync(join(env.taskDir, "ticket.json"), JSON.stringify(makeTicket(env.root, env.taskDir, "direct-pr")));
    const w = loadWorker();
    w.handlers.before_agent_start({ systemPrompt: "base" }, { sessionManager: { getBranch: () => [] } });
    await w.tools.orch_submit_plan.execute("p1", { plan: validPlan(env.root, env.taskDir) });
    assert.equal(w.handlers.tool_call({ toolName: "edit", input: {} }), undefined);

    const req = await w.tools.orch_request_replan.execute("rp-1", {
      condition: "Assinatura de export run() incompatível com 5 chamadores",
      evidence: ["src/core.ts:1"],
      proposal: "Preservar sobrecarga compatível e atualizar plano S1",
      scope_impact: false,
    });
    assert.match(req.content[0].text, /PLAN_REVIEW/);
    assert.equal(readPhase(env.taskDir)?.phase, "PLAN_REVIEW");
    assert.match(editBlockReason("PLAN_REVIEW") ?? "", /PLAN_REVIEW/);

    const blockedEdit = w.handlers.tool_call({ toolName: "edit", input: {} }) as { block?: boolean; reason?: string };
    assert.equal(blockedEdit?.block, true);
    assert.match(blockedEdit?.reason ?? "", /PLAN_REVIEW/);

    const blockedSubmit = await w.tools.orch_submit_plan.execute("p-premature", {
      plan: validPlan(env.root, env.taskDir),
    });
    assert.match(blockedSubmit.content[0].text, /aguardando/i);

    for (let i = 1; i <= 3; i++) {
      const askOut = await w.tools.orch_ask.execute(`a-${i}`, {
        kind: "operacional",
        question: `Pergunta operacional ${i}?`,
      });
      assert.match(askOut.content[0].text, /enviada/, "replan não consome cota de orch_ask");
    }

    resolvePlanRevision(
      env.taskDir,
      readPlanRevisions(env.taskDir)[0].id,
      "approved",
      "ok",
      "2026-12-05T00:00:00.000Z",
    );
    const overBudget = await w.tools.orch_request_replan.execute("rp-2", {
      condition: "Outra premissa falhou",
      evidence: ["src/core.ts:1"],
      proposal: "Segunda tentativa",
      scope_impact: false,
    });
    assert.match(overBudget.content[0].text, /orçamento de replanejamento excedido/i);
    assert.equal(readPhase(env.taskDir)?.phase, "BLOCKED");
  } finally {
    process.chdir(prevCwd);
    process.env = prevEnv;
    env.cleanup();
  }
});

test("#345 fluxo E2E completo: replan -> PLAN_REVIEW -> decisão Orquestrador -> PLAN_READY -> execution-evidence.json + escalação por escopo", async () => {
  const h = makeHarness();
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  try {
    mkdirSync(join(h.project, "src"), { recursive: true });
    writeFileSync(join(h.project, "src", "core.ts"), "export const run = () => 1;\n");
    writeFileSync(join(h.project, "package.json"), JSON.stringify({ name: "app", scripts: { test: "node --test" } }));

    const t = await h.orch.delegate({
      project_path: h.project,
      role: "impl",
      request: "Ajustar core.ts mantendo compatibilidade",
      objective: "Ajustar core.ts",
      mode: "direct-pr",
      acceptance: ["Compatibilidade mantida"],
      replan_if: ["Chamadores externos exigirem sobrecarga nova em src/core.ts"],
    });

    process.chdir(h.project);
    process.env.PI_ORCH_ROLE = "worker";
    process.env.PI_ORCH_TASK_ID = t.task_id;
    process.env.PI_ORCH_TASK_DIR = t.task_dir;
    const w = loadWorker();
    w.handlers.before_agent_start({ systemPrompt: "base" }, { sessionManager: { getBranch: () => [] } });

    const ticket = readJson<ReturnType<typeof makeTicket>>(join(t.task_dir, "ticket.json"));
    const basePlan: ImplementationPlan = {
      ...validPlan(h.project, t.task_dir),
      task_id: ticket.task_id,
      attempt_id: ticket.attempt_id,
      ticket_fingerprint: ticketFingerprint(ticket),
      base_sha: ticket.origin.base_sha,
    };
    await w.tools.orch_submit_plan.execute("p1", { plan: basePlan });
    assert.equal(w.handlers.tool_call({ toolName: "edit", input: {} }), undefined);

    await w.tools.orch_request_replan.execute("rp1", {
      condition: "Chamadores externos exigirem sobrecarga nova em src/core.ts",
      evidence: ["src/core.ts:1"],
      proposal: "Manter sobrecarga compatível no módulo core",
      scope_impact: false,
    });
    assert.equal((w.handlers.tool_call({ toolName: "write", input: {} }) as { block?: boolean })?.block, true);

    const notices = await h.orch.sweep();
    assert.equal(notices.length, 1);
    assert.equal(notices[0].kind, "replan");
    assert.ok(stableEventId(notices[0]).startsWith(`replan:${t.task_id}:`));
    assert.match(replanMessageFor(notices[0]), /somente leitura|PLAN_REVIEW/);

    const sup = new OrchestratorSupervisor({
      dryRun: false,
      hookToken: "tok",
      sweepIntervalMs: 60_000,
      idleIntervalMs: 60_000,
      reapIntervalMs: 60_000,
      sweep: () => Promise.resolve(notices),
      noticeFor: () => Promise.resolve(null),
      pendingNotices: () => Promise.resolve([]),
      onNotice: () => Promise.resolve(),
      onCatchUp: () => {},
      setHook: () => {},
      reconcile: () => Promise.resolve(),
      checkIdle: () => Promise.resolve(),
      reapOrphans: () => Promise.resolve(),
    });
    await sup.runSweep();
    assert.equal(sup.stats().llmWakeups, 1);

    await h.orch.send(t.task_id, "Pode seguir com sobrecarga compatível dentro do escopo.");
    assert.equal(readPlanRevisions(t.task_dir)[0]?.status, "approved");

    const submitAfterApprove = await w.tools.orch_submit_plan.execute("p2", {
      plan: { ...basePlan, approach: "Sobrecarga compatível aprovada pelo orquestrador" },
    });
    assert.match(submitAfterApprove.content[0].text, /PLAN_READY/);
    assert.equal(w.handlers.tool_call({ toolName: "edit", input: {} }), undefined);

    await w.tools.orch_report.execute("rep", { status: "done", result: "Concluído após revisão de plano" });
    await w.handlers.agent_end(
      { messages: [] },
      { sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => null } },
    );
    const ev = readJson<Evidence>(join(t.task_dir, EVIDENCE_FILE));
    assert.equal(ev.plan_revisions?.length, 1);
    assert.equal(ev.plan_revisions?.[0]?.status, "approved");

    const tEsc = await h.orch.delegate({
      project_path: h.project,
      role: "impl",
      request: "Outra tarefa com escalação",
      objective: "Outra",
      mode: "direct-pr",
      acceptance: ["Teste ok"],
    });
    process.env.PI_ORCH_TASK_ID = tEsc.task_id;
    process.env.PI_ORCH_TASK_DIR = tEsc.task_dir;
    const wEsc = loadWorker();
    wEsc.handlers.before_agent_start({ systemPrompt: "base" }, { sessionManager: { getBranch: () => [] } });
    await wEsc.tools.orch_request_replan.execute("rp-esc", {
      condition: "Exige mudança de contrato público fora do escopo",
      evidence: ["src/core.ts:1"],
      proposal: "Alterar API pública v2",
      scope_impact: true,
    });
    const escEvents = await h.orch.sweep();
    const blockedEvent = escEvents.find((e) => e.task_id === tEsc.task_id);
    assert.equal(blockedEvent?.status, "blocked");
    assert.match(blockedEvent?.question ?? "", /escopo|orcamento|orçamento|PLAN_REVISIONS/i);
    assert.equal(readJson<{ status: string }[]>(join(tEsc.task_dir, PLAN_REVISIONS_FILE))[0]?.status, "escalated");
  } finally {
    process.chdir(prevCwd);
    process.env = prevEnv;
  }
});
