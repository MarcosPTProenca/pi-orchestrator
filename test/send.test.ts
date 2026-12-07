import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHarness, writeReport } from "./fakes.ts";

type Harness = ReturnType<typeof makeHarness>;
type Running = { task_id: string; task_dir: string; pane_id: string };

async function running(h: Harness): Promise<Running> {
  return h.orch.delegate({ project_path: h.project, role: "a", request: "x", objective: "y", mode: "report" });
}

function setPane(h: Harness, paneId: string, patch: Record<string, unknown>): void {
  h.herdr.panesList = h.herdr.panesList.map((p) => (p.pane_id === paneId ? { ...p, ...patch } : p));
}

function writePrOpen(t: Running): void {
  writeFileSync(
    join(t.task_dir, "publish-state.json"),
    JSON.stringify({
      task_id: t.task_id,
      attempt_id: "a-1",
      branch: "fix/x",
      base_sha: "b0",
      head_sha: "h1",
      pushed_sha: "h1",
      pr_url: "https://github.com/o/r/pull/9",
    }),
  );
}

async function reportAndRefresh(h: Harness, t: Running, body: Record<string, unknown>, stamp?: string): Promise<void> {
  writeReport(t.task_dir, t.task_id, body, stamp);
  await h.orch.refresh(t.task_id);
}
async function expectSwapRefusal(h: Harness, taskId: string): Promise<void> {
  await assert.rejects(h.orch.send(taskId, "oi"), /trocou de agente/);
  assert.equal(h.herdr.opsOf("prompt").length, 0);
}

test("mensagem a worker em execução segue para o painel e o status não muda", async () => {
  const h = makeHarness();
  const t = await running(h);
  await h.orch.send(t.task_id, "o escopo mudou: use a branch fm/x");
  const prompts = h.herdr.opsOf("prompt");
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].args, { target: t.pane_id, text: "o escopo mudou: use a branch fm/x" });
  assert.equal(h.orch.get(t.task_id).status, "running");
});

test("retoma tarefa concluída no mesmo painel e recebe novo relatório", async () => {
  const h = makeHarness();
  const t = await running(h);
  setPane(h, t.pane_id, { agent: "pi", agent_status: "idle" });
  await reportAndRefresh(h, t, { status: "done", result: "revisado" }, "1");
  await h.orch.send(t.task_id, "corrija a revisão");
  assert.equal(h.orch.get(t.task_id).status, "running");
  assert.deepEqual(h.herdr.opsOf("prompt")[0].args, { target: t.pane_id, text: "corrija a revisão" });
  await reportAndRefresh(h, t, { status: "done", result: "corrigido" }, "2");
  assert.equal(h.orch.get(t.task_id).result, "corrigido");
});

test("não retoma tarefa concluída com painel trocado", async () => {
  const h = makeHarness();
  const t = await running(h);
  await reportAndRefresh(h, t, { status: "done", result: "ok" });
  setPane(h, t.pane_id, { terminal_id: "outro" });
  await expectSwapRefusal(h, t.task_id);
});

test("falha de envio preserva relatório anterior e estado concluído", async () => {
  const h = makeHarness();
  const t = await running(h);
  setPane(h, t.pane_id, { agent: "pi", agent_status: "idle" });
  await reportAndRefresh(h, t, { status: "done", result: "original" }, "1");
  h.herdr.prompt = () => Promise.reject(new Error("envio falhou"));
  await assert.rejects(h.orch.send(t.task_id, "continue"), /envio falhou/);
  assert.equal(h.orch.get(t.task_id).status, "done");
  assert.equal(await h.orch.refresh(t.task_id), null);
  assert.equal(h.orch.get(t.task_id).result, "original");
});

test("não retoma worker concluído ainda ocupado", async () => {
  const h = makeHarness();
  const t = await running(h);
  await reportAndRefresh(h, t, { status: "done", result: "ok" });
  setPane(h, t.pane_id, { agent: "pi", agent_status: "working" });
  await assert.rejects(h.orch.send(t.task_id, "oi"), /não está disponível e ocioso/);
  assert.equal(h.orch.get(t.task_id).status, "done");
  assert.equal(h.herdr.opsOf("prompt").length, 0);
});

test("painel trocado recusa e não envia", async () => {
  const h = makeHarness();
  const t = await running(h);
  setPane(h, t.pane_id, { terminal_id: "outro" });
  await expectSwapRefusal(h, t.task_id);
});

test("texto vazio recusa", async () => {
  const h = makeHarness();
  const t = await running(h);
  await assert.rejects(h.orch.send(t.task_id, "   "), /mensagem vazia/);
});

test("worker bloqueado: envio vira resposta (reabre a tarefa)", async () => {
  const h = makeHarness();
  const t = await running(h);
  await reportAndRefresh(h, t, { status: "blocked", question: "A ou B?" }, "1");
  await h.orch.send(t.task_id, "use A");
  assert.equal(h.orch.get(t.task_id).status, "running");
  assert.equal(h.herdr.opsOf("prompt")[0].args && (h.herdr.opsOf("prompt")[0].args as { text: string }).text, "use A");
});

test("worker bloqueado com painel trocado: recusa e não envia (mesma checagem de dono)", async () => {
  const h = makeHarness();
  const t = await running(h);
  await reportAndRefresh(h, t, { status: "blocked", question: "A ou B?" }, "1");
  setPane(h, t.pane_id, { terminal_id: "outro" });
  await assert.rejects(h.orch.send(t.task_id, "use A"), /trocou de agente/);
  assert.equal(h.herdr.opsOf("prompt").length, 0);
  assert.equal(h.orch.get(t.task_id).status, "blocked");
});

test("retoma worker concluído cujo painel está em done (estado que o Herdr reporta após terminar)", async () => {
  const h = makeHarness();
  const t = await running(h);
  await reportAndRefresh(h, t, { status: "done", result: "ok" });
  setPane(h, t.pane_id, { agent: "pi", agent_status: "done" });
  await h.orch.send(t.task_id, "corrija o conflito da PR");
  assert.equal(h.orch.get(t.task_id).status, "running");
  assert.equal(h.herdr.opsOf("prompt").length, 1);
});

test("orch.send interno com skipIssueScope envia review que cita outra issue, sem abrir exceção no send comum", async () => {
  const h = makeHarness();
  writeFileSync(join(h.project, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "a",
    request: "x",
    objective: "y",
    mode: "direct-pr",
    source: "https://github.com/acme/app/issues/10",
    acceptance: ["critério 1 passa"],
  });
  await assert.rejects(h.orch.send(t.task_id, "Veja #11 no review"), /troca de escopo recusada/);
  await h.orch.send(t.task_id, "Corrija review (cita #11)", undefined, undefined, { skipIssueScope: true });
  assert.equal(h.herdr.opsOf("prompt").length, 1);
});

function prStateHarness(state: string | Error): ReturnType<typeof makeHarness> {
  const prState = (): Promise<{ state: string }> =>
    state instanceof Error ? Promise.reject(state) : Promise.resolve({ state });
  return makeHarness({ extra: { prState } });
}

async function deadPaneTask(h: Harness, status: "done" | "failed", result = "ok"): Promise<Running> {
  const t = await running(h);
  await reportAndRefresh(h, t, { status, result });
  writePrOpen(t);
  h.herdr.panesList = h.herdr.panesList.filter((p) => p.pane_id !== t.pane_id);
  return t;
}

test("worker concluído sem painel com PR OPEN: relança na mesma branch com a mensagem", async () => {
  const h = prStateHarness("OPEN");
  const t = await deadPaneTask(h, "done");
  const next = await h.orch.send(t.task_id, "corrija os achados do review");
  assert.notEqual(next.task_id, t.task_id);
  assert.equal(next.relaunched_from, t.task_id);
  const input = next.delegate_input as unknown as { constraints?: string[] };
  assert.ok(
    input.constraints?.some((c) => c.includes("corrija os achados do review")),
    "a mensagem deve seguir no pedido do novo worker",
  );
});

test("worker falho sem painel com PR OPEN: relança na mesma branch", async () => {
  const h = prStateHarness("OPEN");
  const t = await deadPaneTask(h, "failed", "erro qualquer");
  const next = await h.orch.send(t.task_id, "retome a PR");
  assert.equal(next.relaunched_from, t.task_id);
});

test("sem painel e relançamento falho: erro explícito, nada enviado", async () => {
  const h = prStateHarness("OPEN");
  const t = await deadPaneTask(h, "failed", "quota");
  // keep: falha por cota exige modelo explícito; sem ele o relançamento recusa.
  await assert.rejects(h.orch.send(t.task_id, "oi"), /relançamento na mesma branch falhou/);
  assert.equal(h.herdr.opsOf("prompt").length, 0);
});

test("PR já MERGED com painel sumido: não relança e recusa explicitamente", async () => {
  const h = prStateHarness("MERGED");
  const t = await deadPaneTask(h, "done");
  await assert.rejects(
    h.orch.send(t.task_id, "corrija"),
    /está MERGED; o painel sumiu e não há o que relançar; nada foi enviado/,
  );
  assert.equal(h.orch.get(t.task_id).relaunched_from ?? null, null);
  assert.equal(h.herdr.opsOf("prompt").length, 0);
});

test("PR já CLOSED com painel sumido: não relança e recusa explicitamente", async () => {
  const h = prStateHarness("CLOSED");
  const t = await deadPaneTask(h, "failed", "erro qualquer");
  await assert.rejects(
    h.orch.send(t.task_id, "corrija"),
    /está CLOSED; o painel sumiu e não há o que relançar; nada foi enviado/,
  );
  assert.equal(h.herdr.opsOf("prompt").length, 0);
});

test("falha ao consultar a PR com painel sumido: não relança (falha fechada)", async () => {
  const h = prStateHarness(new Error("gh api graphql falhou: rede"));
  const t = await deadPaneTask(h, "done");
  await assert.rejects(h.orch.send(t.task_id, "corrija"), /não consegui consultar a PR/);
  assert.equal(h.orch.get(t.task_id).relaunched_from ?? null, null);
  assert.equal(h.herdr.opsOf("prompt").length, 0);
});

test("orch_send com imagem: copia para a tarefa e o prompt cita o caminho local", async () => {
  const h = makeHarness();
  const t = await running(h);
  const img = join(h.project, "captura.png");
  writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await h.orch.send(t.task_id, "veja o layout", undefined, undefined, { images: [img] });
  const text = String(h.herdr.opsOf("prompt")[0].args && (h.herdr.opsOf("prompt")[0].args as { text: string }).text);
  assert.match(text, /veja o layout/);
  assert.match(text, /attachments[\\/][0-9a-f]+-1-captura\.png/);
  assert.match(text, /ferramenta read/);
});
