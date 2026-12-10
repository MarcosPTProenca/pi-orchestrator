import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirtyOriginNotice } from "../src/shared/origin-dirty.ts";

// keep: #378, aprovar plano com checkout de origem sujo avisa o operador, sem bloquear: as alterações podem ser de propósito.
// keep: #378, base de repositório real para os casos de git.
function repoWithCommit(): string {
  const dir = mkdtempSync(join(tmpdir(), "origin-dirty-"));
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "f.txt"), "a\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

test("#378: origem suja em um dos projetos do plano gera aviso com o caminho", () => {
  const notice = dirtyOriginNotice(["/a", "/b"], (p) => (p === "/b" ? " M src/x.ts" : ""));
  assert.match(notice ?? "", /\/b/);
  assert.match(notice ?? "", /alterações não commitadas/);
});

test("#378: origens limpas não geram aviso", () => {
  assert.equal(
    dirtyOriginNotice(["/a"], () => ""),
    null,
  );
});

test("#378: arquivo novo não rastreado não gera aviso", () => {
  const dir = repoWithCommit();
  writeFileSync(join(dir, "novo.txt"), "x\n");
  assert.equal(dirtyOriginNotice([dir]), null);
});

test("#378: repositório real com alteração rastreada gera aviso", () => {
  const dir = repoWithCommit();
  writeFileSync(join(dir, "f.txt"), "b\n");
  assert.match(dirtyOriginNotice([dir]) ?? "", /alterações não commitadas/);
});
