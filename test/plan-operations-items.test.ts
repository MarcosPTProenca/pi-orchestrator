import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanStore, delegateAuthority, type PlanAuthorizationGrant } from "../src/orchestrator/plans.ts";

// keep: #375, aprovação com operations.items vazio gravava autorização que delegateAuthority zerava; a aprovação precisa falhar alto.
function withStore(fn: (store: PlanStore) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "plan-ops-items-"));
  try {
    fn(new PlanStore(dir, () => "2026-12-08T14:00:00.000Z"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const grant: PlanAuthorizationGrant = {
  policy_version: 1,
  approved_by: "operador",
  approved_at: "2026-12-08T14:00:00.000Z",
  item_ids: ["1", "2"],
  close_ticket_on_verified_delivery: false,
  cleanup_workers: true,
  recovery_budget: 1,
  integration_platforms: ["github_pr" as const],
};

test("#375: aprovação com operations.items vazio é recusada em vez de zerar a autorização", () => {
  withStore((store) => {
    store.create("p-vazio", "Plano", ["item A", "item B"], true);
    assert.throws(
      () => store.act("p-vazio", "approve", true, "L1", { publish: true, integrate: true, items: [] }, grant),
      /operations\.items vazio/,
    );
    assert.equal(store.show("p-vazio").state, "draft", "plano segue sem aprovação");
  });
});

test("#375: aprovação sem operations.items cobre os itens aprovados (delegateAuthority não zera)", () => {
  withStore((store) => {
    store.create("p-ok", "Plano", ["item A", "item B"], true);
    const plan = store.act("p-ok", "approve", true, "L1", { publish: true, integrate: true }, grant);
    assert.deepEqual(delegateAuthority(plan, "1"), { auto_merge: true, publish: true, integrate: true });
  });
});
