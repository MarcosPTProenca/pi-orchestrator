import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ACKS_FILE = "acks.json";

export interface AckEntry {
  action_id: string | null;
  ask_id: string | null;
  received_at: string;
}

const ASK_MARKER_RE = /\[resposta à pergunta ([^\]]+)\]/;
const ACTION_MARKER_RE = /\[action_id:([^\]]+)\]/;

export function formatActionBody(body: string, actionId: string): string {
  return `[action_id:${actionId}] ${body}`;
}

export function parseIncomingAckMarkers(text: string): { ask_id: string | null; action_id: string | null } {
  const askId = ASK_MARKER_RE.exec(text)?.[1]?.trim() || null;
  const actionId = ACTION_MARKER_RE.exec(text)?.[1]?.trim() || null;
  return { ask_id: askId, action_id: actionId };
}

export function readAcks(taskDir: string): AckEntry[] {
  const file = join(taskDir, ACKS_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { acks?: unknown };
    return Array.isArray(parsed.acks) ? (parsed.acks as AckEntry[]) : [];
  } catch {
    return [];
  }
}

function matchesAck(entry: AckEntry, query: { action_id?: string | null; ask_id?: string | null }): boolean {
  if (query.action_id && entry.action_id === query.action_id) return true;
  return Boolean(query.ask_id && entry.ask_id === query.ask_id);
}

export function hasDurableAck(taskDir: string, query: { action_id?: string | null; ask_id?: string | null }): boolean {
  if (!query.action_id && !query.ask_id) return false;
  return readAcks(taskDir).some((entry) => matchesAck(entry, query));
}

export function appendAck(taskDir: string, entry: AckEntry): boolean {
  if (!entry.action_id && !entry.ask_id) return false;
  const existing = readAcks(taskDir);
  if (existing.some((item) => matchesAck(item, entry))) return false;
  mkdirSync(taskDir, { recursive: true });
  const file = join(taskDir, ACKS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ acks: [...existing, entry] }, null, 2)}\n`);
  renameSync(tmp, file);
  return true;
}
