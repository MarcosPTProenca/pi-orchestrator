import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness } from "./fakes.ts";

// keep: caracterização do lançamento Herdr (passo 3 da F1): o comando que o worker roda hoje é a forma que o backend Herdr precisa preservar.
// keep: testa pelo caminho público (delegate) e lê o runInPane do fake; launchCommand não é exportado.
test("CARACTERIZAÇÃO: lançamento Herdr roda o pi dentro do bwrap, com ambiente do worker e brief como argumento", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "Corrigir o bug X",
    objective: "Bug X corrigido",
    mode: "report",
  });
  const run = h.herdr.opsOf("runInPane")[0].args as { paneId: string; command: string };
  assert.equal(run.paneId, t.pane_id, "o comando roda na pane da tarefa");
  // keep: o isolamento do worker é o bwrap com bind do host; sem ele o worker não nasce.
  assert.match(run.command, /^bwrap --bind \/ \/ /, "o worker nasce dentro do bwrap");
  assert.match(run.command, / -- pi -e \S+ /, "o pi é o processo protegido");
  assert.match(run.command, /chame orch_report\.'?$/, "o brief entra como argumento inicial");
  assert.equal(h.herdr.opsOf("prompt").length, 0, "o brief não vai como prompt separado");
});

test("CARACTERIZAÇÃO: o worker Herdr recebe o ambiente de identidade (ROLE, TASK_ID, TASK_DIR)", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "x",
    objective: "x",
    mode: "report",
  });
  const tab = h.herdr.opsOf("createTab")[0].args as { env: Record<string, string> };
  assert.equal(tab.env.PI_ORCH_ROLE, "worker");
  assert.equal(tab.env.PI_ORCH_TASK_ID, t.task_id);
  assert.ok(tab.env.PI_ORCH_TASK_DIR?.endsWith(t.task_id), "o diretório da tarefa identifica o worker");
});
