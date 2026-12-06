export type RuntimeMode = "legacy" | "durable";

export function parseRuntimeMode(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  const raw = env.PI_ORCH_RUNTIME?.trim();
  if (!raw || raw === "durable") return "durable";
  if (raw === "legacy") return "legacy";
  throw new Error(`PI_ORCH_RUNTIME inválido: '${raw}' (valores aceitos: legacy | durable)`);
}
