import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headlessEnvArgs } from "../src/orchestrator/worker-env.ts";

// keep: RED da identidade do worker headless: sem PI_ORCH_* no ambiente do pi, a extensão do worker não grava acks nem relatórios.
test("o comando headless leva a identidade da tarefa (ROLE, TASK_ID, TASK_DIR, STATE_DIR, TOOL_POLICY) ao pi", () => {
  const dir = mkdtempSync(join(tmpdir(), "hwi-"));
  try {
    const args = headlessEnvArgs({
      taskId: "t-1",
      taskDir: join(dir, "tasks", "t-1"),
      stateDir: dir,
      toolPolicy: "{}",
    });
    assert.ok(args.includes("PI_ORCH_ROLE=worker"));
    assert.ok(args.includes("PI_ORCH_TASK_ID=t-1"));
    assert.ok(args.includes(`PI_ORCH_TASK_DIR=${join(dir, "tasks", "t-1")}`));
    assert.ok(args.includes(`PI_ORCH_STATE_DIR=${dir}`));
    assert.ok(args.some((a) => a.startsWith("PI_ORCH_TOOL_POLICY=")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
