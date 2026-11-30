export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  costFromProvider: boolean;
  costAvailable?: boolean;
}

export function newUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, costFromProvider: false };
}

export const TRIGGER_UNAVAILABLE = "indisponivel";

export interface TurnRecord {
  trigger?: string;
  provider: string | null;
  model: string | null;
  durationMs: number | null;
  ok: boolean | null;
  totalTokens: number;
  cost: number;
}

export interface UsageState {
  total: Usage;
  counted: (number | string)[];
  warm?: Usage;
  warmIds?: string[];
  turns?: TurnRecord[];
}

interface UsageMessage {
  role?: string;
  customType?: string;
  timestamp?: number;
  responseId?: string;
  provider?: string;
  model?: string;
  durationMs?: number;
  stopReason?: string;
  usage?: Partial<Omit<Usage, "cost" | "costFromProvider">> & {
    cost?: { total?: number; totalFromProvider?: boolean };
  };
}

interface Acc {
  seen: Set<number | string>;
  legacy: Set<number>;
  ids: (number | string)[];
  turns: TurnRecord[];
  out: Usage;
  trigger: string;
  providerParts: boolean;
  anyCost: boolean;
}

function keyOf(m: UsageMessage): string | null {
  if (typeof m.responseId === "string" && m.responseId !== "") return `r:${m.responseId}`;
  if (typeof m.timestamp === "number") return `t:${m.timestamp}:${m.provider ?? ""}:${m.model ?? ""}`;
  return null;
}

function triggerFor(m: UsageMessage, current: string): string {
  if (m?.role === "user") return "mensagem-de-usuario";
  if (m?.role === "toolResult") return "ferramenta";
  if (m?.role === "custom") return `extensao:${m.customType ?? "desconhecida"}`;
  return current;
}

function remember(acc: Acc, key: string): void {
  acc.seen.add(key);
  acc.ids.push(key);
}

function alreadyCounted(acc: Acc, key: string | null, ts: number | null): boolean {
  if (key !== null && acc.seen.has(key)) return true;
  if (ts === null || !acc.legacy.has(ts)) return false;
  acc.legacy.delete(ts);
  acc.ids.splice(acc.ids.indexOf(ts), 1);
  if (key !== null) remember(acc, key);
  return true;
}

function okOf(stopReason: string | undefined): boolean | null {
  return stopReason === undefined ? null : stopReason !== "error" && stopReason !== "aborted";
}

function turnOf(m: UsageMessage, u: UsageMessage["usage"], trigger: string): TurnRecord {
  return {
    trigger,
    provider: m.provider ?? null,
    model: m.model ?? null,
    durationMs: typeof m.durationMs === "number" ? m.durationMs : null,
    ok: okOf(m.stopReason),
    totalTokens: u?.totalTokens ?? 0,
    cost: typeof u?.cost?.total === "number" ? u.cost.total : 0,
  };
}

function countMessage(acc: Acc, m: UsageMessage, turnTrigger: string, key: string | null): void {
  if (key !== null) remember(acc, key);
  const u = m.usage ?? {};
  addTokens(acc.out, u);
  if (typeof u.cost?.total === "number") {
    acc.out.cost += u.cost.total;
    acc.anyCost = true;
    acc.providerParts = acc.providerParts && u.cost.totalFromProvider === true;
  }
  acc.turns.push(turnOf(m, m.usage, turnTrigger));
}

export function addNewUsage(
  total: Usage,
  messages: unknown[],
  counted: (number | string)[],
  prevTurns: TurnRecord[] = [],
): UsageState {
  const acc: Acc = {
    seen: new Set(counted),
    legacy: new Set(counted.filter((x): x is number => typeof x === "number")),
    ids: [...counted],
    turns: [...prevTurns],
    out: { ...newUsage(), ...total },
    trigger: TRIGGER_UNAVAILABLE,
    providerParts: total.costFromProvider === true || total.cost === 0,
    anyCost: total.cost > 0,
  };
  for (const m of messages as UsageMessage[]) {
    acc.trigger = triggerFor(m, acc.trigger);
    if (m?.role !== "assistant") continue;
    const turnTrigger = acc.trigger;
    acc.trigger = TRIGGER_UNAVAILABLE;
    const key = keyOf(m);
    const ts = typeof m.timestamp === "number" ? m.timestamp : null;
    if (alreadyCounted(acc, key, ts)) continue;
    countMessage(acc, m, turnTrigger, key);
  }
  acc.out.costFromProvider = acc.anyCost && acc.providerParts;
  return { total: acc.out, counted: acc.ids, turns: acc.turns };
}

export function turnsFromState(prev: UsageState): TurnRecord[] | null {
  if (prev.turns !== undefined) return prev.turns;
  return (prev.counted ?? []).length > 0 ? null : [];
}

export interface TurnSummary {
  turns: number;
  failed: number;
  unknown_status: number;
  duration_ms_total: number;
  duration_samples: number;
  cost: number;
  by_model: Record<string, number>;
  by_trigger: Record<string, number>;
}

export function entriesToMessages(entries: unknown[]): unknown[] {
  return (entries as { type?: string; message?: unknown; customType?: string }[]).flatMap((e) => {
    if (e?.type === "message") return [e.message];
    if (e?.type === "custom_message") return [{ role: "custom", customType: e.customType }];
    return [];
  });
}

function sessionUsage(entries: unknown[]): {
  total: Usage;
  turns: TurnRecord[];
  warm: Usage;
  warmIds: string[];
} {
  const state = addNewUsage(newUsage(), entriesToMessages(entries), []);
  const warm = addCacheWarmUsage({}, entries);
  return { total: state.total, turns: state.turns ?? [], warm: warm.warm, warmIds: warm.warmIds };
}

export function orchestratorUsage(entries: unknown[]): {
  origin: typeof TRIGGER_UNAVAILABLE;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number | null;
  cacheWarmCost: number | null;
  turns: TurnSummary;
} {
  const r = sessionUsage(entries);
  return {
    origin: TRIGGER_UNAVAILABLE,
    input: r.total.input,
    output: r.total.output,
    cacheRead: r.total.cacheRead,
    cacheWrite: r.total.cacheWrite,
    totalTokens: r.total.totalTokens,
    cost: r.total.costFromProvider || r.total.cost > 0 ? r.total.cost : null,
    cacheWarmCost: r.warm.costAvailable === true ? r.warm.cost : null,
    turns: summarizeTurns(r.turns),
  };
}

export function summarizeTurns(turns: TurnRecord[]): TurnSummary {
  const s: TurnSummary = {
    turns: 0,
    failed: 0,
    unknown_status: 0,
    duration_ms_total: 0,
    duration_samples: 0,
    cost: 0,
    by_model: {},
    by_trigger: {},
  };
  for (const t of turns) {
    s.turns++;
    s.cost += t.cost;
    if (t.ok === false) s.failed++;
    if (t.ok === null) s.unknown_status++;
    if (t.durationMs !== null) {
      s.duration_ms_total += t.durationMs;
      s.duration_samples++;
    }
    const key = t.model ?? "desconhecido";
    s.by_model[key] = (s.by_model[key] ?? 0) + 1;
    const trig = t.trigger ?? TRIGGER_UNAVAILABLE;
    s.by_trigger[trig] = (s.by_trigger[trig] ?? 0) + 1;
  }
  return s;
}

export function mergeTurnSummaries(list: (TurnSummary | null | undefined)[]): TurnSummary | null {
  const present = list.filter((x): x is TurnSummary => x !== null && x !== undefined);
  if (present.length === 0) return null;
  const m: TurnSummary = {
    turns: 0,
    failed: 0,
    unknown_status: 0,
    duration_ms_total: 0,
    duration_samples: 0,
    cost: 0,
    by_model: {},
    by_trigger: {},
  };
  for (const s of present) {
    for (const [k, v] of Object.entries(s.by_trigger ?? {})) m.by_trigger[k] = (m.by_trigger[k] ?? 0) + v;
    m.cost += s.cost;
    m.turns += s.turns;
    m.failed += s.failed;
    m.unknown_status += s.unknown_status;
    m.duration_ms_total += s.duration_ms_total;
    m.duration_samples += s.duration_samples;
    for (const [k, v] of Object.entries(s.by_model)) m.by_model[k] = (m.by_model[k] ?? 0) + v;
  }
  return m;
}

interface SessionUsageEntry {
  type?: string;
  id?: string;
  kind?: string;
  usage?: Partial<Omit<Usage, "cost" | "costFromProvider">> & { cost?: { total?: number } };
}

function addTokens(
  out: Usage,
  u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number },
): void {
  out.input += u.input ?? 0;
  out.output += u.output ?? 0;
  out.cacheRead += u.cacheRead ?? 0;
  out.cacheWrite += u.cacheWrite ?? 0;
  out.totalTokens += u.totalTokens ?? 0;
}

export function addCacheWarmUsage(
  prev: { warm?: Usage; warmIds?: string[] },
  entries: unknown[],
): { warm: Usage; warmIds: string[] } {
  const out: Usage = { ...newUsage(), ...(prev.warm ?? {}) };
  const ids = [...(prev.warmIds ?? [])];
  const seen = new Set(ids);
  for (const e of entries as SessionUsageEntry[]) {
    if (e?.type !== "usage" || e.kind !== "cache_warm" || typeof e.id !== "string") continue;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    ids.push(e.id);
    const u = e.usage ?? {};
    addTokens(out, u);
    if (typeof u.cost?.total === "number") {
      out.cost += u.cost.total;
      out.costAvailable = true;
    }
  }
  return { warm: out, warmIds: ids };
}

export function cacheHitRatio(u: Pick<Usage, "input" | "cacheRead" | "cacheWrite">): number | null {
  const denom = u.input + u.cacheRead + u.cacheWrite;
  return denom > 0 ? u.cacheRead / denom : null;
}

export type TurnOrigin = "automatico" | "usuario" | "indisponivel";

export function turnClass(trigger: string | undefined): TurnOrigin {
  if (trigger === "mensagem-de-usuario") return "usuario";
  if (trigger === "ferramenta" || trigger?.startsWith("extensao:")) return "automatico";
  return "indisponivel";
}

export function usageReport(sessions: unknown[][]) {
  let state: UsageState = { total: newUsage(), counted: [], turns: [] };
  let warm: { warm: Usage; warmIds: string[] } = { warm: newUsage(), warmIds: [] };
  for (const entries of sessions) {
    state = addNewUsage(state.total, entriesToMessages(entries), state.counted, state.turns ?? []);
    warm = addCacheWarmUsage(warm, entries);
  }
  const turns = state.turns ?? [];
  const by_origin: Record<TurnOrigin, number> = { automatico: 0, usuario: 0, indisponivel: 0 };
  for (const t of turns) by_origin[turnClass(t.trigger)]++;
  const total = state.total;
  return {
    sessions: sessions.length,
    turns: { ...summarizeTurns(turns), by_origin },
    tokens: {
      input: total.input,
      output: total.output,
      cacheRead: total.cacheRead,
      cacheWrite: total.cacheWrite,
      totalTokens: total.totalTokens,
    },
    cache: {
      hit_ratio: cacheHitRatio(total),
      denominator: total.input + total.cacheRead + total.cacheWrite,
    },
    cost_usd: total.costFromProvider || total.cost > 0 ? total.cost : null,
    cost_from_provider: total.costFromProvider,
    cache_warm_cost_usd: warm.warm.costAvailable === true ? warm.warm.cost : null,
  };
}
