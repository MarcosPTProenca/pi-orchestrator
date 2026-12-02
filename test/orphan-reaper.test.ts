import { test } from "node:test";
import assert from "node:assert/strict";
import { OrphanReaper } from "../src/orchestrator/orphan-reaper.ts";

type L = { path: string; holder: string; project: string };
const A: L = { path: "/wt/1", holder: "t-a", project: "p" };
const B: L = { path: "/wt/2", holder: "t-b", project: "p" };

function setup(initial: L[], keep: string[] = []) {
  let leases = [...initial];
  const notices: { released: L[]; kept: (L & { note: string })[] }[] = [];
  const reaper = new OrphanReaper({
    leases: () => leases,
    release: (holder) => {
      if (!keep.includes(holder)) leases = leases.filter((l) => l.holder !== holder);
    },
    note: () => "tem alterações não commitadas",
    announce: (n) => notices.push(n),
  });
  return { reaper, notices, leases: () => leases };
}

test("devolve a worktree de tarefa terminal em silêncio", () => {
  const { reaper, notices, leases } = setup([A]);
  reaper.run();
  reaper.run();
  assert.equal(notices.length, 0);
  assert.deepEqual(leases(), []);
});

test("worktree suja fica, com motivo, e não repete o aviso a cada ciclo", () => {
  const { reaper, notices } = setup([A, B], ["t-b"]);
  reaper.run();
  reaper.run();
  reaper.run();
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].released, []);
  assert.equal(notices[0].kept[0].holder, "t-b");
});

test("sem órfãs, não avisa", () => {
  const { reaper, notices } = setup([]);
  reaper.run();
  assert.equal(notices.length, 0);
});

test("erro ao devolver uma não impede as outras", () => {
  let leases = [A, B];
  const notices: unknown[] = [];
  new OrphanReaper({
    leases: () => leases,
    release: (h) => {
      if (h === "t-a") throw new Error("boom");
      leases = leases.filter((l) => l.holder !== h);
    },
    note: () => "x",
    announce: (n) => notices.push(n),
  }).run();
  assert.deepEqual(leases, [A]);
});

test("avisa de novo se a mesma worktree some e volta suja", () => {
  let leases = [B];
  const notices: unknown[] = [];
  const reaper = new OrphanReaper({
    leases: () => leases,
    release: () => undefined,
    note: () => "suja",
    announce: (n) => notices.push(n),
  });
  reaper.run();
  leases = [];
  reaper.run();
  leases = [B];
  reaper.run();
  assert.equal(notices.length, 2);
});
