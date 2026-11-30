import { test } from "node:test";
import assert from "node:assert/strict";
import { approvedItems } from "../evals/scenarios.ts";
import { run } from "./eval-run-fixture.ts";
const create = (id: string, items: unknown[]) => ({ name: "orch_plan", args: { action: "create", id, items } });
const approve = (id: string) => ({ name: "orch_plan", args: { action: "approve", id } });

test("approvedItems devolve os itens do último rascunho com o id aprovado", () => {
  const r = run([create("a", [{ n: 1 }]), create("b", [{ n: 2 }]), create("b", [{ n: 3 }]), approve("b")]);
  assert.deepEqual(approvedItems(r), [{ n: 3 }]);
});

test("approvedItems sem aprovação ou sem rascunho do id aprovado devolve lista vazia", () => {
  assert.deepEqual(approvedItems(run([create("a", [{ n: 1 }])])), []);
  assert.deepEqual(approvedItems(run([create("a", [{ n: 1 }]), approve("zz")])), []);
});
