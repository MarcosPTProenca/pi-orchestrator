import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixLoopStore } from "../src/orchestrator/fix-loop.ts";
import { PlanStore } from "../src/orchestrator/plans.ts";

// keep: dois processos gravam em paralelo no mesmo arquivo; sem lock uma escrita sobrescreve a outra.
const WRITERS = 6;
const PER_WRITER = 40;

// keep: processos filhos gravam o próprio lote ao mesmo tempo, sincronizados por barreira de arquivo.
function runParallel(script: string, args: string[][], mod: string): Promise<void> {
  const go = join(mkdtempSync(join(tmpdir(), "go-")), "go");
  const runs = args.map(
    (a) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "-e", script, ...a], {
          env: { ...process.env, MOD: mod, GO: go },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err || `exit ${code}`))));
      }),
  );
  /* keep: tsx demora a subir; a liberação fixa de 4 s sincroniza as escritas. */
  setTimeout(() => writeFileSync(go, ""), 4000);
  return Promise.all(runs).then(() => undefined);
}

const fixScript = `
  const { FixLoopStore } = await import(process.env.MOD);
  const { existsSync } = await import("node:fs");
  const [file, prefix] = process.argv.slice(1);
  const store = new FixLoopStore(file, { maxAttempts: 2 });
  while (!existsSync(process.env.GO)) await new Promise((r) => setTimeout(r, 1));
  for (let i = 0; i < ${PER_WRITER}; i++) {
    store.apply(prefix + "-" + i, { type: "head", head_sha: "a".repeat(40) });
  }
`;

test("FixLoopStore: escritas concorrentes preservam todos os registros", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fixloop-conc-"));
  const file = join(dir, "fix-loop.json");
  const mod = new URL("../src/orchestrator/fix-loop.ts", import.meta.url).href;
  const jobs = Array.from({ length: WRITERS }, (_, w) => [file, `w${w}`]);
  await runParallel(fixScript, jobs, mod);
  const store = new FixLoopStore(file, { maxAttempts: 2 });
  for (let w = 0; w < WRITERS; w++) {
    for (let i = 0; i < PER_WRITER; i++) {
      assert.ok(store.get(`w${w}-${i}`), `registro w${w}-${i} perdido`);
    }
  }
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.endsWith(".tmp")),
    [],
    "nenhum .tmp sobra após as escritas",
  );
});

const planScript = `
  const { PlanStore } = await import(process.env.MOD);
  const { existsSync } = await import("node:fs");
  const [dir, prefix] = process.argv.slice(1);
  const store = new PlanStore(dir);
  while (!existsSync(process.env.GO)) await new Promise((r) => setTimeout(r, 1));
  for (let i = 0; i < ${PER_WRITER}; i++) {
    store.create(prefix + "-" + i, "t", ["item"]);
  }
`;

test("PlanStore: criações concorrentes preservam todos os planos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plans-conc-"));
  const mod = new URL("../src/orchestrator/plans.ts", import.meta.url).href;
  await runParallel(
    planScript,
    Array.from({ length: WRITERS }, (_, w) => [dir, `p${w}`]),
    mod,
  );
  const store = new PlanStore(dir);
  for (let w = 0; w < WRITERS; w++) {
    for (let i = 0; i < PER_WRITER; i++) {
      assert.ok(store.show(`p${w}-${i}`), `plano p${w}-${i} perdido`);
    }
  }
});

// keep: RED antes do lock: dois processos marcam itens diferentes do mesmo plano; sem lock uma escrita se perde.
const updateScript = `
  const { PlanStore } = await import(process.env.MOD);
  const { existsSync } = await import("node:fs");
  const [dir, planId, itemId] = process.argv.slice(1);
  const store = new PlanStore(dir);
  while (!existsSync(process.env.GO)) await new Promise((r) => setTimeout(r, 1));
  for (let i = 0; i < ${PER_WRITER}; i++) {
    store.update(planId, itemId, { pr: "https://github.com/o/r/pull/" + i });
  }
`;

test("PlanStore: updates concorrentes em itens diferentes do mesmo plano não se perdem", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-update-"));
  const mod = new URL("../src/orchestrator/plans.ts", import.meta.url).href;
  const setup = new PlanStore(dir);
  setup.create("p-shared", "t", ["a", "b", "c", "d"]);
  await runParallel(
    updateScript,
    [
      [dir, "p-shared", "1"],
      [dir, "p-shared", "2"],
      [dir, "p-shared", "3"],
      [dir, "p-shared", "4"],
    ],
    mod,
  );
  const plan = new PlanStore(dir).show("p-shared");
  for (const id of ["1", "2", "3", "4"]) {
    assert.ok(plan.items.find((i) => i.id === id)?.pr, `item ${id} perdeu a última escrita`);
  }
});

// keep: recordDelivery e update gravam o mesmo plano em paralelo; sem lock em recordDelivery a última escrita de um dos dois se perde.
const deliveryScript = `
  const { PlanStore } = await import(process.env.MOD);
  const { existsSync } = await import("node:fs");
  const [dir] = process.argv.slice(1);
  const store = new PlanStore(dir);
  while (!existsSync(process.env.GO)) await new Promise((r) => setTimeout(r, 1));
  for (let i = 0; i < ${PER_WRITER}; i++) {
    store.recordDelivery({ name: "review_pending", task_id: "t-abcd1234", head_sha: String(i).padStart(40, "0") });
  }
`;

test("PlanStore: recordDelivery concorrente com update não perde escritas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-delivery-"));
  const mod = new URL("../src/orchestrator/plans.ts", import.meta.url).href;
  const setup = new PlanStore(dir);
  setup.create("p-mix", "t", ["a", "b"]);
  setup.update("p-mix", "2", { task_id: "t-abcd1234" });
  await Promise.all([runParallel(deliveryScript, [[dir]], mod), runParallel(updateScript, [[dir, "p-mix", "1"]], mod)]);
  const plan = new PlanStore(dir).show("p-mix");
  assert.equal(plan.items[0].pr, `https://github.com/o/r/pull/${PER_WRITER - 1}`, "update perdido");
  assert.equal(plan.items[1].delivery?.head_sha, String(PER_WRITER - 1).padStart(40, "0"), "recordDelivery perdido");
});
