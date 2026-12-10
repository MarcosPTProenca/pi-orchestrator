import { test } from "node:test";
import assert from "node:assert/strict";
import { deliveryModeFor } from "../src/policy/event-policy.ts";

// keep: #384, bloqueio de worker é decisão urgente: entra com steer (como o pi entrega mensagens durante um turno), não espera o turno acabar.
test("#384: batch com worker blocked entra com steer", () => {
  assert.equal(deliveryModeFor([{ status: "blocked" }]), "steer");
  assert.equal(deliveryModeFor([{ status: "done" }, { status: "blocked" }]), "steer");
});

test("#384: batch sem blocked mantém followUp", () => {
  assert.equal(deliveryModeFor([{ status: "done" }]), "followUp");
  assert.equal(deliveryModeFor([{ status: "failed" }]), "followUp");
});
