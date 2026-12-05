import { join } from "node:path";
import type { ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { hasDurableAck } from "../shared/ack.ts";
import { launchActionId, sendActionId, type OutboxEntry } from "../shared/outbox.ts";
import { defaultStateDir, Store } from "../shared/store.ts";

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function findSendOutboxEntry(
  outbox: Record<string, OutboxEntry> | undefined,
  taskId: string | undefined,
  askId: string | undefined,
  actionId: string | undefined,
): OutboxEntry | undefined {
  if (!outbox) return undefined;
  if (actionId && outbox[actionId]) return outbox[actionId];
  if (taskId && askId) {
    const byAsk = outbox[sendActionId(taskId, askId, "")];
    if (byAsk) return byAsk;
  }
  if (!taskId) return undefined;
  return Object.values(outbox).find(
    (entry) =>
      entry.kind === "send" && entry.task_id === taskId && (entry.status === "in_flight" || entry.status === "pending"),
  );
}

function reconcileSend(store: Store, args: Record<string, unknown>): ToolExecutionResult {
  const taskId = stringArg(args.task_id);
  const askId = stringArg(args.ask_id);
  const snap = store.load();
  const outboxEntry = findSendOutboxEntry(snap.outbox, taskId, askId, stringArg(args.action_id));
  const actionId =
    outboxEntry?.action_id ??
    stringArg(args.action_id) ??
    (taskId && askId ? sendActionId(taskId, askId, "") : undefined);
  const resolvedAskId = outboxEntry?.ask_id ?? askId ?? null;
  const task = taskId ? snap.tasks[taskId] : undefined;
  const acked = Boolean(task && hasDurableAck(task.task_dir, { action_id: actionId ?? null, ask_id: resolvedAskId }));

  if (acked) {
    const now = new Date().toISOString();
    store.mutate((s) => {
      const outbox = actionId ? s.outbox?.[actionId] : undefined;
      if (outbox) {
        outbox.status = "acknowledged";
        outbox.updated_at = now;
      }
      const target = taskId ? s.tasks[taskId] : undefined;
      if (target && resolvedAskId !== null && target.pending_ask?.id === resolvedAskId) {
        target.pending_ask = null;
        target.updated_at = now;
      }
    });
    return {
      output: [
        {
          type: "text",
          text: `Chamada orch_send (${actionId ?? taskId ?? "desconhecida"}) já foi entregue e reconciliada via acks.json; NÃO reenvie.`,
        },
      ],
      isError: false,
    };
  }

  if (outboxEntry && (outboxEntry.status === "in_flight" || outboxEntry.status === "pending")) {
    const now = new Date().toISOString();
    store.mutate((s) => {
      const target = s.outbox?.[outboxEntry.action_id];
      if (!target) return;
      target.status = "needs_reconciliation";
      target.reason = "interrupted_without_ack";
      target.updated_at = now;
    });
  }
  return {
    output: [
      {
        type: "text",
        text: `Chamada orch_send (${actionId ?? taskId ?? "desconhecida"}) interrompida sem ack durável em acks.json (fail-closed); verifique orch_status/orch_inbox antes de reenviar.`,
      },
    ],
    isError: true,
  };
}

function reconcileDelegate(store: Store, args: Record<string, unknown>): ToolExecutionResult {
  const launchKey = stringArg(args.launch_key);
  const workerId = stringArg(args.worker_id);
  const snap = store.load();
  const existing = Object.values(snap.tasks).find(
    (t) =>
      (launchKey && t.launch_key === launchKey) ||
      (!launchKey &&
        workerId &&
        t.worker_id === workerId &&
        t.status !== "done" &&
        t.status !== "failed" &&
        t.status !== "cancelled"),
  );
  const actionId = launchKey ? launchActionId(launchKey) : undefined;
  if (existing) {
    const existingOutbox = actionId ? snap.outbox?.[actionId] : undefined;
    if (actionId && existingOutbox && existingOutbox.status !== "acknowledged") {
      const targetId = actionId;
      store.mutate((s) => {
        const entry = s.outbox?.[targetId];
        if (!entry) return;
        entry.status = "acknowledged";
        entry.task_id = existing.task_id;
        entry.updated_at = new Date().toISOString();
      });
    }
    return {
      output: [
        {
          type: "text",
          text: `Chamada orch_delegate (${launchKey ?? workerId}) já criou a task ${existing.task_id} e foi reconciliada; NÃO relance.`,
        },
      ],
      isError: false,
    };
  }
  if (actionId && snap.outbox?.[actionId]) {
    store.mutate((s) => {
      const entry = s.outbox?.[actionId];
      if (!entry) return;
      entry.status = "needs_reconciliation";
      entry.reason = "delegate_interrupted_without_task";
      entry.updated_at = new Date().toISOString();
    });
  }
  return {
    output: [
      {
        type: "text",
        text: `Chamada orch_delegate (${launchKey ?? workerId ?? "desconhecida"}) interrompida sem task confirmada (fail-closed); inspecione orch_status antes de relançar.`,
      },
    ],
    isError: true,
  };
}

export function createDurableReconciler(stateDir?: string) {
  const dir = stateDir ?? defaultStateDir();
  return (call: ToolHookCall): Promise<ToolExecutionResult | undefined> => {
    const store = new Store(join(dir, "state.json"));
    const args = call.arguments as Record<string, unknown>;
    if (call.name === "orch_send") return Promise.resolve(reconcileSend(store, args));
    if (call.name === "orch_delegate") return Promise.resolve(reconcileDelegate(store, args));
    return Promise.resolve(undefined);
  };
}
