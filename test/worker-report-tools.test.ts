import { readJson } from "./fakes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendCommand, appendMark, EVIDENCE_FILE, type Evidence } from "../src/shared/execution-evidence.ts";
import workerExtension from "../src/worker/worker-ext.ts";

function runWorkerSetup(
  dir: string,
  taskId: string,
  policy: string,
  fn: (
    tools: Record<string, { execute: (...args: unknown[]) => Promise<unknown> }>,
    handlers: Record<string, (...args: unknown[]) => unknown>,
  ) => Promise<void>,
): Promise<void> {
  const previous = {
    role: process.env.PI_ORCH_ROLE,
    taskId: process.env.PI_ORCH_TASK_ID,
    taskDir: process.env.PI_ORCH_TASK_DIR,
    policy: process.env.PI_ORCH_TOOL_POLICY,
  };
  const tools: Record<string, { execute: (...args: unknown[]) => Promise<unknown> }> = {};
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};
  process.env.PI_ORCH_ROLE = "worker";
  process.env.PI_ORCH_TASK_ID = taskId;
  process.env.PI_ORCH_TASK_DIR = dir;
  process.env.PI_ORCH_TOOL_POLICY = policy;
  workerExtension({
    on: (ev: string, h: (...args: unknown[]) => unknown) => {
      handlers[ev] = h;
    },
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
      tools[tool.name] = tool;
    },
    registerEntryRenderer: () => {},
    appendEntry: () => {},
  } as never);
  return fn(tools, handlers).finally(() => {
    for (const [key, value] of Object.entries({
      PI_ORCH_ROLE: previous.role,
      PI_ORCH_TASK_ID: previous.taskId,
      PI_ORCH_TASK_DIR: previous.taskDir,
      PI_ORCH_TOOL_POLICY: previous.policy,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("orch_report registra as ferramentas MCP liberadas pela política da tarefa", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-report-tools-"));
  try {
    await runWorkerSetup(
      dir,
      "t-report-tools",
      JSON.stringify({ mode: "report", allowed: ["read", "bash", "mcp__plane__*"] }),
      async (tools) => {
        await tools.orch_report.execute("call-1", { status: "done", result: "ok" });
        const report = readJson<{ released_tools?: string[] }>(join(dir, "report.json"));
        assert.deepEqual(report.released_tools, ["mcp__plane__*"]);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("orch_report grava execution-evidence.json antes de report.json sem depender de agent_end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-report-evidence-"));
  try {
    writeFileSync(
      join(dir, "ticket.json"),
      JSON.stringify({
        schema_version: 1,
        task_id: "t-ev-race",
        attempt_id: "a-1",
        head_sha: null,
        origin: { source: null, base_sha: "b0", references: [] },
        project: { path: dir, id: "p" },
        role: "r",
        mode: "direct-pr",
        model: null,
        objective: "obj",
        request: "req",
        scope: [],
        authority: { execute_plan: true, integrate: false },
        allowed_actions: [],
        status: "ready",
        clarification: null,
        acceptance: [{ id: "AC-1", text: "teste verde" }],
        artifacts: { report_path: join(dir, "report.json") },
        validation: { schema_version: 1, commands: ["node --test a.test.ts"], exceptions: [] },
      }),
    );
    writeFileSync(
      join(dir, "implementation-plan.json"),
      JSON.stringify({ kind: "bug", test_seams: [{ name: "S1" }], steps: [{ id: "1" }] }),
    );
    appendCommand(dir, { command: "node --test a.test.ts", exit_code: 1, at: "2026-12-07T00:00:00Z", excerpt: "" });
    appendCommand(dir, { command: "node --test a.test.ts", exit_code: 0, at: "2026-12-07T00:00:01Z", excerpt: "" });
    appendMark(dir, { seam: "S1", phase: "red", command_index: 0 });
    appendMark(dir, { seam: "S1", phase: "green", command_index: 1 });
    await runWorkerSetup(
      dir,
      "t-ev-race",
      JSON.stringify({ mode: "direct-pr", allowed: [] }),
      async (tools, handlers) => {
        const entries = [
          { type: "message", message: { role: "user", content: '<skill name="implement" location="/s">' } },
        ];
        handlers.session_start({}, { sessionManager: { getSessionFile: () => "", getEntries: () => entries } });
        await tools.orch_report.execute("call-1", { status: "done", result: "ok" });
        assert.equal(
          existsSync(join(dir, EVIDENCE_FILE)),
          true,
          "execution-evidence.json deve existir antes de agent_end",
        );
        const ev = readJson<Evidence>(join(dir, EVIDENCE_FILE));
        assert.equal(ev.complete, true);
        assert.equal(ev.skill.loaded, true);
        assert.equal(ev.tdd.seams.length, 1);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
