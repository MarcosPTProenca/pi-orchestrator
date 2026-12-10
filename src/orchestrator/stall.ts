import { createHash } from "node:crypto";
import { readJsonOr, writeJsonAtomic } from "../shared/atomic-json.ts";

type Mark = { digest: string; since: number; lastAlert: number | null };

// keep: com arquivo, o marco do travamento sobrevive ao restart; sem ele, o alerta atrasaria um intervalo inteiro.
export class StallWatch {
  private marks: Map<string, Mark>;

  constructor(private readonly file?: string) {
    this.marks = new Map(Object.entries(file ? readJsonOr<Record<string, Mark>>(file, {}) : {}));
  }

  observe(taskId: string, output: string, now: number, afterMs: number): boolean {
    const digest = createHash("sha1").update(output.trimEnd()).digest("hex");
    const prev = this.marks.get(taskId);
    if (!prev || prev.digest !== digest) {
      this.marks.set(taskId, { digest, since: now, lastAlert: null });
      this.save();
      return false;
    }
    const base = prev.lastAlert ?? prev.since;
    if (now - base < afterMs) return false;
    prev.lastAlert = now;
    this.save();
    return true;
  }

  stalledMinutes(taskId: string, now: number): number | null {
    const prev = this.marks.get(taskId);
    if (!prev) return null;
    return Math.max(1, Math.round((now - prev.since) / 60_000));
  }

  prune(runningIds: Set<string>): void {
    for (const id of this.marks.keys()) if (!runningIds.has(id)) this.marks.delete(id);
    this.save();
  }

  private save(): void {
    if (this.file) writeJsonAtomic(this.file, Object.fromEntries(this.marks));
  }
}

export function stallNoticeFor(
  stalled: { task_id: string; project_id: string; stalled_min?: number }[],
  afterMin: number,
  label: (projectId: string) => string,
): string {
  const items = stalled
    .map((s) => `${s.task_id} (${label(s.project_id)}, ~${s.stalled_min ?? afterMin} min sem saída)`)
    .join(", ");
  return `Workers ativos travados ou sem saída nova (limiar ${afterMin} min): ${items}. Não deixe worker travado em aberto: confira já com orch_logs; se estiver preso, destrave com orch_send ou encerre/relance com orch_cancel + orch_relaunch.`;
}
