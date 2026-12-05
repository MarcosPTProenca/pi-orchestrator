export type RuntimeMode = "legacy" | "durable";

export function parseRuntimeMode(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  const raw = env.PI_ORCH_RUNTIME?.trim();
  if (!raw || raw === "legacy") return "legacy";
  if (raw === "durable") return "durable";
  throw new Error(`PI_ORCH_RUNTIME inválido: '${raw}' (valores aceitos: legacy | durable)`);
}
