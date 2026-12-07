import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_AUTO_RELAUNCH } from "../src/policy/failure.ts";
import { registerOrchestratorTools, type OrchestratorToolContext } from "../src/orchestrator/tools.ts";

type Executable = {
  parameters: Record<string, unknown>;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    toolCtx?: { ui: { confirm: (title: string, message: string) => Promise<boolean> } },
  ) => unknown;
};
function registeredTools(overrides: Partial<OrchestratorToolContext> = {}) {
  const tools = new Map<string, Executable>();
  registerOrchestratorTools(
    {
      registerTool(tool: Executable & { name: string }) {
        tools.set(tool.name, tool);
      },
    } as unknown as ExtensionAPI,
    { ...overrides } as OrchestratorToolContext,
  );
  return tools;
}

test("tools redundantes são consolidadas nos quatro contratos acordados", () => {
  const tools = registeredTools();
  for (const name of ["orch_plan", "orch_send", "orch_status", "orch_close", "orch_merge"])
    assert.ok(tools.has(name), name);
  for (const name of [
    "orch_plan_create",
    "orch_plan_show",
    "orch_plan_approve",
    "orch_plan_pause",
    "orch_plan_cancel",
    "orch_plan_update",
    "orch_answer",
    "orch_idle",
    "orch_release",
  ])
    assert.ok(!tools.has(name), `${name} deve ser removida`);
});

async function approvePlanWith(params: Record<string, unknown>) {
  const previous = process.env.PI_ORCH_APPROVER_ID;
  process.env.PI_ORCH_APPROVER_ID = "marcos";
  const plan = { id: "p1", title: "Plano", items: [{ id: "1", title: "Item" }] };
  const calls: unknown[][] = [];
  let prompt = "";
  let launches = 0;
  const tool = registeredTools({
    planStore: {
      list: () => ["p1"],
      show: () => plan,
      act: (...args: unknown[]) => {
        calls.push(args);
        return plan;
      },
    } as never,
    assertWritable() {},
    launchReady: () => {
      launches++;
      return Promise.resolve();
    },
  }).get("orch_plan");
  try {
    await tool?.execute("call", { action: "approve", id: "p1", ...params }, undefined, undefined, {
      ui: {
        confirm: (_title, message) => {
          prompt = message;
          return Promise.resolve(true);
        },
      },
    });
    return { prompt, calls, launches };
  } finally {
    if (previous === undefined) delete process.env.PI_ORCH_APPROVER_ID;
    else process.env.PI_ORCH_APPROVER_ID = previous;
  }
}

test("orch_plan exige identidade e confirmação humana antes de aprovar e grava os dados autorizados", async () => {
  const { prompt, calls, launches } = await approvePlanWith({
    auto_merge: true,
    max_risk: "L1",
    operations: { integration_platforms: ["github_pr"] },
  });
  assert.match(prompt, /\"title\":\"Plano\"/);
  assert.match(prompt, /\"cleanup_workers\":true/);
  assert.match(prompt, new RegExp(`\"recovery_budget\":${MAX_AUTO_RELAUNCH}`));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.[5], {
    policy_version: 1,
    approved_by: "marcos",
    approved_at: (calls[0]?.[5] as { approved_at: string }).approved_at,
    item_ids: ["1"],
    close_ticket_on_verified_delivery: false,
    cleanup_workers: true,
    recovery_budget: MAX_AUTO_RELAUNCH,
    integration_platforms: ["github_pr"],
  });
  assert.equal(launches, 1);
});

test("orch_plan respeita cleanup_workers=false e recovery_budget=0 quando passados explicitamente", async () => {
  const { prompt, calls } = await approvePlanWith({
    operations: { cleanup_workers: false, recovery_budget: 0 },
  });
  assert.match(prompt, /\"cleanup_workers\":false/);
  assert.match(prompt, /\"recovery_budget\":0/);
  assert.equal((calls[0]?.[5] as { cleanup_workers: boolean }).cleanup_workers, false);
  assert.equal((calls[0]?.[5] as { recovery_budget: number }).recovery_budget, 0);
});

test("orch_plan falha fechado sem identidade e sem max_risk para integração", async () => {
  const previous = process.env.PI_ORCH_APPROVER_ID;
  delete process.env.PI_ORCH_APPROVER_ID;
  let confirms = 0;
  let acts = 0;
  const tools = registeredTools({
    planStore: {
      list: () => [],
      show: () => ({ id: "p1", title: "Plano", items: [{ id: "1", title: "Item" }] }),
      act: () => {
        acts++;
        return {} as never;
      },
    } as never,
    assertWritable() {},
  });
  const tool = tools.get("orch_plan");
  const context = {
    ui: {
      confirm: () => {
        confirms++;
        return Promise.resolve(true);
      },
    },
  };
  try {
    await assert.rejects(
      async () => await tool?.execute("call", { action: "approve", id: "p1" }, undefined, undefined, context),
      /PI_ORCH_APPROVER_ID/,
    );
    process.env.PI_ORCH_APPROVER_ID = "marcos";
    await assert.rejects(
      async () =>
        await tool?.execute(
          "call",
          { action: "approve", id: "p1", operations: { integrate: true } },
          undefined,
          undefined,
          context,
        ),
      /max_risk obrigatório/,
    );
    await assert.rejects(
      async () =>
        await tool?.execute(
          "call",
          { action: "approve", id: "p1", operations: { integrate: true }, max_risk: "L1" },
          undefined,
          undefined,
          context,
        ),
      /integration_platforms obrigatório/,
    );
    assert.equal(confirms, 0);
    assert.equal(acts, 0);
  } finally {
    if (previous === undefined) delete process.env.PI_ORCH_APPROVER_ID;
    else process.env.PI_ORCH_APPROVER_ID = previous;
  }
});

test("orch_plan expõe as seis ações e exige action", () => {
  const schema = registeredTools().get("orch_plan")?.parameters as {
    properties: { action: { enum: string[] }; [key: string]: unknown };
    required: string[];
  };
  assert.deepEqual(schema.properties.action.enum, ["create", "show", "approve", "pause", "cancel", "update"]);
  assert.ok(schema.required.includes("action"));
});

test("orch_status, orch_close e orch_send expõem os parâmetros consolidados", () => {
  const tools = registeredTools();
  const keys = (name: string) => Object.keys(tools.get(name)?.parameters.properties ?? {});
  assert.ok(keys("orch_status").includes("idle"));
  assert.ok(keys("orch_close").includes("action"));
  assert.ok(keys("orch_send").includes("ask_id"));
});

test("orch_send encaminha resposta blocked para o fluxo de resposta e orch_close release preserva operação", async () => {
  const calls: string[] = [];
  const orch = {
    get: () => ({ status: "blocked" }),
    send: (taskId: string, text: string, askId?: string) => {
      calls.push(`send:${taskId}:${text}:${askId ?? "sem-id"}`);
      return Promise.resolve({ task_id: taskId, status: "running" });
    },
    release: (taskId: string) => {
      calls.push(`release:${taskId}`);
      return { task_id: taskId, status: "done", worktree_note: null };
    },
  };
  const tools = registeredTools({
    orch: orch as never,
    assertWritable() {},
    maxActive: 10,
  });
  await tools.get("orch_send")?.execute("call", { task_id: "t-1", text: "prossiga" });
  await tools.get("orch_close")?.execute("call", { task_id: "t-1", action: "release" });
  assert.deepEqual(calls, ["send:t-1:prossiga:sem-id", "release:t-1"]);
});
