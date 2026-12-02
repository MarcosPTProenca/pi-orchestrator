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

// keep: devolve em silêncio; só avisa de worktree que o treehouse recusou (suja ou sem push), uma vez por caminho, porque essa exige decisão do usuário.
export class OrphanReaper {
  private readonly told = new Set<string>();
  constructor(private readonly d: ReaperDeps) {}

  run(): void {
    const orphans = this.d.leases();
    if (orphans.length === 0) {
      this.told.clear();
      return;
    }
    for (const o of orphans) {
      try {
        this.d.release(o.holder);
      } catch {}
    }
    const still = new Set(this.d.leases().map((l) => l.path));
    for (const path of this.told) if (!still.has(path)) this.told.delete(path);
    const kept = orphans
      .filter((o) => still.has(o.path) && !this.told.has(o.path))
      .map((o) => ({ ...o, note: this.d.note(o.holder) }));
    if (kept.length === 0) return;
    for (const k of kept) this.told.add(k.path);
    this.d.announce({ released: [], kept });
  }
}
