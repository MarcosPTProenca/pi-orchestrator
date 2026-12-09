export type WorkerBackendName = "herdr" | "headless";

// keep: backend escolhido por PI_ORCH_WORKER_BACKEND; ausente ou "herdr" mantém o padrão da F1.
export function workerBackendFrom(env: NodeJS.ProcessEnv): WorkerBackendName {
  const raw = env.PI_ORCH_WORKER_BACKEND;
  if (raw === undefined || raw === "" || raw === "herdr") return "herdr";
  if (raw === "headless") return "headless";
  throw new Error(`PI_ORCH_WORKER_BACKEND inválido: ${raw}. Use herdr ou headless.`);
}
