import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ticketFacts } from "../src/orchestrator/delivery.ts";
import { makeHarness } from "./fakes.ts";
import { PlanStore } from "../src/orchestrator/plans.ts";
import { repoPolicyFor } from "../src/orchestrator/delivery.ts";
import type { TaskRecord } from "../src/shared/contract.ts";

// keep: fixture mínimo da tarefa gravada pelo orquestrador; só os campos que ticketFacts lê.
function taskWith(taskDir: string, autoMerge: boolean | undefined): TaskRecord {
  return {
    task_id: "t-adulterada",
    project_id: "project",
    project_path: "/project",
    status: "done",
    task_dir: taskDir,
    branch: null,
    ...(autoMerge === undefined ? {} : { auto_merge: autoMerge }),
  } as unknown as TaskRecord;
}

test("worker que adultera ticket.json não ganha integração automática (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-tamper-"));
  try {
    // keep: o worker escreve auto_merge: true no ticket; o orquestrador gravou false na tarefa.
    writeFileSync(join(dir, "ticket.json"), JSON.stringify({ task_id: "t-adulterada", auto_merge: true }));
    const facts = ticketFacts(taskWith(dir, false));
    assert.notEqual(facts.auto_merge, true, "ticket.json adulterado não pode conceder auto_merge");
    assert.equal(facts.auto_merge, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sem autorização gravada pelo orquestrador, ticket.json não concede nada (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-tamper-"));
  try {
    writeFileSync(join(dir, "ticket.json"), JSON.stringify({ task_id: "t-adulterada", auto_merge: true }));
    assert.notEqual(ticketFacts(taskWith(dir, undefined)).auto_merge, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delegate grava auto_merge na tarefa do orquestrador, a fonte que o gate lê (issue #308)", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "a",
    request: "x",
    objective: "y",
    mode: "report",
    auto_merge: true,
  });
  assert.equal(h.orch.get(t.task_id).auto_merge, true);
});

test("approve com max_risk grava o teto no plano; valor inválido é recusado (issue #308)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auth-plan-"));
  try {
    const store = new PlanStore(dir, () => "2026-11-29T00:00:00.000Z");
    store.create("p1", "Plano", ["item A"], false);
    const approved = store.act("p1", "approve", true, "L1");
    assert.equal(approved.max_risk, "L1");
    store.create("p2", "Plano 2", ["item B"], false);
    assert.throws(() => store.act("p2", "approve", true, "L9"), /max_risk/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repoPolicyFor leva o teto max_risk da tarefa para a autorização do gate (issue #308)", () => {
  const store = {
    load: () => null,
    save: (p: unknown) => p,
  } as unknown as Parameters<typeof repoPolicyFor>[0];
  const policy = repoPolicyFor(store, "o/r", "t-1", true, "L1");
  assert.equal(policy?.authorization.max_risk, "L1");
  const none = repoPolicyFor(store, "o/r", "t-1", true);
  assert.equal(none?.authorization.max_risk, undefined);
});
