import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import orchestratorExtension from "../src/orchestrator/extension.ts";
import { scopeKey } from "../src/shared/lock.ts";
import { Store } from "../src/shared/store.ts";
import type { TaskRecord } from "../src/shared/contract.ts";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

// keep: caracterização do bloco PR pelo entry point. gh falso via PATH (test/fixtures/fake-gh); tempo e estado vêm de arquivos temporários.
function prFixture(number: number): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number,
          state: "OPEN",
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          headRefOid: "a".repeat(40),
          commits: { nodes: [] },
        },
      },
    },
  });
}

function taskFixture(projectPath: string, taskDir: string): TaskRecord {
  const now = new Date().toISOString();
  return {
    task_id: "t-abcd1234",
    project_id: "p",
    project_path: projectPath,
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
    artifacts: ["https://github.com/acme/app/pull/200"],
    last_report_key: null,
    notified: true,
    error: null,
    source: "https://github.com/acme/app/issues/7",
  } as unknown as TaskRecord;
}

test("CARACTERIZAÇÃO: tarefa com PR aberta é consultada no GitHub ao iniciar a sessão", async () => {
  const root = mkdtempSync(join(tmpdir(), "char-pr-"));
  const stateDir = join(root, "state");
  const project = join(root, "project");
  const taskDir = join(stateDir, "tasks", "t-abcd1234");
  mkdirSync(project, { recursive: true });
  mkdirSync(taskDir, { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", ["-C", project, "remote", "add", "origin", "git@github.com:acme/app.git"]);
  const prJson = join(root, "pr.json");
  const log = join(root, "gh.log");
  writeFileSync(prJson, prFixture(200));
  // keep: owner_key = scopeKey(project) faz a tarefa pertencer a esta sessão (Orchestrator.mine).
  new Store(join(stateDir, "state.json")).mutate((s) => {
    s.tasks["t-abcd1234"] = { ...taskFixture(project, taskDir), owner_key: scopeKey(project) };
  });

  const bin = resolve("test/fixtures/fake-gh");
  const overrides: Record<string, string> = {
    PI_ORCH_STATE_DIR: stateDir,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    FAKE_GH_PR_JSON: prJson,
    FAKE_GH_LOG: log,
  };
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const handlers = new Map<string, Handler[]>();
  try {
    const pi = new Proxy({} as ExtensionAPI, {
      get: (_t, prop) =>
        prop === "on" ? (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]) : () => undefined,
    });
    orchestratorExtension(pi);
    const sessionStart = handlers.get("session_start") ?? [];
    for (const h of sessionStart) await h({}, { cwd: project, sessionManager: { getEntries: () => [] } });
    const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
    // keep: a consulta carrega owner, repo e número da PR da URL da tarefa (acme/app#200); sem isso a caracterização aceitaria uma PR errada.
    assert.match(calls, /api graphql/, "o runtime deve consultar a PR no GitHub ao iniciar a sessão");
    assert.match(calls, /-F owner=acme/, "a consulta deve usar o owner da PR");
    assert.match(calls, /-F name=app/, "a consulta deve usar o repositório da PR");
    assert.match(calls, /-F n=200/, "a consulta deve usar o número da PR");
  } finally {
    // keep: encerra o supervisor (timers e hook) para o processo de teste não ficar pendurado.
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, {});
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
