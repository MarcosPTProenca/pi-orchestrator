interface ReapLease {
  path: string;
  holder: string;
  project: string;
}

interface ReapNotice {
  released: ReapLease[];
  kept: (ReapLease & { note: string })[];
}

export interface ReaperDeps {
  leases(): ReapLease[];
  release(holder: string): void;
  note(holder: string): string;
  announce(notice: ReapNotice): void;
}

// keep: devolve as worktrees de tarefas terminais e avisa só quando algo muda; a worktree suja fica e não repete o aviso a cada ciclo.
export class OrphanReaper {
  private readonly told = new Set<string>();
  constructor(private readonly d: ReaperDeps) {}

  run(): void {
    const orphans = this.d.leases();
    for (const o of orphans) {
      try {
        this.d.release(o.holder);
      } catch {}
    }
    if (orphans.length === 0) return;
    const still = new Set(this.d.leases().map((l) => l.path));
    const released = orphans.filter((o) => !still.has(o.path));
    const kept = orphans
      .filter((o) => still.has(o.path) && !this.told.has(o.path))
      .map((o) => ({ ...o, note: this.d.note(o.holder) }));
    for (const k of kept) this.told.add(k.path);
    if (released.length > 0 || kept.length > 0) this.d.announce({ released, kept });
  }
}
