import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// keep: o último evento de turno gravado pelo shim decide a ociosidade: agent_settled é ocioso; agent_start é trabalhando.
export function headlessIdle(taskDir: string): boolean {
  const file = join(taskDir, "turns.jsonl");
  if (!existsSync(file)) return false;
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const type = (JSON.parse(lines[i]) as { type?: string }).type;
      if (type === "agent_settled") return true;
      if (type === "agent_start") return false;
    } catch {
      // keep: linha que não é JSON não altera o estado.
    }
  }
  return false;
}
