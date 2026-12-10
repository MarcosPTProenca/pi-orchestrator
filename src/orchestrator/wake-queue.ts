import { readJsonOr, writeJsonAtomic } from "../shared/atomic-json.ts";

export interface WakeEntry {
  lifecycle_id: string;
  kind: string;
  task_id: string | null;
}

// keep: fila de avisos durável. Deduplica por lifecycle_id e grava de forma atômica, para um restart não perder nem duplicar aviso.
export class WakeQueue {
  private entries: WakeEntry[];

  constructor(private readonly file: string) {
    this.entries = readJsonOr<WakeEntry[]>(file, []);
  }

  enqueue(entry: WakeEntry): boolean {
    if (this.entries.some((e) => e.lifecycle_id === entry.lifecycle_id)) return false;
    this.entries.push(entry);
    writeJsonAtomic(this.file, this.entries);
    return true;
  }

  pending(): WakeEntry[] {
    return [...this.entries];
  }
}
