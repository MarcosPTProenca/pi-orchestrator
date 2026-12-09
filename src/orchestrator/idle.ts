import { isActive, type TaskRecord } from "../shared/contract.ts";
import type { PaneInfo } from "../shared/herdr.ts";
import { isPrWatched, prUrlOf } from "./pr-watch.ts";

export interface IdleSurface {
  task_id: string;
  project_id: string;
  updated_at: string;
  projected: boolean;
  backend?: "herdr" | "headless";
  status?: TaskRecord["status"];
  idle_reason?: string;
}

export interface IdleOptions {
  now?: number;
  prIdleAfterMs?: number;
}

export interface LiveSurfaces {
  tabIds: Set<string>;
  panes: PaneInfo[];
}

const DEFAULT_PR_IDLE_MIN = 10;

export function prIdleMsFrom(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) && n > 0 ? Math.round(n * 60_000) : DEFAULT_PR_IDLE_MIN * 60_000;
}

export function deadTabTaskIds(tasks: TaskRecord[], live: LiveSurfaces): string[] {
  if (live.tabIds.size === 0 || live.panes.length === 0) return [];
  return tasks
    .filter(
      (t) =>
        !isActive(t.status) &&
        t.status !== "planned" &&
        t.tab_id !== "" &&
        !live.tabIds.has(t.tab_id) &&
        !live.panes.some((p) => p.pane_id === t.pane_id),
    )
    .map((t) => t.task_id);
}

function findConfirmedPane(t: TaskRecord, live: LiveSurfaces): PaneInfo | null {
  // keep: ids de tab são posicionais e podem ser reutilizados; sem conferir pane e terminal, a aba de outra tarefa seria tomada.
  if (!live.tabIds.has(t.tab_id)) return null;
  return live.panes.find((p) => p.pane_id === t.pane_id && p.terminal_id === t.terminal_id) ?? null;
}

function isDeadAgentPane(pane: PaneInfo): boolean {
  return pane.agent_status === "unknown" || (pane.agent !== null && pane.agent !== "pi");
}

function prIdleReason(t: TaskRecord, pane: PaneInfo, opts?: IdleOptions): string | null {
  if (isDeadAgentPane(pane)) return null;
  if (opts?.prIdleAfterMs === undefined)
    return "aguarda merge da PR; o orquestrador fecha a aba quando ela for mergeada";
  if (pane.agent_status === "working") return "worker ainda ativo na PR";
  return prIdleByAge(t, opts, "aguarda merge da PR; o orquestrador fecha a aba quando ela for mergeada");
}

function idleReasonFor(t: TaskRecord, pane: PaneInfo | null): string | undefined {
  if (pane && isDeadAgentPane(pane)) return "pane sem pi ativo";
  if (t.status === "done" && prUrlOf(t) !== null) return "PR aberta ociosa";
  return undefined;
}

const STALE_SURFACE_REASON = "tab ou pane não confere mais com a tarefa no Herdr";

// keep: a regra de tempo da PR ociosa é a mesma para os dois backends; só a checagem de pane é exclusiva do Herdr.
function prIdleByAge(t: TaskRecord, opts: IdleOptions | undefined, texto: string): string | null {
  if (opts?.prIdleAfterMs === undefined) return texto;
  const updated = Date.parse(t.updated_at);
  const now = opts.now ?? Date.now();
  if (Number.isFinite(updated) && now - updated >= opts.prIdleAfterMs) return null;
  return texto;
}

function prIdleReasonHeadless(t: TaskRecord, opts?: IdleOptions): string | null {
  return prIdleByAge(t, opts, "aguarda merge da PR; o orquestrador fecha o worker quando ela for mergeada");
}

export function whyNotIdle(t: TaskRecord, live: LiveSurfaces, opts?: IdleOptions): string | null {
  if (t.status === "blocked") return "aguarda decisão";
  if (isActive(t.status)) return `ainda em andamento (${t.status})`;
  if (t.status === "planned") return "ainda não iniciada";
  if (t.status === "cancelled") return "cancelada (a tab já foi fechada pelo cancelamento)";
  if (!t.notified) return "resultado ainda não entregue ao usuário";
  // keep: worker headless não tem aba no Herdr; a avaliação de PR aberta não depende de superfície, só de a tarefa estar done com PR.
  // keep: sem PR a acompanhar (mergeada, fechada, failed, lost) não há o que cobrar de worker headless; senão o aviso repetiria para sempre.
  if (t.backend === "headless")
    return isPrWatched(t) ? prIdleReasonHeadless(t, opts) : "sem PR aberta para acompanhar (worker headless, sem aba)";
  if (!t.tab_id) return "sem tab registrada";
  const pane = findConfirmedPane(t, live);
  if (!pane) return STALE_SURFACE_REASON;
  if (t.status === "done" && prUrlOf(t) !== null) return prIdleReason(t, pane, opts);
  return null;
}

export function closeBlocker(t: TaskRecord): string | null {
  return isActive(t.status)
    ? `tarefa ${t.task_id} ainda está ${t.status}; não fechei a tab. Use orch_cancel se for cancelar.`
    : null;
}

export function idleSurfaces(tasks: TaskRecord[], live: LiveSurfaces, opts?: IdleOptions): IdleSurface[] {
  return tasks
    .filter((t) => whyNotIdle(t, live, opts) === null)
    .map((t) => {
      const idle_reason = idleReasonFor(t, findConfirmedPane(t, live));
      return {
        task_id: t.task_id,
        project_id: t.project_id,
        updated_at: t.updated_at,
        projected: t.projected === true,
        // keep: o aviso escolhe o texto pelo backend; tarefa antiga sem o campo é Herdr.
        ...(t.backend === "headless" ? { backend: "headless" as const } : {}),
        status: t.status,
        ...(idle_reason ? { idle_reason } : {}),
      };
    })
    .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
}

export function idleReport(
  tasks: TaskRecord[],
  live: LiveSurfaces,
  opts?: IdleOptions,
): { eligible: string[]; not_eligible: { task_id: string; reason: string }[] } {
  const eligible: string[] = [];
  const not_eligible: { task_id: string; reason: string }[] = [];
  for (const t of tasks) {
    const reason = whyNotIdle(t, live, opts);
    if (reason === null) eligible.push(t.task_id);
    else not_eligible.push({ task_id: t.task_id, reason });
  }
  return { eligible: eligible.sort(), not_eligible: not_eligible.sort((a, b) => a.task_id.localeCompare(b.task_id)) };
}

export function idleAnnouncement(prevKey: string, idle: IdleSurface[]): { announce: boolean; key: string } {
  const key = idle.map((s) => s.task_id).join(",");
  if (idle.length === 0) return { announce: false, key: "" };
  const before = new Set(prevKey ? prevKey.split(",") : []);
  return { announce: idle.some((s) => !before.has(s.task_id)), key };
}

export class IdleWatch {
  private key = "";
  private failing = false;
  private lastAnnouncedAt: number | null = null;

  private shouldRemind(now: number | undefined, remindAfterMs: number | undefined): boolean {
    if (now === undefined || remindAfterMs === undefined || this.lastAnnouncedAt === null) return false;
    return now - this.lastAnnouncedAt >= remindAfterMs;
  }

  observe(idle: IdleSurface[], now?: number, remindAfterMs?: number): boolean {
    this.failing = false;
    const { announce, key } = idleAnnouncement(this.key, idle);
    this.key = key;
    if (idle.length === 0) {
      this.lastAnnouncedAt = null;
      return false;
    }
    if (announce || this.shouldRemind(now, remindAfterMs)) {
      if (now !== undefined) this.lastAnnouncedAt = now;
      return true;
    }
    return false;
  }

  fail(): boolean {
    if (this.failing) return false;
    this.failing = true;
    return true;
  }

  reset(): void {
    this.key = "";
    this.failing = false;
    this.lastAnnouncedAt = null;
  }
}
