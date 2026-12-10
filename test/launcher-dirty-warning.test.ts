import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// keep: #377, o launcher avisa quando sobe com alterações não commitadas, em qualquer branch.
const launcherSource = join(process.cwd(), "bin", "pi-factory");

function scratchRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-dirty-"));
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "feature/x");
  mkdirSync(join(root, "bin"));
  copyFileSync(launcherSource, join(root, "bin", "pi-factory"));
  chmodSync(join(root, "bin", "pi-factory"), 0o755);
  writeFileSync(join(root, "f.txt"), "a\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  mkdirSync(join(root, "stub"));
  writeFileSync(join(root, "stub", "pi"), "#!/usr/bin/env bash\necho stub\n");
  chmodSync(join(root, "stub", "pi"), 0o755);
  return root;
}

function stderrOf(root: string): string {
  return spawnSync(join(root, "bin", "pi-factory"), [], {
    encoding: "utf8",
    env: {
      PATH: `${join(root, "stub")}:/usr/bin:/bin`,
      HOME: root,
      HERDR_ENV: "1",
      HERDR_PANE_ID: "x",
      PI_ORCH_NO_SYNC: "1",
    },
  }).stderr;
}

test("#377: árvore suja numa branch que não é master gera aviso", () => {
  const root = scratchRepo();
  writeFileSync(join(root, "f.txt"), "alterado sem commit\n");
  assert.match(stderrOf(root), /alterações não commitadas/);
});

test("#377: árvore limpa não gera aviso de alterações", () => {
  assert.doesNotMatch(stderrOf(scratchRepo()), /alterações não commitadas/);
});
