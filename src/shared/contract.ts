import { createHash } from "node:crypto";
import type { TurnSummary } from "./usage.ts";
import { textOf } from "./text-value.ts";
import type { DialogueRecord } from "./dialogue.ts";
import type { TaskRiskRouteSummary } from "./risk-merge-gate.ts";

export const REPORT_STATUSES = ["done", "blocked", "failed"] as const;
type ReportStatus = (typeof REPORT_STATUSES)[number];

export type TaskStatus =
  "planned" | "starting" | "running" | "blocked" | "done" | "failed" | "cancelled" | "timeout" | "lost";

const ACTIVE: readonly TaskStatus[] = ["starting", "running", "blocked"];

export function isActive(status: TaskStatus): boolean {
  return ACTIVE.includes(status);
}

export interface Report {
  task_id: string;
  status: ReportStatus;
  result: string;
  question: string | null;
  artifacts: string[];
  reported_at: string;
  released_tools?: string[];
}

// keep: ausência de evidência, evidência parcial e conclusão verificada são coisas diferentes; 'none' não prova que nada foi feito.
export type EvidenceLevel = "none" | "partial" | "verified";

export interface DiagnosisSource {
  source: "estado" | "relatorio" | "logs" | "worktree" | "pr";
  state: "verificada" | "ausente" | "indisponivel";
  detail: string;
}

export interface LostDiagnosis {
  level: EvidenceLevel;
  last_status: TaskStatus;
  last_seen_at: string;
  sources: DiagnosisSource[];
  evidence: string[];
  pending: string[];
  recovery: string;
  diagnosed_at: string;
}

export interface TaskRecord {
  task_id: string;
  project_id: string;
  project_path: string;
  worktree_path?: string | null;
  launch_key?: string | null;
  role: string;
  worker_id: string;
  workspace_id: string;
  projected?: boolean;
  owner_key?: string;
  auto_merge?: boolean;
  max_risk?: "L0" | "L1" | "L2" | "L3";
  tab_id: string;
  pane_id: string;
  terminal_id: string;
  // keep: backend do worker; ausente em tarefa antiga significa herdr (padrão da F1).
  backend?: "herdr" | "headless";
  // keep: pid do pi quando o backend é headless; o daemon (F3a) usa para acompanhar o processo.
  worker_pid?: number | null;
  // keep: início do processo (campo 22 de /proc/<pid>/stat); sem ele um pid reaproveitado parece o worker vivo.
  worker_proc_start_ticks?: string | null;
  status: TaskStatus;
  task_dir: string;
  brief_path: string;
  created_at: string;
  updated_at: string;
  deadline_at: string | null;
  question: string | null;
  result: string | null;
  artifacts: string[];
  last_report_key: string | null;
  notified: boolean;
  error: string | null;
  worktree_note?: string | null;
  reopened_from?: string | null;
  // keep: #381, momento da última resposta do operador a blocked; some quando um relatório novo é aplicado.
  answered_at?: string | null;
  deadline_notified?: boolean;
  // keep: status pego para aviso e ainda não entregue ao LLM/tela; sobrevive a queda do processo e é reenviado no início.
  delivery_pending?: string | null;
  // keep: pergunta operacional do worker (orch_ask); não muda o status e é respondida por orch_send.
  last_ask_id?: string | null;
  // keep: delivered só vira true após o aviso chegar ao LLM; reinício antes disso reenvia a pergunta.
  pending_ask?: {
    id: string;
    question: string;
    context: string;
    notified: boolean;
    delivered?: boolean;
    send_error?: string | null;
    hint?: string | null;
  } | null;
  // keep: hand-back PLAN_REVIEW (orch_request_replan); re-trava edição até decisão do orquestrador ou humano.
  last_replan_id?: string | null;
  pending_replan?: {
    id: string;
    condition: string;
    evidence: string[];
    proposal: string;
    scope_impact: boolean;
    notified: boolean;
    delivered?: boolean;
    send_error?: string | null;
  } | null;
  // keep: orçamento do diálogo autônomo vive no registro da tarefa, não em ask.json (que o worker escreve); relançar herda o gasto.
  dialogue?: DialogueRecord | null;
  // keep: correlação pergunta–resposta; uma resposta com o mesmo ask_id não é enviada duas vezes.
  last_answered_ask_id?: string | null;
  // keep: PR já mergeada ou fechada; encerra o acompanhamento sem depender da aba do Herdr.
  pr_watch_done?: boolean;
  source?: string | null;
  branch?: string | null;
  verification?: { verdict: "approved" | "rejected" | "not_applicable" | "unverified"; reason: string } | null;
  risk_route?: TaskRiskRouteSummary | null;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost?: number;
    costFromProvider?: boolean;
    cacheWarmCost?: number | null;
    turns?: TurnSummary | null;
  } | null;
  model: string | null;
  mode?: string;
  delegate_input?: Record<string, unknown> | null;
  released_tools?: string[];
  relaunched_from?: string | null;
  // keep: diagnóstico de pane perdido; gravado na mesma escrita que muda o status para lost, e nunca altera status.
  diagnosis?: LostDiagnosis | null;
}

export function validateReport(input: unknown, taskId: string): Report {
  if (typeof input !== "object" || input === null) {
    throw new Error("relatório inválido: não é um objeto");
  }
  const r = input as Record<string, unknown>;
  if (r.task_id === undefined) {
    throw new Error(`relatório sem task_id (esperado ${taskId})`);
  }
  if (r.task_id !== taskId) {
    throw new Error(`relatório de outra tarefa: ${textOf(r.task_id)} (esperado ${taskId})`);
  }
  if (!(REPORT_STATUSES as readonly unknown[]).includes(r.status)) {
    throw new Error(`status de relatório inválido: ${String(r.status)}`);
  }
  const status = r.status as ReportStatus;
  const question = typeof r.question === "string" && r.question.trim() !== "" ? r.question.trim() : null;
  if (status === "blocked" && question === null) {
    throw new Error("relatório blocked exige question");
  }
  if (r.artifacts !== undefined && (!Array.isArray(r.artifacts) || !r.artifacts.every((a) => typeof a === "string"))) {
    throw new Error("artifacts deve ser uma lista de strings");
  }
  if (
    r.released_tools !== undefined &&
    (!Array.isArray(r.released_tools) || !r.released_tools.every((tool) => typeof tool === "string"))
  ) {
    throw new Error("released_tools deve ser uma lista de strings");
  }
  return {
    task_id: taskId,
    status,
    result: typeof r.result === "string" ? r.result : "",
    question,
    artifacts: r.artifacts ?? [],
    reported_at: typeof r.reported_at === "string" ? r.reported_at : "",
    ...(r.released_tools === undefined ? {} : { released_tools: r.released_tools }),
  };
}

export function reportKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}
