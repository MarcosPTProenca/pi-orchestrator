import type { TaskStatus } from "./contract.ts";
import type { IntakeInput } from "./intake.ts";

export interface DelegateInput extends IntakeInput {
  timeout_minutes?: number;
  // keep: perguntas operacionais que a tarefa pode gerar antes de o diálogo autônomo parar; omitido = PI_ORCH_DIALOGUE_BUDGET ou padrão.
  dialogue_budget?: number;
  acceptance?: string[];
  // keep: backend do worker; omitido = herdr (padrão atual). headless lança pi --mode rpc sob bwrap, sem pane.
  worker_backend?: "herdr" | "headless";
  replan_if?: string[];
  allowed_tools?: string[];
  auto_merge?: boolean;
  // keep: operations.publish do plano; false restringe commit, push e PR, nunca amplia (issue #308).
  publish?: boolean;
  integrate?: boolean;
  max_risk?: "L0" | "L1" | "L2" | "L3";
  launch_key?: string;
  action_id?: string;
}

export interface WatchEvent {
  event_id?: string;
  task_id: string;
  project_id: string;
  status: TaskStatus;
  result: string | null;
  question: string | null;
  artifacts: string[];
  error: string | null;
  correction?: string | null;
  // keep: aviso de pergunta operacional ou hand-back PLAN_REVIEW do worker; não encerra a tarefa.
  kind?: "ask" | "replan";
  ask_id?: string;
  replan_id?: string;
  hint?: string | null;
}
