// keep: classificadores antes de declarar travamento: processo filho vivo ou worktree gravada dentro da janela contam como atividade, mesmo sem saída no stream.
export interface ActivitySignals {
  childAlive: boolean;
  worktreeAgeMs: number | null;
  rpcSilenceMs: number | null;
}

export function workerLooksActive(s: ActivitySignals, afterMs: number): { active: boolean; reason: string } {
  if (s.childAlive) return { active: true, reason: "processo filho ainda vivo" };
  if (s.rpcSilenceMs !== null && s.rpcSilenceMs < afterMs)
    return { active: true, reason: `stream RPC emitiu há ${Math.round(s.rpcSilenceMs / 60_000)} min` };
  if (s.worktreeAgeMs !== null && s.worktreeAgeMs < afterMs)
    return { active: true, reason: `worktree gravada há ${Math.round(s.worktreeAgeMs / 60_000)} min` };
  return { active: false, reason: "sem processo filho e worktree parada" };
}
