import type { TaskStatus } from "./contract.ts";

// keep: #225, rótulo de apresentação do worker na barra lateral do Herdr. É só exibição: não decide ownership, conclusão nem gating.
// keep: "revisão" fica de fora de propósito; sem evidência canônica de revisão, o estado não é inferido de "executando" (issue #225).
export type WorkerPresentation = "executando" | "bloqueado" | "concluido" | "falhou";

export function workerPresentation(status: TaskStatus): WorkerPresentation | null {
  switch (status) {
    case "running":
      return "executando";
    case "blocked":
      return "bloqueado";
    case "done":
      return "concluido";
    case "failed":
    case "lost":
    case "timeout":
      return "falhou";
    default:
      return null;
  }
}
