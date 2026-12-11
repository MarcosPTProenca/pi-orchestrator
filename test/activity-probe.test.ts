import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childAlive, worktreeAgeMs } from "../src/orchestrator/activity-probe.ts";

function fakeProc(entries: Record<number, number>): string {
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  for (const [pid, ppid] of Object.entries(entries)) {
    mkdirSync(join(root, pid), { recursive: true });
    writeFileSync(join(root, pid, "stat"), `${pid} (node) S ${ppid} 1 1 0 -1 0\n`);
  }
  return root;
}

test("childAlive: neto vivo de descendente conta; processo sem filho não", () => {
  const root = fakeProc({ 100: 1, 101: 100, 102: 101, 200: 1 });
  try {
    assert.equal(childAlive(100, root), true, "100 -> 101 -> 102 é descendência");
    assert.equal(childAlive(200, root), false, "200 não tem filhos");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeAgeMs: idade do arquivo mais novo, ignorando node_modules e .git", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-"));
  try {
    const old = Date.now() - 60 * 60_000;
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "node_modules"));
    mkdirSync(join(dir, ".git"));
    const a = join(dir, "src", "a.ts");
    const noise = join(dir, "node_modules", "x.js");
    const g = join(dir, ".git", "index");
    for (const f of [a, noise, g]) writeFileSync(f, "x");
    utimesSync(a, old / 1000, old / 1000);
    utimesSync(noise, Date.now() / 1000, Date.now() / 1000);
    utimesSync(g, Date.now() / 1000, Date.now() / 1000);
    const age = worktreeAgeMs(dir, Date.now());
    assert.ok(age !== null && age >= 59 * 60_000, `esperava ~60 min, veio ${age}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worktreeAgeMs: caminho ausente devolve null", () => {
  assert.equal(worktreeAgeMs(join(tmpdir(), "nao-existe-xyz-123"), Date.now()), null);
});
