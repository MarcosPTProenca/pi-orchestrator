import { test } from "node:test";
import assert from "node:assert/strict";
import { isCard } from "../src/shared/always-on-contracts.ts";

const base = { lifecycle_id: "lc-1", offer_id: "of-1", project_id: "p", title: "t" };

test("isCard aceita tipos canônicos com lifecycle_id e offer_id", () => {
  for (const type of ["Decision", "Merge", "Note", "Attention"]) {
    assert.equal(isCard({ ...base, type }), true, type);
  }
});

test("isCard recusa tipo desconhecido e ids vazios (replay precisa de chave estável)", () => {
  assert.equal(isCard({ ...base, type: "Alert" }), false);
  assert.equal(isCard({ ...base, type: "Note", lifecycle_id: "" }), false);
  assert.equal(isCard({ ...base, type: "Note", offer_id: undefined }), false);
  assert.equal(isCard(null), false);
});
