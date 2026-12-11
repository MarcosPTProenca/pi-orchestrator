import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// keep: arquivo na pasta da tarefa com a hora da última linha que o pi emitiu no stream RPC; o shim grava, o orquestrador lê.
const RPC_ACTIVITY_FILE = "rpc-activity";
const MIN_WRITE_GAP_MS = 1000;
const lastWrite = new Map<string, number>();

// keep: grava no máximo uma vez por segundo para não escrever em disco a cada token do modelo.
export function markRpcActivity(taskDir: string, now: number): void {
  const prev = lastWrite.get(taskDir);
  if (prev !== undefined && now - prev < MIN_WRITE_GAP_MS) return;
  lastWrite.set(taskDir, now);
  const target = join(taskDir, RPC_ACTIVITY_FILE);
  const tmp = `${target}.tmp`;
  try {
    writeFileSync(tmp, `${now}\n`);
    renameSync(tmp, target);
  } catch {
    // keep: pasta sumida (tarefa encerrada) é ignorada; a marca é só telemetria e não pode derrubar o shim.
  }
}

// keep: null quando não há marca (worker Herdr, ou sessão antiga); o classificador trata null como ausência de sinal.
export function rpcSilenceMs(taskDir: string | null | undefined, now: number): number | null {
  if (!taskDir) return null;
  try {
    const at = Number(readFileSync(join(taskDir, RPC_ACTIVITY_FILE), "utf8").trim());
    return Number.isFinite(at) && at > 0 ? now - at : null;
  } catch {
    return null;
  }
}
