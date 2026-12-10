import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface WakeEntry {
  lifecycle_id: string;
  kind: string;
  task_id: string | null;
}

// keep: fila de avisos durável. Deduplica por lifecycle_id, e cada escrita vai para um .tmp único que é renomeado (atômico), para um restart não perder nem duplicar aviso.
export class WakeQueue {
  private entries: WakeEntry[];

  constructor(private readonly file: string) {
    this.entries = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as WakeEntry[]) : [];
  }

  enqueue(entry: WakeEntry): boolean {
    if (this.entries.some((e) => e.lifecycle_id === entry.lifecycle_id)) return false;
    this.entries.push(entry);
    this.persist();
    return true;
  }

  pending(): WakeEntry[] {
    return [...this.entries];
  }

  private persist(): void {
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.entries));
    renameSync(tmp, this.file);
  }
}
