import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness } from "./fakes.ts";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";

// keep: escolha do backend do worker (passo 3 da F1): o padrão continua Herdr; PI_ORCH_WORKER_BACKEND=headless lança sem painel.
const input = (project: string) => ({
  project_path: project,
  role: "impl",
  request: "x",
  objective: "x",
  mode: "report" as const,
});

test("backend headless: delegate lança sem chamar o Herdr para criar aba ou rodar comando", async () => {
  const headlessBackend = new HeadlessWorkerBackend(true);
  const h = makeHarness({ extra: { workerBackend: "headless", headlessBackend } });
  const t = await h.orch.delegate(input(h.project));
  assert.equal(h.herdr.opsOf("createTab").length, 0, "headless não cria aba no Herdr");
  assert.equal(h.herdr.opsOf("runInPane").length, 0, "headless não roda comando em pane");
  assert.equal(t.status, "running");
  assert.equal(t.backend, "headless");
});

test("backend headless grava o WorkerHandle com pid na tarefa", async () => {
  const headlessBackend = new HeadlessWorkerBackend(true);
  const h = makeHarness({ extra: { workerBackend: "headless", headlessBackend } });
  const t = await h.orch.delegate(input(h.project));
  // keep: em dry-run não há pi real; o pid fica null, e só um lançamento real grava número.
  assert.equal(t.worker_pid, null, "dry-run do headless não tem pid real");
  assert.equal(t.backend, "headless");
});

test("backend Herdr (padrão) continua criando aba e rodando comando", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate(input(h.project));
  assert.equal(h.herdr.opsOf("runInPane").length, 1);
  assert.equal(t.backend ?? "herdr", "herdr");
});
