import type { Store, State } from "./store.ts";

// keep: #383, aviso do próprio orquestrador (não de uma tarefa): fica no estado até o operador resolver.
export interface OrchNotice {
  id: string;
  message: string;
  created_at: string;
  delivered: boolean;
  resolved_at: string | null;
}

export function openNotices(state: State): OrchNotice[] {
  return Object.values(state.notices ?? {}).filter((n) => n.resolved_at === null);
}

// keep: o mesmo id não duplica o aviso; chamadas repetidas (retry do provider) são idempotentes.
export function recordTurnTimeoutNotice(store: Store, input: { id: string; message: string; now: number }): void {
  store.mutate((state) => {
    state.notices ??= {};
    if (state.notices[input.id]) return false;
    state.notices[input.id] = {
      id: input.id,
      message: input.message,
      created_at: new Date(input.now).toISOString(),
      delivered: false,
      resolved_at: null,
    };
    return true;
  });
}

export function resolveNotice(store: Store, id: string, now: number): boolean {
  return store.mutate((state) => {
    const n = state.notices?.[id];
    if (!n || n.resolved_at !== null) return false;
    n.resolved_at = new Date(now).toISOString();
    return true;
  });
}

export function markNoticeDelivered(store: Store, id: string): void {
  store.mutate((state) => {
    const n = state.notices?.[id];
    if (!n || n.delivered) return false;
    n.delivered = true;
    return true;
  });
}

// keep: #383, o aviso de turno se resolve sozinho quando um turno do modelo volta a responder; o operador não precisa agir.
export function resolveTurnTimeoutNotices(store: Store, now: number): void {
  if (!openNotices(store.load()).some((n) => n.id.startsWith("turn-timeout-"))) return;
  store.mutate((state) => {
    for (const n of Object.values(state.notices ?? {})) {
      if (n.id.startsWith("turn-timeout-") && n.resolved_at === null) n.resolved_at = new Date(now).toISOString();
    }
    return true;
  });
}
