// keep: contratos tipados da F0 do ADR 0002; só tipos e validadores, nenhum fluxo usa ainda.

export type WakeKind = "pr_checks" | "worker_stalled" | "worker_finished" | "decision_open" | "merge_ready";

export interface Wake {
  readonly key: string;
  readonly kind: WakeKind;
  readonly project_id: string;
  readonly task_id: string | null;
  readonly created_at: string;
}

export type CardType = "Decision" | "Merge" | "Note" | "Attention";

export interface Card {
  readonly type: CardType;
  readonly lifecycle_id: string;
  readonly offer_id: string;
  readonly project_id: string;
  readonly title: string;
}

export interface MediaAttachment {
  readonly sha256: string;
  readonly mime: "image/png" | "image/jpeg" | "image/webp";
  readonly bytes: number;
  readonly role: "chat" | "before" | "after";
}

export interface WorkerHandle {
  readonly backend: "headless" | "herdr";
  readonly task_id: string;
  readonly pid: number | null;
  readonly proc_start_ticks: string | null;
}

export type DaemonEvent =
  | { readonly type: "wake"; readonly wake: Wake }
  | { readonly type: "card"; readonly card: Card }
  | { readonly type: "worker"; readonly handle: WorkerHandle };

const CARD_TYPES: readonly CardType[] = ["Decision", "Merge", "Note", "Attention"];

export function isCard(value: unknown): value is Card {
  const c = value as Partial<Card> | null;
  return (
    typeof c === "object" &&
    c !== null &&
    CARD_TYPES.includes(c.type as CardType) &&
    typeof c.lifecycle_id === "string" &&
    c.lifecycle_id.length > 0 &&
    typeof c.offer_id === "string" &&
    c.offer_id.length > 0
  );
}

// keep: contrato do backend do worker; o orquestrador depende só desta interface, e a implementação (herdr ou headless) é injetada pela borda.
export interface WorkerBackend {
  // keep: cwd é a worktree da tarefa; o worker não pode herdar o cwd do orquestrador.
  launch(launch: {
    taskId: string;
    taskDir: string;
    command: string[];
    piArgs: string[];
    cwd?: string;
  }): Promise<WorkerHandle>;
  // keep: encerra o worker lançado por taskId; se o processo não está mais em memória (reinício), não faz nada e o chamador usa o pid registrado.
  stop(taskId: string): Promise<void>;
}
