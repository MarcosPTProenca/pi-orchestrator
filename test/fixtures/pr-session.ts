import type { PrGateway } from "../../src/orchestrator/extension.ts";
import type { PrState } from "../../src/shared/prs.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopeKey } from "../../src/shared/lock.ts";
import type { TaskRecord } from "../../src/shared/contract.ts";
import { Store } from "../../src/shared/store.ts";

// keep: cenário compartilhado pelos testes de PR: projeto git com origin no GitHub e uma tarefa done com PR aberta e aba viva.
export function prSessionFixture(prNumber = 200): { root: string; stateDir: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "pr-session-"));
  const stateDir = join(root, "state");
  const project = join(root, "project");
  const taskDir = join(stateDir, "tasks", "t-abcd1234");
  mkdirSync(project, { recursive: true });
  mkdirSync(taskDir, { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", ["-C", project, "remote", "add", "origin", "git@github.com:acme/app.git"]);
  const now = new Date().toISOString();
  const task = {
    task_id: "t-abcd1234",
    project_id: "p",
    project_path: project,
    role: "worker",
    worker_id: "w",
    workspace_id: "ws",
    tab_id: "tab-1",
    pane_id: "pane-1",
    terminal_id: "term-1",
    status: "done",
    task_dir: taskDir,
    brief_path: join(taskDir, "brief.md"),
    created_at: now,
    updated_at: now,
    deadline_at: null,
    question: null,
    result: "ok",
    artifacts: [`https://github.com/acme/app/pull/${prNumber}`],
    last_report_key: null,
    notified: true,
    error: null,
    source: "https://github.com/acme/app/issues/7",
    owner_key: scopeKey(project),
  } as unknown as TaskRecord;
  new Store(join(stateDir, "state.json")).mutate((s) => {
    s.tasks[task.task_id] = task;
  });
  return { root, stateDir, project };
}

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
// keep: ferramenta capturada no registerTool do pi simulado; execute recebe os parâmetros brutos da chamada.
export interface CapturedTool {
  name: string;
  execute: (id: string, raw: Record<string, unknown>) => unknown;
}

// keep: sessão de extensão simulada: captura os handlers de evento e restaura o ambiente ao encerrar.
export function startPrSession(stateDir: string): {
  pi: ExtensionAPI;
  startSession: (cwd: string) => Promise<void>;
  endSession: () => Promise<void>;
  restore: () => void;
  tools: () => Map<string, CapturedTool>;
} {
  const envBefore = { PI_ORCH_STATE_DIR: process.env.PI_ORCH_STATE_DIR, PATH: process.env.PATH };
  process.env.PI_ORCH_STATE_DIR = stateDir;
  process.env.PATH = `${resolve("test/fixtures/fake-gh")}:${process.env.PATH ?? ""}`;
  const handlers = new Map<string, Handler[]>();
  const registered = new Map<string, CapturedTool>();
  const pi = new Proxy({} as ExtensionAPI, {
    get: (_t, prop) => {
      if (prop === "on") return (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]);
      if (prop === "registerTool")
        return (t: { name: string; execute: (id: string, raw: Record<string, unknown>) => unknown }) =>
          registered.set(t.name, t);
      return () => undefined;
    },
  });
  return {
    tools: () => registered,
    pi,
    startSession: async (cwd: string) => {
      for (const h of handlers.get("session_start") ?? [])
        await h({}, { cwd, sessionManager: { getEntries: () => [] } });
    },
    endSession: async () => {
      for (const h of handlers.get("session_shutdown") ?? []) await h({}, {});
    },
    restore: () => {
      for (const [k, v] of Object.entries(envBefore)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

// keep: escrita de merge não prevista: se um teste de leitura a disparar, falha em vez de tocar o GitHub.
export const noMergeWrites: Pick<PrGateway, "mergeGithub" | "runMerge"> = {
  mergeGithub: () => {
    throw new Error("merge não previsto neste teste");
  },
  runMerge: () => Promise.reject(new Error("merge não previsto neste teste")),
};

// keep: gateway de GitHub fake que registra cada consulta em `calls` ("fetch:N" ou "fetchAt:N") e devolve o estado de `stateOf`.
export function recordingGateway(calls: string[], stateOf: (number: number) => Promise<PrState>): PrGateway {
  return {
    fetchPrState: (_remote, number) => {
      calls.push(`fetch:${number}`);
      return stateOf(number);
    },
    fetchPrStateAt: (_projectPath, pr) => {
      calls.push(`fetchAt:${pr.number}`);
      return stateOf(pr.number);
    },
    ...noMergeWrites,
  };
}
