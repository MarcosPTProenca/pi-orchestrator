import assert from "node:assert/strict";
import { test } from "node:test";
import { SAFE_REPLAY_TOOLS, replayPolicyFor } from "../src/durable/replay-policy.ts";

test("#341 ferramentas puras de leitura têm replay safe", () => {
  const safe = [
    "read",
    "grep",
    "find",
    "ls",
    "orch_status",
    "orch_inbox",
    "orch_logs",
    "orch_history",
    "orch_usage",
    "orch_locate_project",
  ];
  for (const name of safe) {
    assert.equal(SAFE_REPLAY_TOOLS.has(name), true, `${name} deve constar em SAFE_REPLAY_TOOLS`);
    assert.equal(replayPolicyFor(name), "safe", `${name} deve ser safe`);
  }
});

test("#341 mutações, bash, orch_plan e tools desconhecidas falham fechado em replay unsafe", () => {
  const unsafe = [
    "orch_send",
    "orch_delegate",
    "orch_cancel",
    "orch_close",
    "orch_merge",
    "orch_relaunch",
    "orch_plan",
    "orch_fix_red_prs",
    "orch_scope_verdict",
    "bash",
    "edit",
    "write",
    "subagent",
    "unknown_tool_xyz",
    "",
  ];
  for (const name of unsafe) {
    assert.equal(replayPolicyFor(name), "unsafe", `${name} deve ser unsafe`);
  }
});
