import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asPromise } from "../src/shared/promise.ts";

export { asPromise };
import type { HerdrPort, PaneInfo, TabResult, WorkspaceResult } from "../src/shared/herdr.ts";
import { Orchestrator, type OrchDeps } from "../src/orchestrator/orchestrator.ts";
import { Store } from "../src/shared/store.ts";

export type WaitFn = (
  target: string,
  until: string[],
  timeoutMs: number,
) => Promise<{ reached: string } | { timeout: true }>;

export class FakeHerdr implements HerdrPort {
  calls: { op: string; args: unknown }[] = [];
  panesList: PaneInfo[] = [];
  workspaces = new Set<string>();
  tabOf = new Map<string, string>();
  nextId = 1;
  failStart = false;
  failPresentation = false;
  version = "0.9.1";
  waitImpl: WaitFn = () => Promise.resolve({ timeout: true });

  private newPane(cwd: string, tabId: string): { pane_id: string; terminal_id: string } {
    const n = this.nextId++;
    const pane_id = `${tabId.split(":")[0]}:p${n}`;
    const terminal_id = `term_${pane_id}`;
    this.panesList.push({ pane_id, terminal_id, cwd, agent: null, agent_status: null });
    this.tabOf.set(pane_id, tabId);
    return { pane_id, terminal_id };
  }

  createWorkspace(a: { cwd: string; label: string }): Promise<WorkspaceResult> {
    this.calls.push({ op: "createWorkspace", args: a });
    const workspace_id = `w${this.nextId++}`;
    this.workspaces.add(workspace_id);
    const seeded_tab_id = `${workspace_id}:t1`;
    const pane = this.newPane(a.cwd, seeded_tab_id);
    return Promise.resolve({ workspace_id, seeded_tab_id, ...pane });
  }

  workspaceIds(): Promise<string[]> {
    return Promise.resolve([...this.workspaces]);
  }

  createTab(a: { workspaceId: string; cwd: string; label: string; env: Record<string, string> }): Promise<TabResult> {
    this.calls.push({ op: "createTab", args: a });
    const tab_id = `${a.workspaceId}:t${this.nextId++}`;
    const pane = this.newPane(a.cwd, tab_id);
    return Promise.resolve({ tab_id, ...pane });
  }

  closeTab(tabId: string): Promise<void> {
    this.calls.push({ op: "closeTab", args: tabId });
    const paneIds = [...this.tabOf.entries()].filter(([, t]) => t === tabId).map(([p]) => p);
    this.panesList = this.panesList.filter((p) => !paneIds.includes(p.pane_id));
    const wsId = tabId.split(":")[0];
    if (![...this.panesList].some((p) => p.pane_id.startsWith(`${wsId}:`))) this.workspaces.delete(wsId);
    return Promise.resolve();
  }

  closeWorkspace(workspaceId: string): Promise<void> {
    this.calls.push({ op: "closeWorkspace", args: workspaceId });
    this.panesList = this.panesList.filter((p) => !p.pane_id.startsWith(`${workspaceId}:`));
    this.workspaces.delete(workspaceId);
    return Promise.resolve();
  }

  clientVersion(): Promise<string | null> {
    return Promise.resolve(this.version);
  }

  runInPane(paneId: string, command: string): Promise<void> {
    this.calls.push({ op: "runInPane", args: { paneId, command } });
    if (this.failStart) return Promise.reject(new Error("runInPane falhou (simulado)"));
    return Promise.resolve();
  }

  reportPaneState(paneId: string, a: { source: string; state: string; seq: number }): Promise<void> {
    this.calls.push({ op: "reportPaneState", args: { paneId, ...a } });
    if (this.failPresentation) return Promise.reject(new Error("herdr pane report-metadata: comando desconhecido"));
    return Promise.resolve();
  }

  renamePane(paneId: string, label: string): Promise<void> {
    this.calls.push({ op: "renamePane", args: { paneId, label } });
    return Promise.resolve();
  }

  startAgent(a: { name: string; paneId: string; piArgs: string[]; timeoutMs: number }): Promise<void> {
    this.calls.push({ op: "startAgent", args: a });
    if (this.failStart) return Promise.reject(new Error("start falhou (simulado)"));
    return Promise.resolve();
  }

  prompt(target: string, text: string): Promise<void> {
    this.calls.push({ op: "prompt", args: { target, text } });
    return Promise.resolve();
  }

  async waitAgent(target: string, until: string[], timeoutMs: number, signal?: AbortSignal) {
    this.calls.push({ op: "waitAgent", args: { target, until } });
    if (signal?.aborted) throw new Error("aborted");
    return this.waitImpl(target, until, timeoutMs);
  }

  panes(): Promise<PaneInfo[]> {
    return Promise.resolve(this.panesList.map((p) => ({ ...p })));
  }

  readRecent(target: string): Promise<string> {
    this.calls.push({ op: "readRecent", args: target });
    return Promise.resolve(this.recentText);
  }

  recentText = "";

  opsOf(op: string): { op: string; args: unknown }[] {
    return this.calls.filter((c) => c.op === op);
  }
}

export interface Harness {
  herdr: FakeHerdr;
  orch: Orchestrator;
  stateDir: string;
  project: string;
  clock: { ms: number };
  extra: Partial<OrchDeps>;
}

function orchestratorFor(
  stateDir: string,
  herdr: FakeHerdr,
  clock: { ms: number },
  presentationSpaces?: boolean,
  extra: Partial<OrchDeps> = {},
): Orchestrator {
  let counter = 0;
  return new Orchestrator({
    leaseWorktree: (_projectPath, taskId) => join(stateDir, "worktrees", taskId),
    ...extra,
    herdr,
    store: new Store(join(stateDir, "state.json")),
    tasksDir: join(stateDir, "tasks"),
    workerExtPath: "/fake/worker-ext.ts",
    prReviewHookPath: "/fake/pr-review/hook.ts",
    now: () => clock.ms,
    newHex: () => (++counter).toString(16).padStart(8, "a"),
    availableModels: () => ["claude-bridge/claude-haiku-5-5", "openai-codex/gpt-6.1-sol"],
    dryRun: false,
    presentationSpaces,
  });
}

// keep: novo processo sobre o mesmo state.json, como um reinício real faria; testa o que foi persistido.
export function reopenHarness(h: Harness, presentationSpaces?: boolean): Orchestrator {
  return orchestratorFor(h.stateDir, h.herdr, h.clock, presentationSpaces, h.extra);
}

export function makeHarness(
  opts: { presentationSpaces?: boolean; herdrVersion?: string; extra?: Partial<OrchDeps> } = {},
): Harness {
  const stateDir = mkdtempSync(join(tmpdir(), "orch-state-"));
  const project = mkdtempSync(join(tmpdir(), "orch-proj-"));
  mkdirSync(join(project, ".git"));
  const herdr = new FakeHerdr();
  herdr.version = opts.herdrVersion ?? "0.9.1";
  const clock = { ms: Date.parse("2026-11-16T12:00:00Z") };
  const extra = opts.extra ?? {};
  const orch = orchestratorFor(stateDir, herdr, clock, opts.presentationSpaces, extra);
  return { herdr, orch, stateDir, project, clock, extra };
}

// keep: delegação com acceptance gera ticket, que exige script oficial (test) no package.json do projeto.
export function writeManifest(project: string): void {
  writeFileSync(join(project, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
}

export function writeReport(taskDir: string, taskId: string, body: Record<string, unknown>, stamp = "t"): void {
  writeFileSync(
    join(taskDir, "report.json"),
    JSON.stringify({ task_id: taskId, question: null, artifacts: [], result: "", reported_at: stamp, ...body }),
  );
}

export type Json = Record<string, unknown>;

export function readJson<T = Json>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function orchestratorIn(h: Harness, name: string, extra: Partial<OrchDeps>): Orchestrator {
  return new Orchestrator({
    leaseWorktree: (_p, id) => `/wt/${id}`,
    herdr: h.herdr,
    store: new Store(join(h.stateDir, `${name}.json`)),
    tasksDir: join(h.stateDir, `${name}-tasks`),
    workerExtPath: "/x",
    now: () => h.clock.ms,
    newHex: () => "fefefefe",
    availableModels: () => [],
    dryRun: false,
    ...extra,
  });
}
