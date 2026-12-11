import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, writeReport, FakeHerdr } from "./fakes.ts";
import { launcherFor } from "./fixtures/headless-worker.ts";
import { HerdrWorkerBackend, type WorkerHandle } from "../src/orchestrator/worker-backend.ts";

test("HerdrWorkerBackend abre a superfície do worker e devolve o handle com pane e tab", async () => {
  const herdr = new FakeHerdr();
  const backend = new HerdrWorkerBackend(herdr);
  const handle = await backend.open({ cwd: "/tmp/wt", label: "worker-1", projected: false, workspaceId: "w1" });
  assert.equal(handle.backend, "herdr");
  assert.ok(handle.pane_id);
  assert.ok(handle.tab_id);
  assert.equal(herdr.opsOf("createTab").length, 1);
});

test("HerdrWorkerBackend envia mensagem ao pane do handle", async () => {
  const herdr = new FakeHerdr();
  const backend = new HerdrWorkerBackend(herdr);
  const handle = await backend.open({ cwd: "/tmp/wt", label: "worker-1", projected: false, workspaceId: "w1" });
  await backend.send(handle, "olá");
  assert.deepEqual(herdr.opsOf("prompt").at(-1)?.args, { target: handle.pane_id, text: "olá" });
});

test("resposta a uma tarefa bloqueada passa pelo WorkerBackend injetado", async () => {
  const sent: { handle: WorkerHandle; text: string }[] = [];
  const backend = {
    open: () => Promise.reject(new Error("não usado nesta rota")),
    send: (handle: WorkerHandle, text: string) => {
      sent.push({ handle, text });
      return Promise.resolve();
    },
  };
  const h = makeHarness({ extra: { workerBackend: backend } });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "a",
    request: "x",
    objective: "y",
    mode: "direct-pr",
  });
  writeReport(t.task_dir, t.task_id, { status: "blocked", question: "Reutilizar qual contrato?" }, "1");
  await h.orch.refresh(t.task_id);
  await h.orch.answer(t.task_id, "use o contrato v2");
  assert.equal(sent.length, 1, "a resposta passa pelo backend injetado");
  assert.equal(sent[0].text, "use o contrato v2");
  assert.equal(sent[0].handle.pane_id, t.pane_id);
});

// keep: escolha do backend do worker (passo 3 da F1): o padrão continua Herdr; PI_ORCH_WORKER_BACKEND=headless lança sem painel.
const input = (project: string) => ({
  project_path: project,
  role: "impl",
  request: "x",
  objective: "x",
  mode: "report" as const,
});

// keep: o lançamento headless envia o brief pelo socket; o fixture sobe esse socket sem subir um pi real.
async function delegateOnFixture() {
  const fixture = launcherFor(null);
  const h = makeHarness({ extra: { launcher: fixture } });
  const t = await h.orch.delegate(input(h.project));
  await fixture.stop(t.task_id);
  return { h, t };
}

test("backend headless: delegate lança sem chamar o Herdr para criar aba ou rodar comando", async () => {
  const { h, t } = await delegateOnFixture();
  assert.equal(h.herdr.opsOf("createTab").length, 0, "headless não cria aba no Herdr");
  assert.equal(h.herdr.opsOf("runInPane").length, 0, "headless não roda comando em pane");
  assert.equal(t.status, "running");
  assert.equal(t.backend, "headless");
});

test("backend headless grava o WorkerHandle com pid na tarefa", async () => {
  const { t } = await delegateOnFixture();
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
