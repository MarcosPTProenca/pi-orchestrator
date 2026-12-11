import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cacheWarmingOverride } from "./cache-warming.ts";
import { writeLaunchRecord } from "../shared/launch-record.ts";
import { orchestratorToolGate } from "./bash-gate.ts";
import { oracleCallGate } from "./oracle-guard.ts";
import { UI_ENTRY } from "../policy/event-policy.ts";
import { registerOrchestratorTools } from "./tools.ts";
import { ORCHESTRATOR_ROLE } from "./prompts.ts";
import { FactoryCore, defaultPrGateway, type PrGateway } from "./factory-core.ts";
import type { WorkerBackend } from "../shared/always-on-contracts.ts";

export * from "./factory-core.ts";
export { ORCHESTRATOR_ROLE } from "./prompts.ts";

// keep: adaptador do Pi: registra eventos e ferramentas e delega tudo ao FactoryCore, que não recebe o ExtensionAPI.
export default function orchestratorExtension(
  pi: ExtensionAPI,
  opts: { github?: PrGateway; workers?: { backend: "herdr" | "headless"; headless?: WorkerBackend } } = {},
): void {
  // keep: a montagem do backend concreto fica na borda de composição (src/index.ts), fora de orchestrator/.
  const workers = opts.workers ?? { backend: "herdr" as const };
  const core = new FactoryCore(
    {
      sendMessage: (msg, o) => pi.sendMessage(msg, o),
      appendEntry: (type, data) => pi.appendEntry(type, data),
    },
    opts.github ?? defaultPrGateway,
    workers,
  );
  pi.registerEntryRenderer(UI_ENTRY, (entry) => {
    const text = (entry.data as { content?: string } | undefined)?.content ?? "";
    return { render: () => text.split("\n"), invalidate: () => {} };
  });
  pi.on("session_start", (_event, ctx) => core.refreshUsage(ctx.sessionManager.getEntries()));
  pi.on("agent_end", (_event, ctx) => core.refreshUsage(ctx.sessionManager.getEntries()));
  // keep: trava de fim de turno; falha não derruba a sessão do operador.
  pi.on("agent_end", () => {
    core
      .onTurnEnd()
      .catch((err: unknown) =>
        console.error(`pi-orch: trava de fim de turno falhou: ${err instanceof Error ? err.message : String(err)}`),
      );
  });
  pi.on("input", (event) => {
    if (event.source !== "extension") core.onUserInput();
    return undefined;
  });
  pi.on("session_start", (_event, ctx) => core.startSession(ctx.cwd));
  // keep: #392, grava runtime e modelo ao lado da sessão; falha de escrita não derruba a sessão do operador.
  pi.on("session_start", (_event, ctx) => {
    try {
      writeLaunchRecord(ctx.sessionManager.getSessionFile(), process.env.PI_ORCH_LAUNCH_RUNTIME, ctx.model);
    } catch {
      // keep: #392, o registro é só conveniência de reabertura; sem ele a sessão segue normalmente.
    }
  });
  pi.on("cache_warming_decision", () => cacheWarmingOverride());
  pi.on("tool_call", (event, ctx) => {
    const toolReason = orchestratorToolGate(event.toolName, event.input as { command?: unknown });
    if (toolReason) return { block: true, reason: toolReason };
    if (event.toolName !== "subagent") return undefined;
    const reason = oracleCallGate({ agent: event.input.agent, cwd: ctx.cwd });
    if (reason) return { block: true, reason };
    return undefined;
  });
  pi.on("before_agent_start", (event) => {
    if (event.systemPrompt.includes(ORCHESTRATOR_ROLE)) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${ORCHESTRATOR_ROLE}` };
  });
  pi.on("session_shutdown", () => core.shutdown());
  registerOrchestratorTools(pi, core.toolContext());
}
