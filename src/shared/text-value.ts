export function textOf(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

export function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(textOf(e, "erro desconhecido"));
}
