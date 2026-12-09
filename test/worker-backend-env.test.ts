import { test } from "node:test";
import assert from "node:assert/strict";
import { workerBackendFrom } from "../src/worker/headless-backend.ts";

// keep: seleção do backend por PI_ORCH_WORKER_BACKEND: padrão herdr; headless explícito; valor inválido falha alto.
test("sem variável o backend é herdr (padrão da F1)", () => {
  assert.equal(workerBackendFrom({}), "herdr");
  assert.equal(workerBackendFrom({ PI_ORCH_WORKER_BACKEND: "" }), "herdr");
});

test("PI_ORCH_WORKER_BACKEND=headless escolhe o backend headless", () => {
  assert.equal(workerBackendFrom({ PI_ORCH_WORKER_BACKEND: "headless" }), "headless");
});

test("valor desconhecido falha com a lista válida (não cai em silêncio para herdr)", () => {
  assert.throws(() => workerBackendFrom({ PI_ORCH_WORKER_BACKEND: "socket" }), /herdr ou headless/);
});
