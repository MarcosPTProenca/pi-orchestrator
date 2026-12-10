import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

// keep: escrita atômica: grava num .tmp único do processo e renomeia; um crash no meio deixa o arquivo anterior intacto.
export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

// keep: arquivo ausente ou corrompido vira o valor padrão; um estado ilegível não pode derrubar a extensão.
export function readJsonOr<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}
