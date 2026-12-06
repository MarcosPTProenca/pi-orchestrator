import { isActive, type TaskRecord, type TaskStatus } from "../shared/contract.ts";
import type { TaskRiskRouteSummary } from "../shared/risk-merge-gate.ts";
import { cacheHitRatio, mergeTurnSummaries, type TurnSummary } from "../shared/usage.ts";

export const DEFAULT_OLD_HOURS = 24;
const RESULT_MAX = 200;
const COMPACT_RESULT_MAX = 120;
const COMPACT_ERROR_MAX = 300;
const LINKS_MAX = 5;

export function linksIn(text: string | null): string[] {
  if (!text) return [];
  const found = text.match(/https?:\/\/[^\s)\]>"']+/g) ?? [];
  return [...new Set(found.map((u) => u.replace(/[.,;:]+$/, "")))].slice(0, LINKS_MAX);
}
export const COMPACT_TERMINAL_LIMIT = 10;
// shortcut: teto fixo por projeto; acima disso a saída perde tarefas abertas (omitted_open), upgrade é paginar
export const COMPACT_OPEN_LIMIT = 50;
const ATTENTION_STATUSES = new Set<TaskStatus>(["failed", "timeout", "lost"]);

export function oldHoursFrom(env: string | undefined): number | undefined {
  if (env === undefined || env.trim() === "") return undefined;
  const n = Number(env);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function ageText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

export interface StatusOptions {
  all?: boolean;
  oldHours?: number;
  projectId?: string;
  taskId?: string;
  fullResult?: boolean;
}

interface StatusRow {
  task_id: string;
  role: string;
  status: TaskStatus;
  age: string;
  updated_at: string;
  question: string | null;
  result: string | null;
  error: string | null;
  links: string[];
  artifacts: string[];
  verification: TaskRecord["verification"];
  model: string | null;
  deadline_at: string | null;
  tokens: number | null;
  cache_hit_ratio: number | null;
  cost_usd: number | null;
  cost_from_provider: boolean | null;
  cache_warm_cost_usd: number | null;
  turns: TurnSummary | null;
  risk_route?: TaskRiskRouteSummary;
}

export interface StatusGroup {
  project_id: string;
  tasks: StatusRow[];
  turns: TurnSummary | null;
}

function isVisible(t: TaskRecord, opts: StatusOptions, now: number, oldMs: number): boolean {
  if (opts.taskId !== undefined) return t.task_id === opts.taskId;
  if (opts.projectId !== undefined && t.project_id !== opts.projectId) return false;
  if (opts.all || isActive(t.status)) return true;
  if (t.status === "cancelled") return false;
  return now - Date.parse(t.updated_at) <= oldMs;
}

function resultText(result: string | null | undefined, fullResult: boolean | undefined): string | null {
  if (result && !fullResult && result.length > RESULT_MAX) return `${result.slice(0, RESULT_MAX - 1)}…`;
  return result ?? null;
}

function costOf(u: NonNullable<TaskRecord["usage"]>): number | null {
  return u.costFromProvider === true || (u.cost ?? 0) > 0 ? (u.cost ?? 0) : null;
}

function rowOf(t: TaskRecord, now: number, fullResult: boolean | undefined): StatusRow {
  const since = isActive(t.status) ? t.created_at : t.updated_at;
  const u = t.usage;
  return {
    task_id: t.task_id,
    role: t.role,
    status: t.status,
    age: ageText(now - Date.parse(since)),
    question: t.question,
    updated_at: t.updated_at,
    result: resultText(t.result, fullResult),
    error: t.error ?? null,
    links: linksIn(t.result),
    artifacts: t.artifacts,
    verification: t.verification ?? null,
    model: t.model,
    deadline_at: t.deadline_at,
    tokens: t.usage?.totalTokens ?? null,
    cache_hit_ratio: u ? cacheHitRatio(u) : null,
    cost_usd: u ? costOf(u) : null,
    cost_from_provider: u ? u.costFromProvider === true : null,
    cache_warm_cost_usd: u ? (u.cacheWarmCost ?? null) : null,
    turns: u?.turns ?? null,
    ...(t.risk_route ? { risk_route: t.risk_route } : {}),
  };
}

export function buildStatus(tasks: TaskRecord[], now: number, opts: StatusOptions): StatusGroup[] {
  const oldMs = (opts.oldHours ?? DEFAULT_OLD_HOURS) * 3_600_000;
  const byProject = new Map<string, StatusRow[]>();
  for (const t of tasks.filter((x) => isVisible(x, opts, now, oldMs))) {
    const list = byProject.get(t.project_id) ?? [];
    list.push(rowOf(t, now, opts.fullResult));
    byProject.set(t.project_id, list);
  }
  return [...byProject.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project_id, rows]) => ({
      project_id,
      tasks: rows,
      turns: mergeTurnSummaries(rows.map((r) => r.turns)),
    }));
}

interface CompactTask {
  task_id: string;
  role: string;
  status: TaskStatus;
  age: string;
  question: string | null;
  result: string | null;
  error: string | null;
  artifacts: string[];
  links: string[];
  verification: TaskRecord["verification"];
  tokens: number | null;
  cost_usd: number | null;
  turns: TurnSummary | null;
  deadline_at: string | null;
  risk_route?: TaskRiskRouteSummary;
}

export interface CompactGroup {
  project_id: string;
  counts: Record<string, number>;
  tasks: CompactTask[];
  omitted_open: number;
  omitted_terminal: number;
}

const isAttention = (r: StatusRow): boolean =>
  ATTENTION_STATUSES.has(r.status) ||
  r.verification?.verdict === "rejected" ||
  r.verification?.verdict === "unverified";

export function compactStatus(groups: StatusGroup[]): CompactGroup[] {
  return groups.map((g) => {
    const counts: Record<string, number> = {};
    for (const r of g.tasks) counts[r.status] = (counts[r.status] ?? 0) + 1;
    const open = g.tasks
      .filter((r) => isActive(r.status) || r.status === "blocked")
      .sort(
        (a, b) =>
          Number(b.status === "blocked") - Number(a.status === "blocked") ||
          Date.parse(b.updated_at) - Date.parse(a.updated_at),
      );
    const byRecency = (a: StatusRow, b: StatusRow) => Date.parse(b.updated_at) - Date.parse(a.updated_at);
    const terminal = g.tasks.filter((r) => !isActive(r.status) && r.status !== "blocked");
    const alert = terminal.filter(isAttention).sort(byRecency);
    const recent = terminal.filter((r) => !isAttention(r)).sort(byRecency);
    const shownTerminal = [...alert, ...recent.slice(0, COMPACT_TERMINAL_LIMIT)];
    const blocked = open.filter((r) => r.status === "blocked");
    const active = open.filter((r) => r.status !== "blocked");
    const shown = [...blocked, ...active.slice(0, COMPACT_OPEN_LIMIT), ...shownTerminal];
    return {
      project_id: g.project_id,
      counts,
      tasks: shown.map((r) => ({
        task_id: r.task_id,
        role: r.role,
        status: r.status,
        age: r.age,
        question: r.question,
        result:
          r.result && r.result.length > COMPACT_RESULT_MAX ? `${r.result.slice(0, COMPACT_RESULT_MAX - 1)}…` : r.result,
        error: r.error && r.error.length > COMPACT_ERROR_MAX ? `${r.error.slice(0, COMPACT_ERROR_MAX - 1)}…` : r.error,
        artifacts: r.artifacts,
        links: r.links,
        verification: r.verification,
        tokens: r.tokens,
        cost_usd: r.cost_usd,
        turns: r.turns,
        deadline_at: r.deadline_at,
        ...(r.risk_route ? { risk_route: r.risk_route } : {}),
      })),
      omitted_open: Math.max(0, active.length - COMPACT_OPEN_LIMIT),
      omitted_terminal: Math.max(0, terminal.length - shownTerminal.length),
    };
  });
}
