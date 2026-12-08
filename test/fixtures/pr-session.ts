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
