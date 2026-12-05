import type { TaskStatus } from "./contract.ts";
import type { IntakeInput } from "./intake.ts";

export interface DelegateInput extends IntakeInput {
  timeout_minutes?: number;
  // keep: perguntas operacionais que a tarefa pode gerar antes de o diálogo autônomo parar; omitido = PI_ORCH_DIALOGUE_BUDGET ou padrão.
  dialogue_budget?: number;
  acceptance?: string[];
  allowed_tools?: string[];
  auto_merge?: boolean;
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
  // keep: aviso de pergunta operacional do worker; a tarefa segue running e não entra no inbox de decisão.
  kind?: "ask";
  ask_id?: string;
  hint?: string | null;
}
