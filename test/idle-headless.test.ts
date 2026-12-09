import { test } from "node:test";
import assert from "node:assert/strict";
import { whyNotIdle, type LiveSurfaces } from "../src/orchestrator/idle.ts";
import type { TaskRecord } from "../src/shared/contract.ts";

// keep: RED do passo 4: uma tarefa headless (sem aba no Herdr) com PR aberta é PR ociosa, não "sem tab registrada".
const live: LiveSurfaces = { tabIds: new Set(), panes: [] };
const headlessDone = {
  task_id: "t-hl",
  status: "done",
  notified: true,
  tab_id: "",
  pane_id: "",
  terminal_id: "",
  updated_at: new Date(0).toISOString(),
  artifacts: ["https://github.com/acme/app/pull/7"],
  backend: "headless",
} as unknown as TaskRecord;

test("tarefa headless sem aba com PR aberta é avaliada como PR ociosa, não como sem tab", () => {
  const why = whyNotIdle(headlessDone, live, { prIdleAfterMs: 0, now: Date.now() });
  assert.notEqual(why, "sem tab registrada", "a ausência de aba não pode impedir a avaliação de PR");
  assert.notEqual(why, STALE, "tarefa headless não tem superfície Herdr para conferir");
});

const STALE = "tab ou pane não confere mais com a tarefa no Herdr";
