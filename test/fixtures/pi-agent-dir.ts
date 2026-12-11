import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// keep: o pi herda o ambiente do teste; sem diretório de agente próprio ele grava auth e models no HOME real (clean-room).
export function isolatePiAgentDir(label: string): void {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), `${label}-agent-`));
  process.on("exit", () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
}
