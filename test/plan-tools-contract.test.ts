import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workerExtension from "../src/worker/worker-ext.ts";
import { REPORT_STATUSES } from "../src/shared/contract.ts";

type Tool = {
  parameters: Record<string, unknown>;
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
};

function workerTools(): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  const previous = ["PI_ORCH_ROLE", "PI_ORCH_TASK_ID", "PI_ORCH_TASK_DIR"].map(
    (key) => [key, process.env[key]] as const,
  );
  const taskDir = mkdtempSync(join(tmpdir(), "plan-tool-contract-"));
  process.env.PI_ORCH_ROLE = "worker";
  process.env.PI_ORCH_TASK_ID = "task-test";
  process.env.PI_ORCH_TASK_DIR = taskDir;
  try {
    workerExtension({
      on: () => {},
      registerTool: (tool: { name: string; parameters: Record<string, unknown>; execute: Tool["execute"] }) => {
        tools[tool.name] = tool;
      },
      registerEntryRenderer: () => {},
      appendEntry: () => {},
    } as never);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(taskDir, { recursive: true, force: true });
  }
  return tools;
}

test("orch_submit_plan publica schema completo do ImplementationPlan submetido", () => {
  const schema = workerTools().orch_submit_plan.parameters.properties as {
    plan: { properties: Record<string, { type?: string; properties?: Record<string, unknown> }> };
  };
  assert.deepEqual(
    Object.keys(schema.plan.properties).sort(),
    [
      "approach",
      "base_sha",
      "blockers",
      "criteria",
      "deviations",
      "diagnosis",
      "expected_tests",
      "head_sha",
      "kind",
      "problem",
      "rejected_alternatives",
      "replan_if",
      "reproduction",
      "risks",
      "schema_version",
      "steps",
      "task_id",
      "test_seams",
      "ticket_fingerprint",
      "attempt_id",
    ].sort(),
  );
  assert.deepEqual(schema.plan.properties.kind, {
    type: "string",
    enum: ["bug", "feature", "change"],
    description: "Tipo de trabalho.",
  });
});

test("orch_report schema enum permanece alinhado ao validador compartilhado", () => {
  const report = workerTools().orch_report.parameters;
  const properties = report.properties as { status: { enum: string[] } };
  assert.deepEqual(properties.status.enum, REPORT_STATUSES);
  assert.deepEqual(report.required, ["status", "result"]);
});

test("orch_submit_plan sem ticket indica como continuar", async () => {
  const result = await workerTools().orch_submit_plan.execute("call", { plan: {} });
  assert.match(result.content[0].text, /ticket\.json/);
  assert.match(result.content[0].text, /orch_report/);
});
