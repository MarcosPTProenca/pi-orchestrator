import { readFileSync } from "node:fs";
import { classifyFailure } from "../policy/failure.ts";

// keep: #394, o último errorMessage da sessão do worker é o único lugar onde uma cota esgotada aparece; o orquestrador só o lê para classificar a falha.
// shortcut: lê a sessão inteira a cada falha ociosa; sessões longas podem ser lentas. Subir para leitura incremental se isso aparecer.
export function lastErrorInSession(file: string | null): string | null {
  if (!file) return null;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let last: string | null = null;
  for (const line of text.split("\n")) {
    const m = /"errorMessage":"((?:[^"\\]|\\.)*)"/.exec(line);
    if (m) last = m[1].replace(/\\"/g, '"');
  }
  return last;
}

export function quotaReasonFromSession(file: string | null): string | null {
  const err = lastErrorInSession(file);
  return err !== null && classifyFailure(err) === "quota" ? err : null;
}
