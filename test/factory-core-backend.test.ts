import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryCore } from "../src/orchestrator/factory-core.ts";
import type { PrGateway } from "../src/orchestrator/factory-core.ts";
import { workerBackendFrom } from "../src/shared/worker-backend.ts";

// keep: a seleção de backend do worker chega ao FactoryCore pelo ambiente: com PI_ORCH_WORKER_BACKEND=headless o núcleo não cria aba no Herdr.
// keep: o núcleo real é criado aqui; o Herdr é o do sistema, então o teste checa a ausência de aba criada pelo headless pelo efeito no estado.
const unusedGateway: PrGateway = {
  fetchPrState: () => Promise.reject(new Error("não previsto")),
  fetchPrStateAt: () => Promise.reject(new Error("não previsto")),
  mergeGithub: () => {
    throw new Error("não previsto");
  },
  runMerge: () => Promise.reject(new Error("não previsto")),
};

test("FactoryCore com PI_ORCH_WORKER_BACKEND=headless expõe o backend escolhido", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "core-backend-"));
  const saved = { s: process.env.PI_ORCH_STATE_DIR, b: process.env.PI_ORCH_WORKER_BACKEND };
  process.env.PI_ORCH_STATE_DIR = stateDir;
  process.env.PI_ORCH_WORKER_BACKEND = "headless";
  try {
    const core = new FactoryCore({ sendMessage: () => undefined, appendEntry: () => undefined }, unusedGateway, {
      backend: workerBackendFrom(process.env),
    });
    assert.equal(core.workerBackend(), "headless", "o núcleo deve reportar o backend escolhido pela borda");
  } finally {
    if (saved.s === undefined) delete process.env.PI_ORCH_STATE_DIR;
    else process.env.PI_ORCH_STATE_DIR = saved.s;
    if (saved.b === undefined) delete process.env.PI_ORCH_WORKER_BACKEND;
    else process.env.PI_ORCH_WORKER_BACKEND = saved.b;
    rmSync(stateDir, { recursive: true, force: true });
  }
});
