// keep: identidade do worker (mesmas chaves do caminho Herdr). Sem elas a extensão do worker não grava ack, relatório nem aplica a política de ferramentas.
export function headlessEnvArgs(p: {
  taskId: string;
  taskDir: string;
  stateDir: string;
  toolPolicy: string;
}): string[] {
  return [
    "PI_ORCH_ROLE=worker",
    `PI_ORCH_TASK_ID=${p.taskId}`,
    `PI_ORCH_TASK_DIR=${p.taskDir}`,
    `PI_ORCH_STATE_DIR=${p.stateDir}`,
    `PI_ORCH_TOOL_POLICY=${p.toolPolicy}`,
  ];
}
