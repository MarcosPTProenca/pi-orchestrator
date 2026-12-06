import { readJson } from "./fakes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toExecutionTicket, type ExecutionTicket } from "../src/shared/execution-ticket.ts";
import {
  appendPlanRevision,
  PHASE_FILE,
  ticketFingerprint,
  writePhase,
  type ImplementationPlan,
} from "../src/shared/plan.ts";
import { loadWorker } from "./worker-harness.ts";

type Block = { block?: boolean; reason?: string } | undefined;

async function withWorkerTask(
  ticketJson: boolean | "report",
  fn: (taskDir: string) => void | Promise<void>,
  opts: { requirePlanGate?: boolean } = {},
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "gate-repo-"));
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  const taskDir = mkdtempSync(join(tmpdir(), "gate-task-"));
  writeFileSync(join(taskDir, "brief.md"), "## Pedido\nCorrigir o bug X");
  const env = { ...process.env };
  const cwd = process.cwd();
  try {
    process.env.PI_ORCH_ROLE = "worker";
    process.env.PI_ORCH_TASK_ID = "t-gate";
    process.env.PI_ORCH_TASK_DIR = taskDir;
    if (opts.requirePlanGate) process.env.PI_ORCH_REQUIRE_PLAN_GATE = "1";
    else delete process.env.PI_ORCH_REQUIRE_PLAN_GATE;
    process.chdir(root);
    if (ticketJson) {
      const t = toExecutionTicket(
        {
          project_path: root,
          role: "impl",
          request: "Corrigir o bug X",
          objective: "Bug X corrigido",
          mode: ticketJson === "report" ? "report" : "direct-pr",
          acceptance: ["Teste de regressão do bug X passa", "npm test verde"],
        },
        {
          task_id: "t-gate",
          attempt_id: "a-1",
          report_path: join(taskDir, "report.json"),
          base_sha: "abc",
          validation: { schema_version: 1, commands: ["npm test"], exceptions: [] },
        },
      );
      writeFileSync(join(taskDir, "ticket.json"), JSON.stringify(t));
    }
    await fn(taskDir);
  } finally {
    process.chdir(cwd);
    process.env = env;
    rmSync(taskDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

const phaseOf = (taskDir: string): string | undefined => readJson<{ phase?: string }>(join(taskDir, PHASE_FILE)).phase;

function planFor(taskDir: string): ImplementationPlan {
  const t = readJson<ExecutionTicket>(join(taskDir, "ticket.json"));
  return {
    schema_version: 1,
    task_id: t.task_id,
    attempt_id: t.attempt_id,
    ticket_fingerprint: ticketFingerprint(t),
    base_sha: "abc",
    head_sha: null,
    kind: "bug",
    problem: "X quebra no limite",
    diagnosis: [{ ref: "src/a.ts:1", note: "comparação estrita" }],
    approach: "Trocar < por <= em src/a.ts",
    rejected_alternatives: [{ option: "Reescrever", reason: "fora do escopo" }],
    reproduction: "teste no limite falha",
    test_seams: [],
    steps: [
      {
        id: "S1",
        action: "Teste de regressão",
        files: ["test/a.test.ts"],
        verifies: ["AC-1"],
        check: "node --test test/a.test.ts",
      },
      { id: "S2", action: "Trocar comparação", files: ["src/a.ts"], verifies: ["AC-1", "AC-2"], check: "npm test" },
    ],
    criteria: [
      { id: "AC-1", covered_by: ["S1", "S2"], evidence: "regressão verde" },
      { id: "AC-2", covered_by: ["S2"], evidence: "npm test exit 0" },
    ],
    expected_tests: ["regressão no limite"],
    risks: [],
    replan_if: ["Se src/a.ts exigir migração incompatível ou nova dependência externa"],
    deviations: [],
    blockers: [],
  };
}

const edit = (name = "edit") => ({ toolName: name, input: {} });
const start = (w: ReturnType<typeof loadWorker>) =>
  w.handlers.before_agent_start({ systemPrompt: "base" }, { sessionManager: { getBranch: () => [] } });

test("padrão sem trava pré-edição: ticket pronto libera edit/write imediatamente e preserva PLAN_REVIEW ativo", () =>
  withWorkerTask(true, (taskDir) => {
    const w = loadWorker();
    const out = start(w) as { systemPrompt: string };
    assert.doesNotMatch(out.systemPrompt, /orch_submit_plan/, "sem opt-in, prompt não exige plano antes de editar");
    assert.equal(phaseOf(taskDir), "PLAN_READY");
    assert.equal(w.handlers.tool_call(edit()), undefined);
    assert.equal(w.handlers.tool_call(edit("write")), undefined);

    const ticket = readJson<ExecutionTicket>(join(taskDir, "ticket.json"));
    appendPlanRevision(taskDir, {
      id: "rev-1",
      requested_at: "2026-12-06T00:00:00.000Z",
      condition: "Mudança de contrato público",
      evidence: ["src/a.ts:1"],
      proposal: "Ajustar schema",
      scope_impact: false,
      status: "pending",
    });
    writePhase(taskDir, {
      phase: "PLAN_REVIEW",
      ticket_fingerprint: ticketFingerprint(ticket),
      reason: "Mudança de contrato público",
    });
    const resumed = loadWorker();
    start(resumed);
    assert.equal(phaseOf(taskDir), "PLAN_REVIEW", "revisão pendente não pode ser sobrescrita por PLAN_READY");
    assert.equal((resumed.handlers.tool_call(edit()) as Block)?.block, true);
  }));

test("opt-in PI_ORCH_REQUIRE_PLAN_GATE=1: edição é bloqueada antes do plano e liberada depois de PLAN_READY", () =>
  withWorkerTask(
    true,
    async (taskDir) => {
      const w = loadWorker();
      start(w);
      const before = w.handlers.tool_call(edit()) as Block;
      assert.equal(before?.block, true, "editar antes do plano deve ser bloqueado");
      assert.match(before?.reason ?? "", /PREFLIGHT/);
      assert.equal(phaseOf(taskDir), "PREFLIGHT");

      const r = await w.tools.orch_submit_plan.execute("c1", { plan: planFor(taskDir) });
      assert.match(r.content[0].text, /aceito/);
      assert.equal(phaseOf(taskDir), "PLAN_READY");
      assert.equal(w.handlers.tool_call(edit("write")), undefined, "com plano pronto a escrita passa");
    },
    { requirePlanGate: true },
  ));

test("opt-in PI_ORCH_REQUIRE_PLAN_GATE=1: plano recusado mantém a fase e devolve o motivo para corrigir", () =>
  withWorkerTask(
    true,
    async (taskDir) => {
      const w = loadWorker();
      start(w);
      const bad = {
        ...planFor(taskDir),
        steps: [{ id: "S1", action: "x", files: [], verifies: ["AC-1"], check: "testar tudo" }],
      };
      const r = await w.tools.orch_submit_plan.execute("c2", { plan: bad });
      assert.match(r.content[0].text, /recusado/);
      assert.match(r.content[0].text, /ajuste o campo indicado no plano/);
      assert.equal(phaseOf(taskDir), "PREFLIGHT");
      assert.ok(w.handlers.tool_call(edit()));
    },
    { requirePlanGate: true },
  ));

test("opt-in PI_ORCH_REQUIRE_PLAN_GATE=1: reload da mesma tarefa reutiliza o plano válido e libera a edição", () =>
  withWorkerTask(
    true,
    async (taskDir) => {
      const first = loadWorker();
      start(first);
      await first.tools.orch_submit_plan.execute("c3", { plan: planFor(taskDir) });

      const second = loadWorker();
      start(second);
      assert.equal(second.handlers.tool_call(edit()), undefined, "plano válido persistido é reutilizado");
      assert.equal(phaseOf(taskDir), "PLAN_READY");
    },
    { requirePlanGate: true },
  ));

test("sem ticket.json o gate fica inativo: workers atuais seguem como antes", () =>
  withWorkerTask(false, () => {
    const w = loadWorker();
    start(w);
    assert.equal(w.handlers.tool_call(edit()), undefined);
  }));

test("ticket malformado vira BLOCKED e bloqueia a edição", () =>
  withWorkerTask(false, (taskDir) => {
    writeFileSync(join(taskDir, "ticket.json"), "{não é json");
    const w = loadWorker();
    start(w);
    assert.equal(phaseOf(taskDir), "BLOCKED");
    assert.equal((w.handlers.tool_call(edit()) as Block)?.block, true);
  }));

test("tarefa em modo report não exige plano: sem protocolo de plano e sem bloqueio", () =>
  withWorkerTask(
    "report",
    (taskDir) => {
      const w = loadWorker();
      const out = start(w) as { systemPrompt: string };
      assert.doesNotMatch(out.systemPrompt, /orch_submit_plan/, "o prompt não manda registrar plano");
      assert.equal(phaseOf(taskDir), "PLAN_READY", "somente leitura já nasce liberada");
      assert.equal(w.handlers.tool_call(edit("write")), undefined);
    },
    { requirePlanGate: true },
  ));

test("opt-in PI_ORCH_REQUIRE_PLAN_GATE=1: tarefa que edita exige plano (regressão)", () =>
  withWorkerTask(
    true,
    () => {
      const w = loadWorker();
      const out = start(w) as { systemPrompt: string };
      assert.match(out.systemPrompt, /orch_submit_plan/);
    },
    { requirePlanGate: true },
  ));
