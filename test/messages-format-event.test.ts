import { test } from "node:test";
import assert from "node:assert/strict";
import { formatEvent } from "../src/orchestrator/messages.ts";
import type { WatchEvent } from "../src/shared/task.ts";

const base: WatchEvent = {
  task_id: "t-abcdef123456",
  project_id: "proj-x",
  status: "done",
  result: null,
  question: null,
  artifacts: [],
  error: null,
};

const ev = (over: Partial<WatchEvent>): WatchEvent => ({ ...base, ...over });

test("done: mostra o resultado e lista os artefatos quando há", () => {
  const sem = formatEvent(ev({ status: "done", result: "pronto" }));
  assert.match(sem, /concluído\. pronto$/);
  const com = formatEvent(ev({ status: "done", result: "pronto", artifacts: ["a.md", "b.md"] }));
  assert.match(com, /Arquivos: a\.md, b\.md$/);
});

test("blocked: pede decisão com a pergunta, ou avisa que ela não veio", () => {
  assert.match(formatEvent(ev({ status: "blocked", question: "A ou B?" })), /precisa de uma decisão: A ou B\?$/);
  assert.match(formatEvent(ev({ status: "blocked", question: null })), /\(pergunta não informada\)$/);
});

test("failed: explica o erro ou deixa a frase sem sufixo", () => {
  assert.match(formatEvent(ev({ status: "failed", error: "pane caiu" })), /não concluiu\. pane caiu$/);
  assert.match(formatEvent(ev({ status: "failed", error: null })), /não concluiu\.$/);
});

test("timeout: pergunta se deve cancelar", () => {
  assert.match(formatEvent(ev({ status: "timeout" })), /segue rodando\. Quer que eu cancele\?$/);
});

test("lost: informa o motivo ou diz que é desconhecido", () => {
  assert.match(formatEvent(ev({ status: "lost", error: "sem sinal" })), /perdi o acompanhamento \(sem sinal\)\.$/);
  assert.match(formatEvent(ev({ status: "lost", error: null })), /motivo desconhecido/);
});

test("outros estados: devolve o status como está", () => {
  assert.match(formatEvent(ev({ status: "running" })), /: running$/);
});
