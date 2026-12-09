import { test } from "node:test";
import assert from "node:assert/strict";
import { idleNoticeFor } from "../src/orchestrator/messages.ts";

// keep: RED do aviso: worker headless não tem aba; o aviso não pode falar em "aba aberta" para ele.
test("aviso de ociosidade não fala em aba aberta para worker headless", () => {
  const msg = idleNoticeFor([
    { task_id: "t-hl", project_id: "p", status: "done", idle_reason: "aguarda merge da PR", backend: "headless" },
  ]);
  assert.doesNotMatch(msg, /aba aberta/, "headless não tem aba");
  assert.match(msg, /Workers encerrados sem aba/, "o aviso fala em worker sem aba, para headless");
  assert.doesNotMatch(msg, /orch_close/, "orch_close fecha aba; não se oferece a headless");
});

test("aviso de Herdr continua falando em aba aberta", () => {
  const msg = idleNoticeFor([{ task_id: "t-hd", project_id: "p", status: "done", idle_reason: "aguarda merge da PR" }]);
  assert.match(msg, /aba aberta/, "o caminho Herdr mantém o texto atual");
});

test("idleSurfaces leva o backend da tarefa ao aviso: headless sai como sem aba", async () => {
  const { idleSurfaces } = await import("../src/orchestrator/idle.ts");
  const task = {
    task_id: "t-hl",
    project_id: "p",
    project_path: "/tmp/p",
    status: "done",
    notified: true,
    tab_id: "",
    pane_id: "",
    terminal_id: "",
    updated_at: new Date(0).toISOString(),
    artifacts: ["https://github.com/acme/app/pull/9"],
    backend: "headless",
  } as unknown as import("../src/shared/contract.ts").TaskRecord;
  const [item] = idleSurfaces([task], { tabIds: new Set(), panes: [] }, { prIdleAfterMs: 0, now: Date.now() });
  assert.ok(item, "a tarefa headless com PR vigiada é candidata");
  assert.equal((item as { backend?: string }).backend, "headless");
});

test("PR ociosa com worker ativo sem prIdleAfterMs mantém o texto original (ordem preservada)", async () => {
  const { whyNotIdle } = await import("../src/orchestrator/idle.ts");
  const task = {
    task_id: "t-hd",
    project_id: "p",
    project_path: "/tmp/p",
    status: "done",
    notified: true,
    tab_id: "w1",
    pane_id: "pane-1",
    terminal_id: "term-1",
    updated_at: new Date(0).toISOString(),
    artifacts: ["https://github.com/acme/app/pull/10"],
  } as unknown as import("../src/shared/contract.ts").TaskRecord;
  const live = {
    tabIds: new Set(["w1"]),
    panes: [{ pane_id: "pane-1", terminal_id: "term-1", agent: "pi", agent_status: "working" }],
  } as unknown as import("../src/orchestrator/idle.ts").LiveSurfaces;
  assert.equal(
    whyNotIdle(task, live),
    "aguarda merge da PR; o orquestrador fecha a aba quando ela for mergeada",
    "sem prIdleAfterMs, o texto de espera vem antes da checagem de agente, como antes",
  );
});
