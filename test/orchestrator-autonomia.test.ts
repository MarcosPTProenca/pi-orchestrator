import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorExtension from "../src/orchestrator/extension.ts";
import { ORCHESTRATOR_ROLE } from "../src/orchestrator/prompts.ts";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

// keep: pi simulado que só captura os handlers de evento; o hook real é exercitado sem sessão Pi.
function capturePi() {
  const handlers = new Map<string, Handler[]>();
  const on = (event: string, handler: Handler): void => {
    handlers.set(event, [...(handlers.get(event) ?? []), handler]);
  };
  const pi = new Proxy({} as ExtensionAPI, {
    get: (_target, prop) => (prop === "on" ? on : () => undefined),
  });
  return { pi, handlers };
}

// keep: o papel chega ao orquestrador pelo hook before_agent_start; testar o hook cobre o caminho real de injeção.
function rolePromptFromHook(): string {
  const stateDir = mkdtempSync(join(tmpdir(), "orch-autonomia-"));
  const prevState = process.env.PI_ORCH_STATE_DIR;
  process.env.PI_ORCH_STATE_DIR = stateDir;
  try {
    const { pi, handlers } = capturePi();
    orchestratorExtension(pi);
    const hook = handlers.get("before_agent_start")?.[0];
    assert.ok(hook, "a extensão deve registrar before_agent_start");
    const result = hook({ systemPrompt: "BASE" }, {}) as { systemPrompt: string } | undefined;
    assert.ok(result, "o hook deve injetar o papel no prompt do sistema");
    return result.systemPrompt;
  } finally {
    if (prevState === undefined) delete process.env.PI_ORCH_STATE_DIR;
    else process.env.PI_ORCH_STATE_DIR = prevState;
    rmSync(stateDir, { recursive: true, force: true });
  }
}

test("papel do orquestrador permanece conciso (issue #307)", () => {
  assert.ok(ORCHESTRATOR_ROLE.length < 4000, `papel tem ${ORCHESTRATOR_ROLE.length} caracteres`);
});

test("hook injeta papel que autoriza investigação com bash sem pedir autorização por comando (issue #307)", () => {
  const prompt = rolePromptFromHook();
  assert.ok(prompt.startsWith("BASE"), "o prompt base deve ser preservado");
  assert.ok(prompt.includes(ORCHESTRATOR_ROLE), "o papel deve ser injetado uma vez");
  assert.match(prompt, /Investigação é sua/);
  assert.match(prompt, /sem pedir autorização a cada comando/);
  assert.match(prompt, /bash/);
});

test("papel injetado não contém proibições que impedem investigação ou acompanhamento (issue #307)", () => {
  const prompt = rolePromptFromHook();
  assert.doesNotMatch(prompt, /Não executa o trabalho do projeto/);
  assert.doesNotMatch(prompt, /Nunca pesquise ou levante sozinho/);
  assert.doesNotMatch(prompt, /Pesquisa e levantamento não são seus/);
});

test("papel mantém limites de autoridade: publicação só com pedido e decisão do usuário (issue #307)", () => {
  const prompt = rolePromptFromHook();
  assert.match(prompt, /Nunca recomende nem proponha como opção uma ação pública/);
  assert.match(prompt, /Pare só para decisão do usuário, ação destrutiva ou ação pública que ele não pediu/);
  assert.match(prompt, /Ela não delega a triagem a workers/);
});

test("papel orienta fechar abas ociosas/falhas e cobrar workers travados mantendo concisão", () => {
  const prompt = rolePromptFromHook();
  assert.match(prompt, /orch_close/);
  assert.match(prompt, /orch_merge/);
  assert.match(prompt, /abas encerradas\/falhas/i);
  assert.match(prompt, /workers travados/i);
  assert.match(prompt, /read/i);
});

test("papel não duplica a injeção quando o prompt já contém o papel (issue #307)", () => {
  const { pi, handlers } = capturePi();
  orchestratorExtension(pi);
  const hook = handlers.get("before_agent_start")?.[0];
  assert.ok(hook);
  const already = `BASE\n\n${ORCHESTRATOR_ROLE}`;
  assert.equal(hook({ systemPrompt: already }, {}), undefined);
});
