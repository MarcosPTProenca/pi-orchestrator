import { textOf } from "../src/shared/text-value.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { invalidToolRelease, makeToolPolicy, toolCallBlockReason, workerToolArgs } from "../src/shared/worker-tools.ts";
import workerExtension from "../src/worker/worker-ext.ts";
import { makeHarness } from "./fakes.ts";

type ToolHandler = (event: { toolName: string; input: unknown }) => unknown;

const excludedOf = (args: string[]): string[] => {
  const idx = args.indexOf("--exclude-tools");
  assert.ok(idx >= 0, "esperado --exclude-tools nos argumentos do worker");
  return args[idx + 1].split(",");
};

test("padrão por denylist: report herda Pi global, desliga MCP e exclui edição, AskUserQuestion e coordenação", () => {
  const args = workerToolArgs("report", []);
  assert.equal(args[0], "--no-mcp");
  assert.ok(!args.includes("--tools"), "não deve usar allowlist fechada --tools");
  const excluded = excludedOf(args);
  for (const name of [
    "AskUserQuestion",
    "ask_question",
    "edit",
    "write",
    "code_writer",
    "orch_delegate",
    "orch_plan",
    "orch_merge",
    "orch_review_verdict",
    "mcp__*",
  ]) {
    assert.ok(excluded.includes(name), `${name} deve estar em --exclude-tools`);
  }
  for (const kept of ["read", "bash", "subagent", "web_search", "query-docs", "orch_report", "orch_ask"]) {
    assert.ok(!excluded.includes(kept), `${kept} não deve ser excluída`);
  }
});

test("direct-pr mantém edit, write e ferramentas globais do Pi e continua sem MCP por padrão", () => {
  const args = workerToolArgs("direct-pr", []);
  assert.equal(args[0], "--no-mcp");
  assert.ok(!args.includes("--tools"));
  const excluded = excludedOf(args);
  for (const kept of ["read", "bash", "edit", "write", "code_writer", "subagent", "web_search", "frontend_open"]) {
    assert.ok(!excluded.includes(kept), `${kept} deve continuar disponível no direct-pr`);
  }
  for (const blocked of ["AskUserQuestion", "orch_delegate", "orch_merge", "orch_review_verdict", "mcp__*"]) {
    assert.ok(excluded.includes(blocked), `${blocked} deve continuar bloqueada`);
  }
});

test("liberação explícita de MCP remove --no-mcp e tira mcp__* da denylist, mantendo demais bloqueios", () => {
  const args = workerToolArgs("report", ["mcp__plane__*"]);
  assert.ok(!args.includes("--no-mcp"));
  const excluded = excludedOf(args);
  assert.ok(!excluded.includes("mcp__*"));
  assert.ok(excluded.includes("edit") && excluded.includes("write") && excluded.includes("AskUserQuestion"));
  assert.ok(excluded.includes("orch_delegate"));
});

test("toolCallBlockReason permite Pi global em direct-pr e bloqueia MCP, AskUserQuestion e orch_* de coordenação", () => {
  const policy = makeToolPolicy("direct-pr", []);
  for (const allowed of [
    "read",
    "edit",
    "write",
    "subagent",
    "web_search",
    "fetch_content",
    "query-docs",
    "frontend_open",
    "orch_report",
  ]) {
    assert.equal(toolCallBlockReason(allowed, policy), null, `${allowed} deve passar`);
  }
  const mcpReason = toolCallBlockReason("mcp__plane__workitem", policy);
  assert.ok(mcpReason);
  assert.match(mcpReason, /mcp__plane__workitem não liberada para o modo direct-pr/);
  assert.match(mcpReason, /allowed_tools/);
  assert.ok(toolCallBlockReason("AskUserQuestion", policy));
  assert.ok(toolCallBlockReason("orch_delegate", policy));
  assert.ok(toolCallBlockReason("orch_merge", policy));
  assert.ok(toolCallBlockReason("orch_review_verdict", policy));
});

test("toolCallBlockReason em report bloqueia edit/write/code_writer mas libera leitura e pesquisa global", () => {
  const policy = makeToolPolicy("report", []);
  assert.equal(toolCallBlockReason("read", policy), null);
  assert.equal(toolCallBlockReason("subagent", policy), null);
  assert.equal(toolCallBlockReason("web_search", policy), null);
  assert.ok(toolCallBlockReason("edit", policy));
  assert.ok(toolCallBlockReason("write", policy));
  assert.ok(toolCallBlockReason("code_writer", policy));
});

test("toolCallBlockReason libera mcp__plane__* quando a tarefa liberou", () => {
  const policy = makeToolPolicy("report", ["mcp__plane__*"]);
  assert.equal(toolCallBlockReason("mcp__plane__workitem", policy), null);
  assert.ok(toolCallBlockReason("mcp__github__issue", policy), "outro servidor continua bloqueado");
  assert.ok(toolCallBlockReason("edit", policy), "report continua sem edição");
});

test("allowed_tools aceita só nome de ferramenta MCP", () => {
  assert.equal(invalidToolRelease(["mcp__plane__*", "mcp__plane__workitem"]), null);
  assert.match(invalidToolRelease(["bash"]) ?? "", /allowed_tools inválido: bash/);
  assert.match(invalidToolRelease(["mcp__plane"]) ?? "", /inválido/);
});

test("delegate report: lança com --no-mcp --exclude-tools e política de denylist no ambiente do worker", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "investigate",
    request: "Analise",
    objective: "Analise",
    mode: "report",
  });
  const cmd = (h.herdr.opsOf("runInPane")[0].args as { command: string }).command;
  assert.match(cmd, /-- pi -e \/fake\/worker-ext\.ts -e \/fake\/pr-review\/hook\.ts --no-mcp --exclude-tools /);
  assert.ok(!cmd.includes("--tools "));
  assert.deepEqual(t.released_tools, []);
  const env = (h.herdr.opsOf("createTab")[0].args as { env: Record<string, string> }).env;
  const policy = JSON.parse(env.PI_ORCH_TOOL_POLICY) as {
    mode: string;
    excluded: string[];
    released: string[];
  };
  assert.equal(policy.mode, "report");
  assert.deepEqual(policy.released, []);
  assert.ok(policy.excluded.includes("mcp__*"));
  assert.ok(policy.excluded.includes("edit"));
});

test("delegate report com allowed_tools mcp__plane__*: liberação aparece no lançamento e no registro da tarefa", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "investigate",
    request: "Leia o ticket",
    objective: "Leia o ticket",
    mode: "report",
    allowed_tools: ["mcp__plane__*"],
  });
  const cmd = (h.herdr.opsOf("runInPane")[0].args as { command: string }).command;
  assert.ok(!cmd.includes("--no-mcp"), "com liberação os servidores conectam");
  assert.match(cmd, /--exclude-tools /);
  assert.ok(!cmd.includes("mcp__*"), "wildcard mcp__* sai de --exclude-tools");
  assert.deepEqual(t.released_tools, ["mcp__plane__*"]);
  assert.equal(h.orch.get(t.task_id).released_tools?.[0], "mcp__plane__*");
});

test("allowed_tools inválido recusa a delegação antes de lançar", async () => {
  const h = makeHarness();
  await assert.rejects(
    h.orch.delegate({
      project_path: h.project,
      role: "investigate",
      request: "x",
      objective: "x",
      mode: "report",
      allowed_tools: ["bash"],
    }),
    /allowed_tools inválido/,
  );
  assert.equal(h.herdr.opsOf("runInPane").length, 0);
});

test("regressão direct-pr: continua lançando sem MCP e sem bloquear edit/write", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "fix",
    request: "Corrija",
    objective: "Testes passam",
    mode: "direct-pr",
    branch: "feat/x",
  });
  assert.equal(t.status, "running");
  const cmd = (h.herdr.opsOf("runInPane")[0].args as { command: string }).command;
  assert.match(cmd, /-- pi -e \/fake\/worker-ext\.ts -e \/fake\/pr-review\/hook\.ts --no-mcp --exclude-tools /);
  assert.ok(!cmd.includes("--tools "));
  assert.equal(readFileSync(t.brief_path, "utf8").includes("modo: direct-pr"), true);
});

function withToolPolicy(policy: unknown, fn: (handlers: Record<string, ToolHandler>) => void): void {
  const prev = { role: process.env.PI_ORCH_ROLE, pol: process.env.PI_ORCH_TOOL_POLICY };
  try {
    process.env.PI_ORCH_ROLE = "worker";
    process.env.PI_ORCH_TOOL_POLICY = JSON.stringify(policy);
    const handlers: Record<string, ToolHandler> = {};
    workerExtension({
      on: (name: string, f: ToolHandler) => {
        handlers[name] = f;
      },
      registerTool: () => {},
      registerEntryRenderer: () => {},
      appendEntry: () => {},
    } as never);
    fn(handlers);
  } finally {
    for (const [k, v] of [
      ["PI_ORCH_ROLE", prev.role],
      ["PI_ORCH_TOOL_POLICY", prev.pol],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("handler do worker report bloqueia ferramenta de tracker com a mensagem de política", () => {
  withToolPolicy(makeToolPolicy("report", []), (h) => {
    const r = h.tool_call({ toolName: "mcp__plane__workitem", input: {} }) as { block: boolean; reason: string };
    assert.equal(r.block, true);
    assert.match(textOf(r.reason), /mcp__plane__workitem não liberada para o modo report/);
    assert.equal(h.tool_call({ toolName: "read", input: { path: "x" } }), undefined);
  });
});

test("handler do worker com mcp__plane__* liberado deixa a chamada passar", () => {
  withToolPolicy(makeToolPolicy("report", ["mcp__plane__*"]), (h) => {
    assert.equal(h.tool_call({ toolName: "mcp__plane__workitem", input: {} }), undefined);
  });
});

test("handler do worker com política ilegível bloqueia (fail-closed)", () => {
  const prev = process.env.PI_ORCH_TOOL_POLICY;
  try {
    process.env.PI_ORCH_ROLE = "worker";
    process.env.PI_ORCH_TOOL_POLICY = "{not json";
    const handlers: Record<string, ToolHandler> = {};
    workerExtension({
      on: (n: string, f: ToolHandler) => (handlers[n] = f),
      registerTool: () => {},
      registerEntryRenderer: () => {},
      appendEntry: () => {},
    } as never);
    const r = handlers.tool_call({ toolName: "read", input: {} }) as { block: boolean };
    assert.equal(r.block, true);
  } finally {
    delete process.env.PI_ORCH_ROLE;
    if (prev === undefined) delete process.env.PI_ORCH_TOOL_POLICY;
    else process.env.PI_ORCH_TOOL_POLICY = prev;
  }
});

test("handler do worker libera subagent comum (scout) e bloqueia pr-reviewer e design-critic (#229)", () => {
  withToolPolicy(makeToolPolicy("direct-pr", []), (h) => {
    assert.equal(h.tool_call({ toolName: "subagent", input: { agent: "scout" } }), undefined);
    const dc = h.tool_call({ toolName: "subagent", input: { agent: "design-critic" } }) as {
      block: boolean;
      reason: string;
    };
    assert.equal(dc.block, true);
    assert.match(dc.reason, /design-critic/);
    const pr = h.tool_call({ toolName: "subagent", input: { agent: "pr-reviewer" } }) as {
      block: boolean;
      reason: string;
    };
    assert.equal(pr.block, true);
    assert.match(pr.reason, /pr-reviewer/);
  });
});
