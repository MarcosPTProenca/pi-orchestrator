import type { Mode } from "./intake.ts";

// keep: padrão restritivo; servidores MCP só entram por liberação explícita da tarefa (allowed_tools).
const BASE_TOOLS: Record<Mode, string[]> = {
  report: ["read", "bash", "grep", "find", "ls"],
  design: ["read", "bash", "grep", "find", "ls"],
  "direct-pr": ["read", "bash", "edit", "write", "grep", "find", "ls"],
  "direct-push": ["read", "bash", "edit", "write", "grep", "find", "ls"],
};

const ORCH_TOOLS = ["orch_report", "orch_ask", "orch_mark_tdd", "orch_submit_plan", "orch_request_replan"];

const READ_ONLY_EXCLUDED = ["edit", "write", "code_writer"];

const ALWAYS_EXCLUDED = [
  "AskUserQuestion",
  "ask_question",
  "orch_delegate",
  "orch_fix_red_prs",
  "orch_locate_project",
  "orch_status",
  "orch_inbox",
  "orch_logs",
  "orch_history",
  "orch_send",
  "orch_relaunch",
  "orch_plan",
  "orch_scope_verdict",
  "orch_close",
  "orch_merge",
  "orch_usage",
  "orch_cancel",
  "orch_review_verdict",
];

const RELEASE_RE = /^mcp__[A-Za-z0-9_-]+__(\*|[A-Za-z0-9_-]+)$/;

export const isToolRelease = (entry: string): boolean => RELEASE_RE.test(entry);

export function invalidToolRelease(entries: string[]): string | null {
  const bad = entries.find((e) => !isToolRelease(e));
  return bad === undefined
    ? null
    : `allowed_tools inválido: ${bad} (use mcp__<servidor>__* ou mcp__<servidor>__<ferramenta>)`;
}

export function workerToolSet(mode: Mode, releases: string[]): string[] {
  return [...new Set([...BASE_TOOLS[mode], ...ORCH_TOOLS, ...releases])];
}

export function workerExcludedTools(mode: Mode, releases: string[]): string[] {
  const readOnly = mode === "report" || mode === "design" ? READ_ONLY_EXCLUDED : [];
  const mcp = releases.length === 0 ? ["mcp__*"] : [];
  return [...new Set([...ALWAYS_EXCLUDED, ...readOnly, ...mcp])];
}

export interface ToolPolicy {
  mode: Mode;
  excluded?: string[];
  released?: string[];
  allowed?: string[];
}

export function makeToolPolicy(mode: Mode, releases: string[]): ToolPolicy {
  return {
    mode,
    excluded: workerExcludedTools(mode, releases),
    released: [...new Set(releases)],
  };
}

// keep: herda o Pi global (subagent, pesquisa web, docs, etc.) e usa --exclude-tools só para remover coordenação, interação direta e edição em leitura.
export function workerToolArgs(mode: Mode, releases: string[]): string[] {
  const excluded = workerExcludedTools(mode, releases).join(",");
  return releases.length === 0 ? ["--no-mcp", "--exclude-tools", excluded] : ["--exclude-tools", excluded];
}

function matches(name: string, pattern: string): boolean {
  if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
  return name === pattern;
}

const mcpReleaseHint = (toolName: string, mode: Mode): string =>
  `ferramenta ${toolName} não liberada para o modo ${mode}. Para liberar um servidor ou ferramenta, a tarefa deve pedir allowed_tools (ex.: mcp__plane__*).`;

// keep: a mensagem diz o motivo e o caminho de liberação; "tool not found" genérico não orienta o modelo.
export function toolCallBlockReason(toolName: string, policy: ToolPolicy): string | null {
  if (policy.excluded !== undefined || policy.released !== undefined) {
    if (toolName.startsWith("mcp__")) {
      return (policy.released ?? []).some((p) => matches(toolName, p)) ? null : mcpReleaseHint(toolName, policy.mode);
    }
    return (policy.excluded ?? []).some((p) => matches(toolName, p))
      ? `ferramenta ${toolName} não liberada para o modo ${policy.mode}.`
      : null;
  }
  if (Array.isArray(policy.allowed)) {
    return policy.allowed.some((p) => matches(toolName, p))
      ? null
      : `${mcpReleaseHint(toolName, policy.mode)} Permitidas: ${policy.allowed.join(", ")}.`;
  }
  return "política de ferramentas inválida: chamada bloqueada";
}
