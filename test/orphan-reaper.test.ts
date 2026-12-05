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
    leases: () => Promise.resolve(leases),
    release: (holder) => {
      if (!keep.includes(holder)) leases = leases.filter((l) => l.holder !== holder);
      return Promise.resolve();
    },
    note: () => "tem alterações não commitadas",
    announce: (n) => notices.push(n),
  });
  return { reaper, notices, leases: () => leases };
}

test("devolve a worktree de tarefa terminal em silêncio", async () => {
  const { reaper, notices, leases } = setup([A]);
  await reaper.run();
  await reaper.run();
  assert.equal(notices.length, 0);
  assert.deepEqual(leases(), []);
});

test("worktree suja fica, com motivo, e não repete o aviso a cada ciclo", async () => {
  const { reaper, notices } = setup([A, B], ["t-b"]);
  await reaper.run();
  await reaper.run();
  await reaper.run();
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].released, []);
  assert.equal(notices[0].kept[0].holder, "t-b");
});

test("sem órfãs, não avisa", async () => {
  const { reaper, notices } = setup([]);
  await reaper.run();
  assert.equal(notices.length, 0);
});

test("erro ao devolver uma não impede as outras", async () => {
  let leases = [A, B];
  await new OrphanReaper({
    leases: () => Promise.resolve(leases),
    release: (h) => {
      if (h === "t-a") return Promise.reject(new Error("boom"));
      leases = leases.filter((l) => l.holder !== h);
      return Promise.resolve();
    },
    note: () => "x",
    announce: () => undefined,
  }).run();
  assert.deepEqual(leases, [A]);
});

test("avisa de novo se a mesma worktree some e volta suja", async () => {
  let leases = [B];
  const notices: unknown[] = [];
  const reaper = new OrphanReaper({
    leases: () => Promise.resolve(leases),
    release: () => Promise.resolve(),
    note: () => "suja",
    announce: (n) => notices.push(n),
  });
  await reaper.run();
  leases = [];
  await reaper.run();
  leases = [B];
  await reaper.run();
  assert.equal(notices.length, 2);
});

test("ciclo que ainda está rodando não é reentrado", async () => {
  let calls = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const reaper = new OrphanReaper({
    leases: async () => {
      calls++;
      await gate;
      return [];
    },
    release: () => Promise.resolve(),
    note: () => "",
    announce: () => undefined,
  });
  const first = reaper.run();
  await reaper.run();
  open();
  await first;
  assert.equal(calls, 1);
});
