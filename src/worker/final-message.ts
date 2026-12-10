import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { maskSecrets } from "../shared/logs.ts";

export const FINAL_MESSAGE_FILE = "final-message.txt";
// keep: #387, limite para o texto final não virar log; o relatório oficial continua sendo o orch_report.
// shortcut: texto acima de 4000 caracteres é cortado no fim; quem precisar da íntegra lê a sessão. Subir se o corte esconder pendência.
const MAX_CHARS = 4000;

export function lastAssistantText(messages: readonly unknown[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown };
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    const text = m.content
      .filter(
        (c): c is { type: string; text: string } =>
          typeof c === "object" &&
          c !== null &&
          (c as { type?: unknown }).type === "text" &&
          typeof (c as { text?: unknown }).text === "string",
      )
      .map((c) => c.text)
      .join("\n")
      .trim();
    if (text !== "") return text;
  }
  return null;
}

export function saveFinalMessage(taskDir: string, messages: readonly unknown[]): void {
  const text = lastAssistantText(messages);
  if (text === null) return;
  writeFileSync(join(taskDir, FINAL_MESSAGE_FILE), maskSecrets(text).slice(0, MAX_CHARS));
}
