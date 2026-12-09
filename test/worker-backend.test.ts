import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, writeReport } from "./fakes.ts";
import { HerdrWorkerBackend, type WorkerHandle } from "../src/orchestrator/worker-backend.ts";
import { FakeHerdr } from "./fakes.ts";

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
