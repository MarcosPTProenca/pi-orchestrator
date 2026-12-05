export const SAFE_REPLAY_TOOLS = new Set<string>([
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
]);

export function replayPolicyFor(toolName: string): "safe" | "unsafe" {
  return SAFE_REPLAY_TOOLS.has(toolName) ? "safe" : "unsafe";
}
