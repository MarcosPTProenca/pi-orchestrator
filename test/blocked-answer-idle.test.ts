import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, writeReport } from "./fakes.ts";

const MIN = 60_000;

// keep: #381, mesmo passo do sweep: pane ocioso por 11 min sem relatório novo.
async function idleFor11Min(h: ReturnType<typeof makeHarness>, taskId: string, paneId: string) {
  h.herdr.panesList = h.herdr.panesList.map((p) =>
    p.pane_id === paneId ? { ...p, agent: "pi", agent_status: "idle" } : p,
  );
  for (const m of [0, 11]) {
    h.clock.ms += m * MIN;
    await h.orch.refresh(taskId);
  }
}

// keep: #381, depois que o operador responde a um bloqueio, a falha por ociosidade não pode dizer que o worker nunca reportou.
test("#381: worker ocioso depois de resposta a blocked não diz 'sem chamar orch_report'", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({ project_path: h.project, role: "a", request: "x", objective: "y", mode: "report" });
  writeReport(t.task_dir, t.task_id, { status: "blocked", question: "decisão?", result: "bloqueado" });
  await h.orch.refresh(t.task_id);
  await h.orch.send(t.task_id, "sim, pode seguir");
  await idleFor11Min(h, t.task_id, t.pane_id);
  const fin = h.orch.get(t.task_id);
  assert.equal(fin.status, "failed");
  assert.doesNotMatch(fin.error ?? "", /sem chamar orch_report/);
  assert.match(fin.error ?? "", /resposta enviada.*aguardando novo relatório/);
});

test("#381: ociosidade sem resposta prévia mantém a mensagem de relatório ausente", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({ project_path: h.project, role: "a", request: "x", objective: "y", mode: "report" });
  await idleFor11Min(h, t.task_id, t.pane_id);
  assert.match(h.orch.get(t.task_id).error ?? "", /sem chamar orch_report/);
});
