import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseExecutionTicket } from "../src/shared/execution-ticket.ts";
import { approveSpec, renderSpec, verifySpec } from "../src/shared/spec.ts";
import { TICKET_FILE } from "../src/shared/plan.ts";
import { writeManifest, readJson } from "./fakes.ts";
import orchestratorExtension from "../src/orchestrator/extension.ts";
import { PlanStore } from "../src/orchestrator/plans.ts";

const MODEL = "claude-bridge/claude-haiku-5-5";
const REPO = "https://github.com/exemplo/herdr";

const tracker = new Map<number, { title: string; state: "open" | "closed" }>([
  [224, { title: "Visual do painel de tarefas", state: "open" }],
  [225, { title: "Visual do status por worker", state: "open" }],
  [226, { title: "Visual do histórico de planos", state: "open" }],
  [229, { title: "Gate de qualidade de UI (não é apresentação do Herdr)", state: "open" }],
]);

const sourceOf = (n: number): string => `${REPO}/issues/${n}`;

function issueOf(url: string): { number: number; state: string } | undefined {
  const m = /\/issues\/(\d+)$/.exec(url);
  if (!m) return undefined;
  const n = Number(m[1]);
  const issue = tracker.get(n);
  return issue ? { number: n, state: issue.state } : undefined;
}

function delegateFor(n: number, source: string | undefined = sourceOf(n)) {
  return {
    project_path: "",
    mode: "direct-pr",
    model: MODEL,
    request: `Implemente a issue #${n}.`,
    objective: `Critérios da issue #${n} atendidos.`,
    acceptance: [`Critérios da issue #${n} atendidos com testes verdes`],
    ...(source === undefined ? {} : { source }),
  };
}

type Exec = (
  id: string,
  raw: Record<string, unknown>,
  signal?: AbortSignal,
  onUpdate?: unknown,
  toolCtx?: { ui: { confirm: (title: string, message: string) => Promise<boolean> } },
) => unknown;

function fakePi() {
  const tools = new Map<string, { execute: Exec; parameters: Record<string, unknown> }>();
  const registry: Record<string, unknown> = {
    registerTool(t: { name: string; execute: Exec; parameters: Record<string, unknown> }) {
      tools.set(t.name, t);
    },
  };
  const pi = new Proxy(registry, {
    get(target, prop: string) {
      return prop in target ? target[prop] : () => undefined;
    },
  });
  return {
    pi: pi as unknown as ExtensionAPI,
    // keep: schema real da ferramenta, para testar o que o Pi valida antes do execute.
    schemaOf: (name: string): Record<string, unknown> => {
      const t = tools.get(name);
      if (!t) throw new Error(`ferramenta ausente: ${name}`);
      return t.parameters;
    },
    // keep: a chamada vira Promise mesmo quando a ferramenta lança síncrono, como o Pi faz com o await
    call: async (name: string, raw: Record<string, unknown>): Promise<unknown> => {
      const t = tools.get(name);
      if (!t) throw new Error(`ferramenta ausente: ${name}`);
      const previous = process.env.PI_ORCH_APPROVER_ID;
      if (raw.action === "approve") process.env.PI_ORCH_APPROVER_ID = "test-approver";
      try {
        return await t.execute("integracao", raw, undefined, undefined, {
          ui: { confirm: () => Promise.resolve(true) },
        });
      } finally {
        if (previous === undefined) delete process.env.PI_ORCH_APPROVER_ID;
        else process.env.PI_ORCH_APPROVER_ID = previous;
      }
    },
  };
}

// keep: fakes de pi --list-models e quota-axi; sem eles o resultado depende da configuração de quem roda (ex.: CI sem provedores).
function fakeCliBin(): string {
  const bin = mkdtempSync(join(tmpdir(), "triagem-bin-"));
  const pi = [
    "#!/bin/sh",
    'if [ "$1" = "--list-models" ]; then',
    "  printf 'provider model context\\nclaude-bridge claude-haiku-5-5 200K\\nopenai-codex gpt-6-luna 272K\\n'",
    "  exit 0",
    "fi",
    'echo "fake pi: comando não simulado: $*" >&2',
    "exit 1",
    "",
  ].join("\n");
  const quota = [
    "#!/bin/sh",
    'printf \'%s\\n\' \'{"providers":[{"provider":"claude","quotaSemantics":{"effectiveAvailability":[{"scope":"all_models","effectivePercentRemaining":90}]},"state":{"stale":false}},{"provider":"codex","quotaSemantics":{"effectiveAvailability":[{"scope":"all_models","effectivePercentRemaining":90}]},"state":{"stale":false}}]}\'',
    "",
  ].join("\n");
  for (const [name, body] of [
    ["pi", pi],
    ["quota-axi", quota],
  ] as const) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

function setup() {
  const stateDir = mkdtempSync(join(tmpdir(), "triagem-state-"));
  const project = mkdtempSync(join(tmpdir(), "triagem-proj-"));
  mkdirSync(join(project, ".git"));
  writeManifest(project);
  const saved = { dry: process.env.PI_ORCH_DRY_RUN, dir: process.env.PI_ORCH_STATE_DIR, path: process.env.PATH };
  process.env.PI_ORCH_DRY_RUN = "1";
  process.env.PI_ORCH_STATE_DIR = stateDir;
  process.env.PATH = `${fakeCliBin()}:${saved.path ?? ""}`;
  const restore = () => {
    if (saved.dry === undefined) delete process.env.PI_ORCH_DRY_RUN;
    else process.env.PI_ORCH_DRY_RUN = saved.dry;
    if (saved.dir === undefined) delete process.env.PI_ORCH_STATE_DIR;
    else process.env.PI_ORCH_STATE_DIR = saved.dir;
    process.env.PATH = saved.path ?? "";
  };
  const f = fakePi();
  orchestratorExtension(f.pi);
  const tasks = () => {
    const file = join(stateDir, "state.json");
    if (!existsSync(file)) return [] as { task_id: string; brief_path: string }[];
    const state = readJson<{
      tasks: Record<string, { task_id: string; brief_path: string }>;
    }>(file);
    return Object.values(state.tasks);
  };
  return { stateDir, project, f, tasks, restore };
}

function plannedItems(n: number[], project: string) {
  return n.map((num, i) => ({
    title: `#${num}`,
    ...(i === 0 ? {} : { depends_on: [`${i}`] }),
    delegate: { ...delegateFor(num), project_path: project },
  }));
}

test("#331 plano com spec em texto sem delegate.source é aceito; link malformado é recusado antes de gravar", async () => {
  const h = setup();
  try {
    const items = plannedItems([224], h.project);
    (items[0].delegate as { source?: string }).source = undefined;
    await h.f.call("orch_plan", { action: "create", id: "sem-origem", title: "Sem origem", items });
    assert.equal(existsSync(join(h.stateDir, "plans", "sem-origem.json")), true, "aceito sem link de issue");

    const bad = plannedItems([224], h.project);
    bad[0].delegate.source = "https://example.com/bad-issue";
    await assert.rejects(
      h.f.call("orch_plan", { action: "create", id: "origem-invalida", title: "Origem inválida", items: bad }),
      /GitHub.*Plane/,
    );
    assert.equal(existsSync(join(h.stateDir, "plans", "origem-invalida.json")), false, "link inválido não é gravado");
  } finally {
    h.restore();
  }
});

test("#239 integração: seleção → plano com uma unidade por issue → delegação só do elegível", async () => {
  const h = setup();
  try {
    const items = plannedItems([224, 225, 226], h.project);

    for (const it of items) {
      const src = it.delegate.source ?? "";
      const issue = issueOf(src);
      assert.ok(issue, `source sem issue no tracker: ${src}`);
      assert.equal(issue.state, "open");
      assert.notEqual(issue.number, 229);
    }

    await h.f.call("orch_plan", { action: "create", id: "visuais-herdr", title: "Visuais do Herdr", items });
    const store = new PlanStore(join(h.stateDir, "plans"));
    assert.deepEqual(
      store.show("visuais-herdr").items.map((i) => i.delegate?.source),
      [sourceOf(224), sourceOf(225), sourceOf(226)],
      "uma unidade por issue, na ordem das dependências",
    );

    await h.f.call("orch_plan", { action: "approve", id: "visuais-herdr" });
    assert.equal(h.tasks().length, 1, "só o item sem dependência é lançado");
    const first = readFileSync(h.tasks()[0].brief_path, "utf8");
    assert.match(first, /#224/);
    assert.doesNotMatch(first, /#225|#226|#229/, "o brief leva só a sua issue");

    const taskId = h.tasks()[0].task_id;
    store.markMerged(taskId);
    await h.f.call("orch_plan", { action: "pause", id: "visuais-herdr" });
    await h.f.call("orch_plan", { action: "approve", id: "visuais-herdr" });
    assert.equal(h.tasks().length, 2, "#225 é lançada após o merge de #224");
    const second = h.tasks().find((t) => t.task_id !== taskId);
    assert.ok(second);
    const body = readFileSync(second.brief_path, "utf8");
    assert.match(body, /#225/);
    assert.doesNotMatch(body, /#226|#229/);
    assert.ok(
      readdirSync(join(h.stateDir, "plans")).some((f) => f === "visuais-herdr.json"),
      "plano persistido",
    );
  } finally {
    h.restore();
  }
});

// keep: #255 — o fluxo plano -> aprovação -> launchReady -> delegate precisa passar no assertContract e gravar ticket.json válido.
const ACC_SOURCE = "https://github.com/exemplo/herdr/issues/224";
const ACC_CRITERIA = ["Teste de regressão do bug X passa", "npm test verde"];
const PLAN_SPEC_BODY = `# Spec\n## Problema\np\n## Comportamento\nc\n## Requisitos\n- R1: comportamento demonstrável\n## Cenários\n- S1 (R1): Given a / When b / Then cenário concluído\n## Non-goals\n- nada\n## Invariantes\n- i\n## Validação\n- npm test\n## Suposições\n- s\n## Decisões pendentes\n- nenhuma\n`;
const PLAN_SPEC = approveSpec(renderSpec(PLAN_SPEC_BODY, "reviewed"), "user");
const PLAN_TICKET = {
  id: "comportamento",
  title: "Comportamento ponta a ponta",
  parent_fingerprint: verifySpec(PLAN_SPEC).fingerprint,
  what: "Entregar comportamento demonstrável",
  requirements: ["R1"],
  scenarios: [{ id: "AC-1", given: "a", when: "b", then: "cenário concluído" }],
  context: "",
  test_seams: ["integração"],
  non_goals: [],
  blocked_by: [],
  validation: ["npm test"],
  dod: [],
  source: ACC_SOURCE,
};
const PLAN_TARGET = { project_path: "/repo", mode: "direct-pr" };

const acceptanceDelegate = (project: string, overrides: Record<string, unknown> = {}) => ({
  project_path: project,
  role: "impl",
  request: "Implemente a issue #224.",
  objective: "Critérios da issue #224 atendidos.",
  mode: "direct-pr",
  model: MODEL,
  source: ACC_SOURCE,
  acceptance: ACC_CRITERIA,
  ...overrides,
});

test("schema de orch_plan_create declara acceptance em delegate (todas as chaves aceitas estão no schema)", () => {
  const h = setup();
  try {
    const itemSchema = h.f.schemaOf("orch_plan") as {
      properties: {
        items: { items: { anyOf: { properties?: Record<string, { properties?: Record<string, unknown> }> }[] } };
      };
    };
    const objectItem = itemSchema.properties.items.items.anyOf.find((s) => s.properties?.delegate);
    assert.ok(objectItem, "item com delegate no schema");
    const delegateSchema = objectItem.properties?.delegate as { properties: Record<string, unknown> };
    const accepted = Object.keys(acceptanceDelegate(h.project));
    const missing = accepted.filter((k) => !(k in delegateSchema.properties));
    assert.deepEqual(missing, [], "chaves de delegate ausentes no schema seriam rejeitadas pelo Pi");
    assert.ok("acceptance" in delegateSchema.properties);
  } finally {
    h.restore();
  }
});

test("orch_plan_create aceita spec + tickets + target e mantém origem e acceptance", async () => {
  const h = setup();
  try {
    const schema = h.f.schemaOf("orch_plan") as { properties: Record<string, unknown> };
    assert.ok("spec" in schema.properties);
    assert.ok("tickets" in schema.properties);
    assert.ok("target" in schema.properties);
    await h.f.call("orch_plan", {
      action: "create",
      id: "plano-spec-runtime",
      title: "Plano ligado à spec",
      spec: PLAN_SPEC,
      tickets: [PLAN_TICKET],
      target: PLAN_TARGET,
    });
    const plan = new PlanStore(join(h.stateDir, "plans")).show("plano-spec-runtime");
    assert.equal(plan.items[0].delegate?.source, ACC_SOURCE);
    assert.deepEqual(plan.items[0].delegate?.acceptance, ["cenário concluído"]);
    assert.deepEqual(plan.items[0].depends_on, []);
  } finally {
    h.restore();
  }
});

test("#331 orch_plan_create aceita ticket direct-pr sem source quando a spec está em texto", async () => {
  const h = setup();
  try {
    const ticketWithoutSource = { ...PLAN_TICKET, source: undefined };
    await h.f.call("orch_plan", {
      action: "create",
      id: "sem-source",
      title: "Plano ligado à spec",
      spec: PLAN_SPEC,
      tickets: [ticketWithoutSource],
      target: PLAN_TARGET,
    });
    assert.equal(existsSync(join(h.stateDir, "plans", "sem-source.json")), true);
  } finally {
    h.restore();
  }
});

test("orch_plan_create rejeita o trio spec/tickets/target incompleto ou junto com items", async () => {
  const h = setup();
  try {
    await assert.rejects(
      h.f.call("orch_plan", {
        action: "create",
        id: "sem-target",
        title: "x",
        spec: PLAN_SPEC,
        tickets: [PLAN_TICKET],
      }),
      /target/,
    );
    await assert.rejects(
      h.f.call("orch_plan", {
        action: "create",
        id: "ambiguous",
        title: "x",
        items: [{ title: "x" }],
        spec: PLAN_SPEC,
        tickets: [PLAN_TICKET],
        target: PLAN_TARGET,
      }),
      /mutuamente exclusivos/,
    );
  } finally {
    h.restore();
  }
});

test("orch_plan_create no runtime recusa cada falha do gate com código e item", async () => {
  const h = setup();
  try {
    const cases = [
      {
        id: "spec-draft",
        spec: renderSpec(PLAN_SPEC_BODY, "draft"),
        tickets: [PLAN_TICKET],
        code: "spec_not_approved",
      },
      {
        id: "horizontal",
        spec: PLAN_SPEC,
        tickets: [{ ...PLAN_TICKET, title: "Criar tabela de dados" }],
        code: "horizontal_slice",
      },
      {
        id: "cycle",
        spec: PLAN_SPEC,
        tickets: [
          PLAN_TICKET,
          { ...PLAN_TICKET, id: "segundo", title: "Segundo comportamento", blocked_by: ["comportamento"] },
        ].map((t, i) => (i === 0 ? { ...t, blocked_by: ["segundo"] } : t)),
        code: "dependency_cycle",
      },
      {
        id: "uncovered",
        spec: PLAN_SPEC,
        tickets: [{ ...PLAN_TICKET, requirements: [] }],
        code: "uncovered_requirement",
      },
    ];
    for (const item of cases) {
      await assert.rejects(
        h.f.call("orch_plan", {
          action: "create",
          id: `gate-${item.id}`,
          title: "Plano ligado à spec",
          spec: item.spec,
          tickets: item.tickets,
          target: PLAN_TARGET,
        }),
        new RegExp(
          `${item.code}.*${item.id === "spec-draft" ? "draft" : item.id === "uncovered" ? "R1" : item.id === "cycle" ? "comportamento" : "comportamento"}`,
        ),
      );
      assert.equal(existsSync(join(h.stateDir, "plans", `gate-${item.id}.json`)), false);
    }
  } finally {
    h.restore();
  }
});

test("direct-pr sem acceptance é recusado ao criar o plano, sem gravar", async () => {
  const h = setup();
  try {
    const items = [{ title: "#224", delegate: acceptanceDelegate(h.project, { acceptance: undefined }) }];
    await assert.rejects(
      h.f.call("orch_plan", { action: "create", id: "sem-criterio", title: "x", items }),
      /acceptance/,
    );
    assert.equal(existsSync(join(h.stateDir, "plans", "sem-criterio.json")), false, "nada é gravado");
  } finally {
    h.restore();
  }
});

test("direct-push com critérios é aceito em plano e gera ticket sem open_pr", async () => {
  const h = setup();
  try {
    const items = [{ title: "#224", delegate: acceptanceDelegate(h.project, { mode: "direct-push" }) }];
    await h.f.call("orch_plan", { action: "create", id: "direct-push", title: "x", items });
    await h.f.call("orch_plan", { action: "approve", id: "direct-push" });
    const task = h.tasks()[0];
    const ticket = JSON.parse(readFileSync(join(dirname(task.brief_path), TICKET_FILE), "utf8")) as {
      mode: string;
      allowed_actions: string[];
    };
    assert.equal(ticket.mode, "direct-push");
    assert.deepEqual(ticket.allowed_actions, ["create_branch", "commit", "push"]);
  } finally {
    h.restore();
  }
});

test("direct-pr com critério em branco é recusado ao criar o plano", async () => {
  const h = setup();
  try {
    const items = [
      { title: "#224", delegate: acceptanceDelegate(h.project, { acceptance: ["npm test verde", "  "] }) },
    ];
    await assert.rejects(
      h.f.call("orch_plan", { action: "create", id: "criterio-vazio", title: "x", items }),
      /acceptance\[1\]/,
    );
    assert.equal(existsSync(join(h.stateDir, "plans", "criterio-vazio.json")), false);
  } finally {
    h.restore();
  }
});

test("integração: create → approve → launchReady → delegate grava ticket.json válido com os critérios do item", async () => {
  const h = setup();
  try {
    const items = [{ title: "#224", delegate: acceptanceDelegate(h.project) }];
    await h.f.call("orch_plan", { action: "create", id: "com-criterio", title: "Com critério", items });
    await h.f.call("orch_plan", { action: "approve", id: "com-criterio" });

    assert.equal(h.tasks().length, 1, "o item é lançado ao aprovar");
    const task = h.tasks()[0];
    const file = join(dirname(task.brief_path), TICKET_FILE);
    assert.ok(existsSync(file), "ticket.json gravado na pasta da tarefa");
    const ticket = parseExecutionTicket(readJson(file));
    assert.equal(ticket.task_id, task.task_id);
    assert.equal(ticket.status, "ready");
    assert.equal(ticket.mode, "direct-pr");
    assert.deepEqual(
      ticket.acceptance.map((a) => a.text),
      ACC_CRITERIA,
    );
    assert.equal(ticket.origin.source, ACC_SOURCE);
    assert.equal(new PlanStore(join(h.stateDir, "plans")).show("com-criterio").items[0].status, "in_progress");
  } finally {
    h.restore();
  }
});

test("report sem acceptance é aceito e lança sem ticket.json (legado de relatório preservado)", async () => {
  const h = setup();
  try {
    const items = [
      {
        title: "#224 pesquisa",
        delegate: acceptanceDelegate(h.project, {
          mode: "report",
          acceptance: undefined,
          request: "Pesquise a issue #224.",
        }),
      },
    ];
    await h.f.call("orch_plan", { action: "create", id: "relatorio", title: "Relatório", items });
    await h.f.call("orch_plan", { action: "approve", id: "relatorio" });

    assert.equal(h.tasks().length, 1, "item report é lançado sem critérios");
    assert.equal(existsSync(join(dirname(h.tasks()[0].brief_path), TICKET_FILE)), false);
  } finally {
    h.restore();
  }
});

// keep: #308 E2E pelo ponto de entrada real (orch_plan/tools): aprovação única restringe por item e persiste após reinício.
test("#308 E2E: aprovação única restringe o item lançado, grava ticket com authority restrita e não relança após reinício", async () => {
  const h = setup();
  try {
    const items = plannedItems([224, 225], h.project);
    await h.f.call("orch_plan", { action: "create", id: "auth-e2e", title: "Autorização E2E", items });
    const [first, second] = new PlanStore(join(h.stateDir, "plans")).show("auth-e2e").items.map((i) => i.id);
    await h.f.call("orch_plan", {
      action: "approve",
      id: "auth-e2e",
      auto_merge: true,
      max_risk: "L1",
      operations: { integrate: false, publish: false, items: [first] },
    });
    assert.equal(h.tasks().length, 1, "só o item autorizado é lançado");
    const task = h.tasks()[0];
    const raw = JSON.parse(readFileSync(join(dirname(task.brief_path), "ticket.json"), "utf8")) as {
      authority: { integrate: boolean };
      allowed_actions: string[];
    };
    // keep: o gate de execução lê o ticket pelo parser; validar só o JSON bruto deixou passar um ticket inválido (issue #308).
    const parsed = parseExecutionTicket(
      JSON.parse(readFileSync(join(dirname(task.brief_path), "ticket.json"), "utf8")),
    );
    assert.equal(parsed.authority.integrate, false, "integrate restrito chega ao ticket e passa no parser");
    assert.deepEqual(raw.allowed_actions, ["create_branch"], "publish restrito tira commit, push e PR");
    const stored = JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8")) as {
      tasks: Record<string, { auto_merge?: boolean; max_risk?: string }>;
    };
    assert.equal(stored.tasks[task.task_id].auto_merge, false, "auto_merge efetivo fica false");
    assert.equal(stored.tasks[task.task_id].max_risk, "L1", "teto chega à tarefa");

    // keep: reinício = nova leitura do disco pelo PlanStore e novo registro da extensão sobre o mesmo state dir.
    const reopenedPlan = new PlanStore(join(h.stateDir, "plans")).show("auth-e2e");
    assert.equal(reopenedPlan.state, "approved");
    assert.deepEqual(reopenedPlan.operations, { integrate: false, publish: false, items: [first] });
    assert.equal(reopenedPlan.items.find((i) => i.id === first)?.task_id, task.task_id);
    assert.equal(reopenedPlan.items.find((i) => i.id === second)?.task_id, null, "item fora da lista segue sem tarefa");
    orchestratorExtension(h.f.pi);
    await h.f.call("orch_plan", { action: "show", id: "auth-e2e" });
    assert.equal(h.tasks().length, 1, "novo registro da extensão não relança nada");
  } finally {
    h.restore();
  }
});

test("orch_plan create orienta campos conflitantes e rota direta com items", async () => {
  const h = setup();
  try {
    await assert.rejects(
      h.f.call("orch_plan", {
        action: "create",
        id: "x",
        title: "t",
        items: [{ title: "a" }],
        target: PLAN_TARGET,
      }),
      (err: Error) => /mutuamente exclusivos/.test(err.message) && /remova target/.test(err.message),
    );
    await assert.rejects(
      h.f.call("orch_plan", {
        action: "create",
        plan: "meu-plano",
        title: "t",
      }),
      (err: Error) => /create exige id e title/.test(err.message) && /plan/.test(err.message),
    );
    await assert.rejects(
      h.f.call("orch_plan", {
        action: "create",
        id: "x",
        title: "t",
      }),
      (err: Error) =>
        /forneça items ou o trio spec\/tickets\/target/.test(err.message) && /action: 'create'/.test(err.message),
    );
  } finally {
    h.restore();
  }
});
