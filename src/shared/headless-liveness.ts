import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// keep: sinal 0 só testa se o processo existe; pid ausente ou ESRCH é processo morto, EPERM ainda é vivo.
export function processAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// keep: último evento de turno no stream do worker headless; agent_settled é o único que indica ocioso.
export function headlessSettled(taskDir: string): boolean {
  const file = join(taskDir, "worker.jsonl");
  if (!existsSync(file)) return false;
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const type = (JSON.parse(lines[i]) as { type?: string }).type;
      if (type === "agent_settled") return true;
      if (type === "turn_start" || type === "agent_start") return false;
    } catch {
      // keep: linha que não é JSON não altera o estado.
    }
  }
  return false;
}
