import type { WatchEvent } from "./task.ts";

export type OutboxStatus = "pending" | "in_flight" | "acknowledged" | "needs_reconciliation";
type OutboxKind = "send" | "delegate" | "integrate";

export interface OutboxEntry {
  action_id: string;
  kind: OutboxKind;
  status: OutboxStatus;
  task_id?: string | null;
  ask_id?: string | null;
  launch_key?: string | null;
  head_sha?: string | null;
  created_at: string;
  updated_at: string;
  reason?: string | null;
}

export function stableEventId(
  event: Pick<WatchEvent, "task_id" | "status" | "kind" | "ask_id" | "replan_id">,
  reportHash?: string | null,
): string {
  if (event.kind === "ask") {
    return `ask:${event.task_id}:${event.ask_id ?? "unknown"}`;
  }
  if (event.kind === "replan") {
    return `replan:${event.task_id}:${event.replan_id ?? "unknown"}`;
  }
  return `status:${event.task_id}:${event.status}:${reportHash ?? "none"}`;
}

export function sendActionId(taskId: string, askId: string | undefined, fallbackId: string): string {
  return askId !== undefined ? `send:${taskId}:ask:${askId}` : `send:${taskId}:msg:${fallbackId}`;
}

export function makeLaunchKey(planId: string, itemId: string, attempt: number): string {
  return `${planId}/${itemId}/${attempt}`;
}

export function launchActionId(launchKey: string): string {
  return `delegate:${launchKey}`;
}
