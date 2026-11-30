import { textOf } from "../src/shared/text-value.ts";

export interface StreamEvent {
  type: string;
  message?: Record<string, unknown>;
}

export interface TurnSummary {
  calls: string[];
  delegates: number;
  finalText: string;
}

export type Content = Record<string, unknown>[];

function parseLine(line: string): StreamEvent | null {
  if (!line.trim().startsWith("{")) return null;
  try {
    return JSON.parse(line) as StreamEvent;
  } catch {
    return null;
  }
}

export function streamEvents(text: string): StreamEvent[] {
  return text
    .split("\n")
    .map(parseLine)
    .filter((e): e is StreamEvent => e !== null);
}

export function contentOf(message: Record<string, unknown>): Content {
  return (message.content ?? []) as Content;
}

export function lastText(content: Content, previous: string): string {
  const texts = content.filter((c) => c.type === "text").map((c) => textOf(c.text));
  return texts.join("").trim() ? texts.join("\n") : previous;
}

export function parseTurn(text: string): TurnSummary {
  const turn: TurnSummary = { calls: [], delegates: 0, finalText: "" };
  for (const e of streamEvents(text)) {
    if (e.type !== "message_end" || e.message?.role !== "assistant") continue;
    const content = contentOf(e.message);
    turn.finalText = lastText(content, turn.finalText);
    for (const c of content) {
      if (c.type !== "toolCall") continue;
      turn.calls.push(String(c.name));
      if (c.name === "orch_delegate") turn.delegates++;
    }
  }
  return turn;
}
