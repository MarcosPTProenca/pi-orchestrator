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
  leases(): Promise<ReapLease[]>;
  release(holder: string): Promise<void>;
  note(holder: string): string;
  announce(notice: ReapNotice): void;
}

// keep: devolve em silêncio; só avisa de worktree que o treehouse recusou (suja ou sem push), uma vez por caminho, porque essa exige decisão do usuário.
export class OrphanReaper {
  private readonly told = new Set<string>();
  constructor(private readonly d: ReaperDeps) {}

  private running = false;

  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.cycle();
    } finally {
      this.running = false;
    }
  }

  private async cycle(): Promise<void> {
    const orphans = await this.d.leases();
    if (orphans.length === 0) {
      this.told.clear();
      return;
    }
    for (const o of orphans) {
      try {
        await this.d.release(o.holder);
      } catch {}
    }
    const still = new Set((await this.d.leases()).map((l) => l.path));
    for (const path of this.told) if (!still.has(path)) this.told.delete(path);
    const kept = orphans
      .filter((o) => still.has(o.path) && !this.told.has(o.path))
      .map((o) => ({ ...o, note: this.d.note(o.holder) }));
    if (kept.length === 0) return;
    for (const k of kept) this.told.add(k.path);
    this.d.announce({ released: [], kept });
  }
}
