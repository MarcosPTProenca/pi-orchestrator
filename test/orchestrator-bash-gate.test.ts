import { test } from "node:test";
import assert from "node:assert/strict";
import { orchestratorToolGate } from "../src/orchestrator/bash-gate.ts";

const bash = (command: string) => orchestratorToolGate("bash", { command });

test("orquestrador não edita nem escreve arquivos", () => {
  assert.ok(orchestratorToolGate("edit", {}));
  assert.ok(orchestratorToolGate("write", {}));
  assert.equal(orchestratorToolGate("read", {}), null);
});

test("bash de exploração é liberado", () => {
  for (const cmd of [
    "ls -la src",
    "rg -n foo src | head -20",
    "git log --oneline -5 && git status -sb",
    "git diff master...HEAD",
    "cat package.json | jq .scripts",
    "grep -rn 'a;b' src",
    "ls nope 2>/dev/null",
    "git log 2>&1 | head",
    "git branch --show-current",
    "git branch",
    "git branch -a",
    "git branch --list",
    "git branch -v",
    "git branch -r --contains HEAD",
  ])
    assert.equal(bash(cmd), null, cmd);
});

test("bash cria e gerencia issues nos trackers", () => {
  for (const cmd of [
    "gh issue create --title 'x' --body 'y; z'",
    "gh issue list --state open",
    "gh pr view 12",
    "glab issue create --title x",
    "az boards work-item create --title x",
  ])
    assert.equal(bash(cmd), null, cmd);
});

test("bash que altera código é recusado", () => {
  for (const cmd of [
    "echo x > src/a.ts",
    "echo x >> src/a.ts",
    "cat a | tee src/a.ts",
    "sed -i s/a/b/ src/a.ts",
    "find . -name x -delete",
    "find . -exec rm {} ;",
    "rm -rf src",
    "mv a b",
    "git commit -am x",
    "git push",
    "git checkout -b x",
    "git apply p.diff",
    'node -e \'require("fs").writeFileSync("a","b")\'',
    'python3 -c \'open("a","w")\'',
    "npm install",
    "gh pr merge 1",
    "gh api -X POST /repos/a/b/issues",
    "ls; rm a",
    "ls && rm a",
    "ls | xargs rm",
    "echo $(rm a)",
    "echo `rm a`",
    "cat <<EOF\nx\nEOF",
    "bash -c 'rm a'",
    "FOO=1 rm a",
    "/bin/rm a",
    "ls\nrm a",
    "sort -oa.ts b",
    "sort -ro a b",
    "sort --out=a b",
    "sort --compress-program=sh a",
    "echo x >&2a.ts",
    "echo x >/dev/nullx",
    "gh api -XPUT /repos/a/b/contents/x",
    "gh api -fmessage=x /repos/a/b/issues",
    "gh api --method=POST /x",
    "gh api --field=a=b /x",
    "git grep -O'rm a' x",
    "git log --outp=a",
    "git ls-remote --upload-pack=x .",
    "git branch feat",
    "git branch -d feat",
    "git branch -D feat",
    "git branch -m a b",
    "git branch --delete feat",
    "git branch -f main HEAD",
    "git branch -u origin/main",
  ])
    assert.ok(bash(cmd), cmd);
});

test("comandos extras vêm de PI_ORCH_BASH_ALLOW", () => {
  assert.ok(bash("plane issue create --title x"));
  process.env.PI_ORCH_BASH_ALLOW = "plane, notion";
  try {
    assert.equal(bash("plane issue create --title x"), null);
  } finally {
    delete process.env.PI_ORCH_BASH_ALLOW;
  }
});
