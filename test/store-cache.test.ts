import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/shared/store.ts";

function seed(file: string, ids: string[]): void {
  const tasks = Object.fromEntries(ids.map((id) => [id, { task_id: id, status: "done" }]));
  writeFileSync(file, JSON.stringify({ version: 1, tasks, workspaces: {} }));
}

test("loadAll reaproveita o estado enquanto o arquivo não muda (issue #303)", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-cache-"));
  try {
    const file = join(dir, "state.json");
    seed(file, ["t-1"]);
    const store = new Store(file);
    assert.equal(store.loadAll(), store.loadAll(), "leituras repetidas sem mudança devem reusar o estado");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadAll enxerga escrita feita por outro processo", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-cache-"));
  try {
    const file = join(dir, "state.json");
    seed(file, ["t-1"]);
    const store = new Store(file);
    assert.deepEqual(Object.keys(store.loadAll().tasks), ["t-1"]);
    seed(file, ["t-1", "t-2"]);
    assert.deepEqual(Object.keys(store.loadAll().tasks), ["t-1", "t-2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadAll enxerga escrita feita pela própria instância (save)", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-cache-"));
  try {
    const file = join(dir, "state.json");
    seed(file, ["t-1"]);
    const store = new Store(file);
    store.loadAll();
    store.mutate((state) => {
      state.tasks["t-3"] = { task_id: "t-3", status: "running" } as never;
    });
    assert.deepEqual(Object.keys(store.loadAll().tasks), ["t-1", "t-3"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
