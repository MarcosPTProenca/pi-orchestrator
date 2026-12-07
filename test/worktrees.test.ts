import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { leaseTreehouse, parseLeases, releaseLease, type WorktreeOps } from "../src/shared/worktrees.ts";

const STATUS = `A new version of treehouse is available
1     leased       ~/.treehouse/al-0802e3/1/al  (held by t-e19b2fae)
2     available    ~/.treehouse/al-0802e3/2/al
3     leased       ~/.treehouse/al-0802e3/3/al  (held by implement-x)
`;

function forEachRef(branches: Record<string, string>, pattern: string): string {
  const prefix = pattern.replace(/\*$/, "");
  return Object.entries(branches)
    .filter(([name]) => `refs/heads/${name}`.startsWith(prefix))
    .map(([name, sha]) => `${sha} refs/heads/${name}`)
    .join("\n");
}

function revParse(branches: Record<string, string>, args: string[]): string {
  if (args[1] === "--verify") {
    const ref = args[args.length - 1].replace("refs/heads/", "");
    if (ref in branches) return `${branches[ref]}\n`;
    throw new Error("fatal: Needed a single revision");
  }
  if (args[1] === "--short") return "abc1234\n";
  return "abc1234def\n";
}

function fakeOps(
  over: Partial<{
    dirty: string;
    remoteContains: string;
    returned: string[];
    failStash: boolean;
    branches: Record<string, string>;
  }> = {},
): WorktreeOps & { returned: string[]; calls: string[][]; branches: Record<string, string> } {
  const returned: string[] = [];
  const calls: string[][] = [];
  // keep: branches existentes (nome -> sha). Criar uma já existente falha, como o git real.
  const branches: Record<string, string> = { ...(over.branches ?? {}) };
  return {
    returned,
    calls,
    branches,
    status: () => STATUS,
    git: (_path, args) => {
      calls.push(args);
      if (args[0] === "status") return over.dirty ?? "";
      if (args[0] === "branch" && args[1] === "-r") return over.remoteContains ?? "  origin/master";
      if (args[0] === "branch") {
        const name = args[1];
        if (name in branches) throw new Error(`fatal: a branch '${name}' already exists`);
        branches[name] = "abc1234def";
        return "";
      }
      if (args[0] === "stash") {
        if (over.failStash) throw new Error("stash falhou");
        return "";
      }
      if (args[0] === "for-each-ref") return forEachRef(branches, args[2]);
      if (args[0] === "rev-parse") return revParse(branches, args);
      throw new Error("git inesperado " + args.join(" "));
    },
    returnTree: (path) => {
      returned.push(path);
    },
  };
}

test("parseLeases pega só arrendamentos com titular e expande ~", () => {
  const leases = parseLeases(STATUS, "/home/u");
  assert.deepEqual(
    leases.map((l) => [l.holder, l.path]),
    [
      ["t-e19b2fae", "/home/u/.treehouse/al-0802e3/1/al"],
      ["implement-x", "/home/u/.treehouse/al-0802e3/3/al"],
    ],
  );
});

test("parseLeases aceita a saída do treehouse 3.x com branch entre colchetes", () => {
  const v3 = `base  master  (repository default)\n1     leased       ~/.treehouse/al-0802e3/1/al  [feat/x]  (held by t-e19b2fae)\n2     available    ~/.treehouse/al-0802e3/2/al  (detached)\n3     leased       ~/.treehouse/al-0802e3/3/al  (detached)  (held by implement-x)\n`;
  const leases = parseLeases(v3, "/home/u");
  assert.deepEqual(
    leases.map((l) => [l.holder, l.path]),
    [
      ["t-e19b2fae", "/home/u/.treehouse/al-0802e3/1/al"],
      ["implement-x", "/home/u/.treehouse/al-0802e3/3/al"],
    ],
  );
});

test("devolve a worktree de uma tarefa limpa e já enviada", () => {
  const ops = fakeOps();
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, true);
  assert.deepEqual(ops.returned, ["/home/u/.treehouse/al-0802e3/1/al"]);
});

test("devolve árvore suja guardando as alterações em stash com a tarefa no nome", () => {
  const ops = fakeOps({ dirty: " M src/x.ts" });
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, true);
  assert.deepEqual(
    ops.calls.find((c) => c[0] === "stash"),
    ["stash", "push", "-u", "-m", "orch-wip t-e19b2fae"],
  );
  assert.match(note.message, /stash/);
  assert.deepEqual(ops.returned, ["/home/u/.treehouse/al-0802e3/1/al"]);
});

test("não devolve árvore suja se não conseguir guardar as alterações", () => {
  const ops = fakeOps({ dirty: " M src/x.ts", failStash: true });
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, false);
  assert.match(note.message, /stash/);
  assert.match(note.message, /\.treehouse\/al-0802e3\/1\/al/);
  assert.deepEqual(ops.returned, []);
});

test("devolve commit sem push guardando o HEAD numa branch wip/ antes de devolver", () => {
  const ops = fakeOps({ remoteContains: "" });
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, true);
  assert.deepEqual(
    ops.calls.find((c) => c[0] === "branch" && c[1] !== "-r"),
    ["branch", "wip/t-e19b2fae-abc1234", "HEAD"],
  );
  assert.match(note.message, /wip\/t-e19b2fae-abc1234/);
  assert.deepEqual(ops.returned, ["/home/u/.treehouse/al-0802e3/1/al"]);
});

test("titular que não é a tarefa não é tocado", () => {
  const ops = fakeOps();
  const note = releaseLease(ops, "/repo", "t-nao-existe", "/home/u");
  assert.equal(note.released, false);
  assert.deepEqual(ops.returned, []);
});

test("leaseTreehouse arrenda com o holder da tarefa e devolve o caminho impresso", () => {
  const calls: { repo: string; args: string[] }[] = [];
  const path = leaseTreehouse("/repo", "t-1", (repo, args) => {
    calls.push({ repo, args });
    return "\u{1F333} Setting up worktree...\n/home/u/.treehouse/p/5/repo\n";
  });
  assert.equal(path, "/home/u/.treehouse/p/5/repo");
  assert.deepEqual(calls, [{ repo: "/repo", args: ["get", "--lease", "--lease-holder", "t-1"] }]);
});

test("leaseTreehouse propaga falha do treehouse e recusa saída sem caminho absoluto", () => {
  assert.throws(
    () =>
      leaseTreehouse("/repo", "t-1", () => {
        throw new Error("no pool");
      }),
    /no pool/,
  );
  assert.throws(() => leaseTreehouse("/repo", "t-1", () => "sem caminho\n"), /caminho absoluto/);
});

function asyncOps(dirty: string) {
  const returned: string[] = [];
  return {
    returned,
    ops: {
      status: () => Promise.resolve(STATUS),
      git: (_p: string, args: string[]) => Promise.resolve(args[0] === "status" ? dirty : "  origin/master"),
      returnTree: (p: string) => Promise.resolve(void returned.push(p)),
    },
  };
}

test("releaseLeaseAsync devolve worktree limpa e publicada sem bloquear (ops assíncronas)", async () => {
  const { releaseLeaseAsync } = await import("../src/shared/worktrees.ts");
  const { ops, returned } = asyncOps("");
  const note = await releaseLeaseAsync(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, true);
  assert.deepEqual(returned, ["/home/u/.treehouse/al-0802e3/1/al"]);
});

test("releaseLeaseAsync guarda árvore suja em stash e devolve", async () => {
  const { releaseLeaseAsync } = await import("../src/shared/worktrees.ts");
  const stashed: string[][] = [];
  const returned: string[] = [];
  const ops = {
    status: () => Promise.resolve(STATUS),
    git: (_p: string, args: string[]) => {
      if (args[0] === "stash") stashed.push(args);
      if (args[0] === "status") return Promise.resolve(" M a.ts");
      return Promise.resolve(args[1] === "-r" ? "  origin/master" : args[0] === "rev-parse" ? "abc1234" : "");
    },
    returnTree: (p: string) => Promise.resolve(void returned.push(p)),
  };
  const note = await releaseLeaseAsync(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, true);
  assert.deepEqual(stashed[0], ["stash", "push", "-u", "-m", "orch-wip t-e19b2fae"]);
  assert.deepEqual(returned, ["/home/u/.treehouse/al-0802e3/1/al"]);
});

test("listLeases lê os arrendamentos de forma assíncrona", async () => {
  const { listLeases } = await import("../src/shared/worktrees.ts");
  const leases = await listLeases({ status: () => Promise.resolve(STATUS) }, "/repo", "/home/u");
  assert.deepEqual(
    leases.map((l) => l.holder),
    ["t-e19b2fae", "implement-x"],
  );
});

test("treehouseOps silencia stdio para não vazar saída do treehouse na TUI", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/shared/worktrees.ts", import.meta.url)), "utf8");
  const syncCalls = src.match(/execFileSync\([^)]*\)/g) ?? [];
  assert.ok(syncCalls.length >= 4);
  for (const call of syncCalls) {
    assert.match(call, /stdio:\s*(QUIET_STDIO|\["ignore",\s*"pipe",\s*"pipe"\])/);
  }
});

test("releaseLease e releaseLeaseAsync limpam só .pi/typed-memory.json isolado e preservam qualquer outro arquivo", async () => {
  const { releaseLeaseAsync } = await import("../src/shared/worktrees.ts");
  const root = mkdtempSync(join(tmpdir(), "wt-ephemeral-"));
  try {
    const wt = join(root, "al", "1", "repo");
    mkdirSync(join(wt, ".pi"), { recursive: true });
    writeFileSync(join(wt, ".pi", "typed-memory.json"), "{}");
    const statusLine = `1     leased       ${wt}  (held by t-e19b2fae)\n`;

    const returnedSync: string[] = [];
    const syncRes = releaseLease(
      {
        status: () => statusLine,
        git: (_p, args) => (args[0] === "status" ? "?? .pi/typed-memory.json\n" : "  origin/master\n"),
        returnTree: (p) => void returnedSync.push(p),
      },
      root,
      "t-e19b2fae",
    );
    assert.equal(syncRes.released, true);
    assert.deepEqual(returnedSync, [wt]);
    assert.equal(existsSync(join(wt, ".pi", "typed-memory.json")), false);
    assert.equal(existsSync(join(wt, ".pi")), false);

    mkdirSync(join(wt, ".pi"), { recursive: true });
    writeFileSync(join(wt, ".pi", "typed-memory.json"), "{}");
    writeFileSync(join(wt, "draft.ts"), "export const x = 1;\n");
    const returnedAsync: string[] = [];
    const gitCalls: string[][] = [];
    const asyncRes = await releaseLeaseAsync(
      {
        status: () => Promise.resolve(statusLine),
        git: (_p, args) => {
          gitCalls.push(args);
          return Promise.resolve(
            args[0] === "status" ? "?? .pi/typed-memory.json\n?? draft.ts\n" : "  origin/master\n",
          );
        },
        returnTree: (p) => Promise.resolve(void returnedAsync.push(p)),
      },
      root,
      "t-e19b2fae",
    );
    // keep: alteração de rascunho vai para stash (não é apagada) antes de devolver a árvore.
    assert.equal(asyncRes.released, true);
    assert.deepEqual(
      gitCalls.find((c) => c[0] === "stash"),
      ["stash", "push", "-u", "-m", "orch-wip t-e19b2fae"],
    );
    assert.deepEqual(returnedAsync, [wt]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("commit sem push reutiliza a branch wip/ quando ela já aponta para o mesmo HEAD", () => {
  const ops = fakeOps({ remoteContains: "", branches: { "wip/t-e19b2fae-abc1234": "abc1234def" } });
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, true);
  assert.match(note.message, /wip\/t-e19b2fae-abc1234(?!-)/);
  assert.deepEqual(ops.returned, ["/home/u/.treehouse/al-0802e3/1/al"]);
});

test("commit sem push usa sufixo quando a branch wip/ já aponta para outro commit", () => {
  const ops = fakeOps({ remoteContains: "", branches: { "wip/t-e19b2fae-abc1234": "ffff0000" } });
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, true);
  assert.equal(ops.branches["wip/t-e19b2fae-abc1234-2"], "abc1234def");
  assert.match(note.message, /wip\/t-e19b2fae-abc1234-2/);
  assert.equal(ops.branches["wip/t-e19b2fae-abc1234"], "ffff0000", "a branch alheia não é sobrescrita");
});
