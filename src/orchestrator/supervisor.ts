import { startHook as startHookServer, type HookHandle } from "../shared/hook.ts";
import { statusKind, wakesLlm } from "../policy/event-policy.ts";
import type { WatchEvent } from "./orchestrator.ts";

export interface SupervisorStats {
  sweepRuns: number;
  idleRuns: number;
  reapRuns: number;
  webhookWakes: number;
  catchUpDelivered: number;
  llmWakeups: number;
}

export interface OrchestratorSupervisorOptions {
  dryRun?: boolean;
  hookToken: string;
  hookPort?: number;
  sweepIntervalMs: number;
  idleIntervalMs: number;
  reapIntervalMs: number;
  sweep: () => Promise<WatchEvent[]>;
  noticeFor: (taskId: string) => Promise<WatchEvent | null>;
  pendingNotices: () => Promise<WatchEvent[]>;
  onNotice: (event: WatchEvent) => Promise<void>;
  onCatchUp: (events: WatchEvent[]) => void;
  setHook: (url: string, token: string) => void;
  reconcile: () => Promise<void>;
  checkIdle: () => Promise<void>;
  reapOrphans: () => Promise<void>;
}

function makeDefaultIntervals() {
  return {
    sweepIntervalMs: Number(process.env.PI_ORCH_SWEEP_MS ?? 20_000),
    idleIntervalMs: 30_000,
    reapIntervalMs: Number(process.env.PI_ORCH_REAP_MS ?? 120_000),
  };
}

export type OrchestratorSupervisorConfig = Omit<
  OrchestratorSupervisorOptions,
  "sweepIntervalMs" | "idleIntervalMs" | "reapIntervalMs"
> &
  Partial<Pick<OrchestratorSupervisorOptions, "sweepIntervalMs" | "idleIntervalMs" | "reapIntervalMs">>;

export class OrchestratorSupervisor {
  private readonly opts: OrchestratorSupervisorOptions;
  private hookHandle: HookHandle | undefined;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private reapTimer: ReturnType<typeof setInterval> | undefined;
  private sweeping = false;
  private idling = false;
  private reaping = false;
  private readonly counters: SupervisorStats = {
    sweepRuns: 0,
    idleRuns: 0,
    reapRuns: 0,
    webhookWakes: 0,
    catchUpDelivered: 0,
    llmWakeups: 0,
  };

  constructor(config: OrchestratorSupervisorConfig) {
    this.opts = { ...makeDefaultIntervals(), ...config };
  }

  get hookUrl(): string | undefined {
    return this.hookHandle?.url;
  }

  stats(): SupervisorStats {
    return { ...this.counters };
  }

  private async deliver(event: WatchEvent): Promise<void> {
    await this.opts.onNotice(event);
    if (event.kind === "ask" || event.kind === "replan" || wakesLlm(statusKind(event.status))) {
      this.counters.llmWakeups += 1;
    }
  }

  async startHook(): Promise<void> {
    if (this.opts.dryRun || this.hookHandle) return;
    this.hookHandle = await startHookServer(
      this.opts.hookToken,
      async (taskId) => {
        const event = await this.opts.noticeFor(taskId);
        if (!event) return;
        this.counters.webhookWakes += 1;
        await this.deliver(event);
      },
      this.opts.hookPort ?? Number(process.env.PI_ORCH_HOOK_PORT ?? 0),
    );
    this.opts.setHook(this.hookHandle.url, this.opts.hookToken);
  }

  async runSweep(): Promise<void> {
    if (this.opts.dryRun || this.sweeping) return;
    this.sweeping = true;
    this.counters.sweepRuns += 1;
    try {
      for (const event of await this.opts.sweep()) await this.deliver(event);
    } catch {
      return;
    } finally {
      this.sweeping = false;
    }
  }

  async runIdle(): Promise<void> {
    if (this.opts.dryRun || this.idling) return;
    this.idling = true;
    this.counters.idleRuns += 1;
    try {
      await this.opts.checkIdle();
    } catch {
      return;
    } finally {
      this.idling = false;
    }
  }

  async runReap(): Promise<void> {
    if (this.opts.dryRun || this.reaping) return;
    this.reaping = true;
    this.counters.reapRuns += 1;
    try {
      await this.opts.reapOrphans();
    } catch {
      return;
    } finally {
      this.reaping = false;
    }
  }

  async catchUp(): Promise<WatchEvent[]> {
    if (this.opts.dryRun) return [];
    await this.opts.reconcile();
    const pending = await this.opts.pendingNotices();
    if (pending.length > 0) {
      this.opts.onCatchUp(pending);
      this.counters.catchUpDelivered += pending.length;
    }
    return pending;
  }

  async start(): Promise<void> {
    if (this.opts.dryRun) return;
    void this.runReap();
    await this.runIdle();
    await this.startHook();
    this.sweepTimer ??= setInterval(() => void this.runSweep(), this.opts.sweepIntervalMs);
    this.sweepTimer.unref();
    this.idleTimer ??= setInterval(() => void this.runIdle(), this.opts.idleIntervalMs);
    this.idleTimer.unref();
    this.reapTimer ??= setInterval(() => void this.runReap(), this.opts.reapIntervalMs);
    this.reapTimer.unref();
  }

  stop(): void {
    this.hookHandle?.close();
    this.hookHandle = undefined;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    if (this.reapTimer) clearInterval(this.reapTimer);
    this.reapTimer = undefined;
  }
}
