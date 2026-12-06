import type { TaskRecord } from "../shared/contract.ts";
import {
  parseTrackerTarget,
  trackerOperationKey,
  type ItemTrackerClose,
  type TrackerCloser,
  type TrackerTarget,
} from "../shared/tracker-close.ts";
import { assertPlanAuthorization, type Plan, type PlanItem } from "./plans.ts";

interface TrackerCloseInput {
  plan: Plan;
  item: PlanItem;
  task: TaskRecord | null;
  delivery_ref: string;
  verified: boolean;
  evidence_note: string;
}

const TERMINAL_CLOSE = new Set<ItemTrackerClose["status"]>([
  "closed",
  "already_closed",
  "skipped_unauthorized",
  "skipped_no_source",
]);

function platformOf(target: TrackerTarget | null): "github" | "plane" | null {
  if (!target) return null;
  return target.platform === "github" ? "github" : "plane";
}

function itemCoveredForClose(plan: Plan, itemId: string): boolean {
  if (plan.operations?.items && !plan.operations.items.includes(itemId)) return false;
  if (plan.authorization && !plan.authorization.item_ids.includes(itemId)) return false;
  return true;
}

function deliveryVerified(input: TrackerCloseInput): boolean {
  if (!input.verified) return false;
  if (input.item.status !== "done" && input.item.status !== "merged") return false;
  const verdict = input.task?.verification?.verdict;
  if (verdict === "rejected" || verdict === "unverified") return false;
  return input.item.scope?.verdict !== "out_of_scope" && input.item.scope?.verdict !== "unverified";
}

function skipRecord(
  status: ItemTrackerClose["status"],
  opKey: string,
  target: TrackerTarget | null,
  reason: string,
): Omit<ItemTrackerClose, "updated_at"> {
  return {
    status,
    operation_key: opKey,
    target: target?.source ?? null,
    platform: platformOf(target),
    reason,
  };
}

function evaluateTrackerClose(
  input: TrackerCloseInput,
):
  | { allow: true; target: TrackerTarget; operation_key: string }
  | { allow: false; record: Omit<ItemTrackerClose, "updated_at"> } {
  const src = input.item.delegate?.source ?? input.task?.source ?? null;
  const target = parseTrackerTarget(src);
  const opKey = trackerOperationKey(input.plan.id, input.item.id, target?.source ?? src ?? "", input.delivery_ref);
  if (!target)
    return { allow: false, record: skipRecord("skipped_no_source", opKey, null, "sem ticket externo na fonte") };
  try {
    assertPlanAuthorization(input.plan);
  } catch (err) {
    return {
      allow: false,
      record: skipRecord("skipped_unauthorized", opKey, target, err instanceof Error ? err.message : String(err)),
    };
  }
  if (!input.plan.authorization?.close_ticket_on_verified_delivery || !itemCoveredForClose(input.plan, input.item.id)) {
    return {
      allow: false,
      record: skipRecord("skipped_unauthorized", opKey, target, "fechamento de ticket não autorizado no plano"),
    };
  }
  if (!deliveryVerified(input)) {
    return {
      allow: false,
      record: skipRecord("refused_unverified", opKey, target, "entrega ainda não verificada para fechar ticket"),
    };
  }
  return { allow: true, target, operation_key: opKey };
}

// keep: retry ou reinício nunca repete fechamento já concluído; falha transitória vira pending_retry sem perder a entrega (#310).
export async function executeTrackerClose(
  input: TrackerCloseInput,
  deps: { closer: TrackerCloser; now: () => string },
): Promise<ItemTrackerClose | null> {
  if (input.item.tracker_close && TERMINAL_CLOSE.has(input.item.tracker_close.status)) return null;
  const decision = evaluateTrackerClose(input);
  const at = deps.now();
  if (!decision.allow) return { ...decision.record, updated_at: at };
  const { target, operation_key } = decision;
  try {
    const res = await deps.closer.close({ target, evidence: input.evidence_note, operation_key });
    if (res.outcome === "unavailable") {
      return {
        ...skipRecord("pending_retry", operation_key, target, res.detail ?? "tracker indisponível"),
        updated_at: at,
      };
    }
    return {
      ...skipRecord(
        res.outcome,
        operation_key,
        target,
        res.detail ?? (res.outcome === "closed" ? "ticket fechado" : ""),
      ),
      reason: res.detail ?? null,
      updated_at: at,
    };
  } catch (err) {
    return {
      ...skipRecord("pending_retry", operation_key, target, err instanceof Error ? err.message : String(err)),
      updated_at: at,
    };
  }
}
