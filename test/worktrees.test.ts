import { test } from "node:test";
import assert from "node:assert/strict";
import { leaseTreehouse, parseLeases, releaseLease, type WorktreeOps } from "../src/shared/worktrees.ts";

const STATUS = `A new version of treehouse is available
1     leased       ~/.treehouse/al-0802e3/1/al  (held by t-e19b2fae)
2     available    ~/.treehouse/al-0802e3/2/al
3     leased       ~/.treehouse/al-0802e3/3/al  (held by implement-x)
`;

function fakeOps(
  over: Partial<{ dirty: string; remoteContains: string; returned: string[] }> = {},
): WorktreeOps & { returned: string[] } {
  const returned: string[] = [];
  return {
    returned,
    status: () => STATUS,
    git: (_path, args) => {
      if (args[0] === "status") return over.dirty ?? "";
      if (args[0] === "branch") return over.remoteContains ?? "  origin/master";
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

test("não devolve com alterações não commitadas e diz o caminho", () => {
  const ops = fakeOps({ dirty: " M src/x.ts" });
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, false);
  assert.match(note.message, /alterações não commitadas/);
  assert.match(note.message, /\.treehouse\/al-0802e3\/1\/al/);
  assert.deepEqual(ops.returned, []);
});

test("não devolve commit que não existe em nenhum remoto", () => {
  const ops = fakeOps({ remoteContains: "" });
  const note = releaseLease(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, false);
  assert.match(note.message, /commit sem push/);
  assert.deepEqual(ops.returned, []);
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

test("releaseLeaseAsync mantém worktree suja e diz o caminho", async () => {
  const { releaseLeaseAsync } = await import("../src/shared/worktrees.ts");
  const { ops, returned } = asyncOps(" M a.ts");
  const note = await releaseLeaseAsync(ops, "/repo", "t-e19b2fae", "/home/u");
  assert.equal(note.released, false);
  assert.match(note.message, /alterações não commitadas/);
  assert.deepEqual(returned, []);
});

test("listLeases lê os arrendamentos de forma assíncrona", async () => {
  const { listLeases } = await import("../src/shared/worktrees.ts");
  const leases = await listLeases({ status: () => Promise.resolve(STATUS) }, "/repo", "/home/u");
  assert.deepEqual(
    leases.map((l) => l.holder),
    ["t-e19b2fae", "implement-x"],
  );
});
