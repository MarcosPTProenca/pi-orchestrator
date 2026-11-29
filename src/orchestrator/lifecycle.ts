// keep: após session_shutdown (/reload, newSession, switchSession) o pi antigo fica inválido. Callbacks assíncronos já em voo não podem chamar pi.sendMessage/appendEntry, senão o erro de contexto stale vira uncaughtException e derruba o processo (#300).

import type { EventSink } from "../policy/event-policy.ts";

export interface Lifecycle {
  dispose(): void;
  isDisposed(): boolean;
  canDeliver(): boolean;
  guardSink(sink: EventSink): EventSink;
}

const STALE_CONTEXT = /ctx is stale|stale after session replacement|extension ctx is stale/i;

function isStaleContextError(err: unknown): boolean {
  return err instanceof Error && STALE_CONTEXT.test(err.message);
}

export function createLifecycle(): Lifecycle {
  let disposed = false;

  const run = (fn: () => void): void => {
    if (disposed) return;
    try {
      fn();
    } catch (err) {
      // keep: só o erro de contexto stale é absorvido; falha real de envio continua propagando para o batcher tentar de novo.
      if (!isStaleContextError(err)) throw err;
    }
  };

  return {
    dispose: () => {
      disposed = true;
    },
    isDisposed: () => disposed,
    canDeliver: () => !disposed,
    guardSink: (sink) => ({
      sendMessage: (msg, opts) => run(() => sink.sendMessage(msg, opts)),
      appendEntry: (customType, data) => run(() => sink.appendEntry(customType, data)),
    }),
  };
}
