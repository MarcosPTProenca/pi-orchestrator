import orchestratorExtension from "./orchestrator/extension.ts";
import { workerBackendFrom } from "./shared/worker-backend.ts";
import { HeadlessWorkerBackend } from "./worker/headless-backend.ts";

// keep: composição: escolhe o backend do worker pelo ambiente e monta a implementação concreta; o orquestrador só recebe o contrato.
const backend = workerBackendFrom(process.env);
export * from "./orchestrator/extension.ts";
export default function factory(pi: Parameters<typeof orchestratorExtension>[0]): void {
  orchestratorExtension(pi, {
    workers: { backend, headless: backend === "headless" ? new HeadlessWorkerBackend(false) : undefined },
  });
}
