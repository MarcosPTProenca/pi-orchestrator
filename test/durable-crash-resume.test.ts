import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import piDurableNativeChat, {
  openDurableHost,
  resolveCacheRetention,
  resolveDurableStateDir,
} from "../src/durable/pi-extension.ts";
import { createFauxDurableModels, seedPendingAskOutbox } from "./durable-fixtures.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function makeTool(name: string) {
  return {
    name,
    description: name,
    parameters: {
      type: "object",
      properties: { task_id: { type: "string" }, ask_id: { type: "string" }, text: { type: "string" } },
    },
  };
}

test("#341 cacheRetention configurável e proteção contra ~/.pi/agent", () => {
  assert.equal(resolveCacheRetention({}, false), "none");
  assert.equal(resolveCacheRetention({}, true), "short");
  assert.equal(resolveCacheRetention({ PI_ORCH_DURABLE_CACHE_RETENTION: "long" }, false), "long");
  assert.throws(() => resolveCacheRetention({ PI_ORCH_DURABLE_CACHE_RETENTION: "invalid" }, true), /cacheRetention/i);

  const forbidden = join(homedir(), ".pi", "agent", "durable-test");
  assert.throws(() => resolveDurableStateDir({ PI_ORCH_DURABLE_STATE_DIR: forbidden }), /\.pi\/agent/);
  const safeTmp = mkdtempSync(join(tmpdir(), "durable-dir-"));
  try {
    assert.equal(resolveDurableStateDir({ PI_ORCH_DURABLE_STATE_DIR: safeTmp }), safeTmp);
  } finally {
    rmSync(safeTmp, { recursive: true, force: true });
  }
});

test("#341 reutiliza configuração do bridge e executa 3 tool calls paralelas em SQLite real", async () => {
  const dir = mkdtempSync(join(tmpdir(), "durable-parallel-"));
  try {
    const { faux, models, modelRef } = createFauxDurableModels();
    const tools = [makeTool("orch_status"), makeTool("orch_send")];
    const host = await openDurableHost({
      dbPath: join(dir, "conv.sqlite"),
      models,
      modelRef,
      cacheRetention: "short",
      tools,
      systemPrompt: "sys",
    });

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("orch_send", { task_id: "t-1", text: "r1" }, { id: "c1" }),
          fauxToolCall("orch_send", { task_id: "t-2", text: "r2" }, { id: "c2" }),
          fauxToolCall("orch_send", { task_id: "t-3", text: "r3" }, { id: "c3" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("todas-enviadas"),
      fauxAssistantMessage("segundo-turno"),
    ]);

    const first = await host.runRequest({
      kind: "input",
      sessionId: "s1",
      requestId: "req-1",
      content: "envie 3",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(first.kind, "toolCalls");
    if (first.kind === "toolCalls") {
      assert.equal(first.toolCalls.length, 3);
      const second = await host.runRequest({
        kind: "toolResults",
        sessionId: "s1",
        tools,
        systemPrompt: "sys",
        toolResults: first.toolCalls.map((c, idx) => ({
          role: "toolResult",
          toolCallId: c.id,
          toolName: c.name,
          content: [{ type: "text", text: `sent-${idx}` }],
          isError: false,
          timestamp: Date.now(),
        })),
      });
      assert.equal(second.kind, "text");
      if (second.kind === "text") assert.equal(second.text, "todas-enviadas");
    }

    await host.ensureConfigured(tools, "sys");
    assert.equal(host.configureCount, 1, "não reinstala extensão quando tools e prompt não mudaram");

    const third = await host.runRequest({
      kind: "input",
      sessionId: "s1",
      requestId: "req-2",
      content: "outro turno",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(third.kind, "text");
    if (third.kind === "text") assert.equal(third.text, "segundo-turno");
    await host.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#341 SIGKILL durante orch_send unsafe: resume pós-crash reconcilia via acks.json sem reexecutar", async () => {
  const dir = mkdtempSync(join(tmpdir(), "durable-sigkill-"));
  const stateDir = join(dir, "orch");
  const taskDir = join(stateDir, "tasks", "t-1");
  const dbPath = join(dir, "conv.sqlite");
  try {
    mkdirSync(taskDir, { recursive: true });
    const store = seedPendingAskOutbox(stateDir, taskDir);

    const childScript = `
      import { createModels } from "@earendil-works/pi-ai/models";
      import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
      import { openDurableHost } from "./src/durable/pi-extension.ts";
      import { appendAck } from "./src/shared/ack.ts";
      const [dbPath, stateDir, taskDir] = process.argv.slice(1);
      const faux = fauxProvider({ provider: "faux-orch", models: [{ id: "m1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("orch_send", { task_id: "t-1", ask_id: "a1", text: "use A" }, { id: "c-send" })],
          { stopReason: "toolUse" },
        ),
      ]);
      const tools = [{ name: "orch_send", description: "send", parameters: { type: "object", properties: { task_id: { type: "string" }, ask_id: { type: "string" }, text: { type: "string" } } } }];
      const host = await openDurableHost({
        dbPath,
        stateDir,
        models,
        modelRef: { provider: "faux-orch", modelId: "m1" },
        cacheRetention: "none",
        tools,
        systemPrompt: "sys",
      });
      const res = await host.runRequest({ kind: "input", sessionId: "s", requestId: "r-crash", content: "responda a1", tools, systemPrompt: "sys" });
      if (res.kind !== "toolCalls") process.exit(2);
      appendAck(taskDir, { action_id: "send:t-1:ask:a1", ask_id: "a1", received_at: new Date().toISOString() });
      process.kill(process.pid, "SIGKILL");
    `;
    const killResult = await new Promise<string | null>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", childScript, dbPath, stateDir, taskDir],
        { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      child.on("error", reject);
      child.on("close", (_code, signal) => resolve(signal));
    });
    assert.equal(killResult, "SIGKILL");
    assert.equal(existsSync(dbPath), true);

    const { faux: faux2, models: models2, modelRef: modelRef2 } = createFauxDurableModels();
    faux2.setResponses([fauxAssistantMessage("reconciliado-apos-crash"), fauxAssistantMessage("proximo-turno-ok")]);
    const tools = [makeTool("orch_send")];
    const reopened = await openDurableHost({
      dbPath,
      stateDir,
      models: models2,
      modelRef: modelRef2,
      cacheRetention: "none",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(reopened.recoveredAnswer, "reconciliado-apos-crash");
    assert.equal(store.load().outbox?.["send:t-1:ask:a1"]?.status, "acknowledged");
    assert.equal(store.load().tasks["t-1"]?.pending_ask ?? null, null);

    const nextTurn = await reopened.runRequest({
      kind: "input",
      sessionId: "s",
      requestId: "r-after",
      content: "siga",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(nextTurn.kind, "text");
    if (nextTurn.kind === "text") assert.equal(nextTurn.text, "proximo-turno-ok");
    await reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#341 erro de provider e abort em voo não corrompem SQLite nem deixam conversa ocupada", async () => {
  const dir = mkdtempSync(join(tmpdir(), "durable-abort-"));
  try {
    const { faux, models, modelRef } = createFauxDurableModels();
    const tools = [makeTool("orch_status")];
    const host = await openDurableHost({
      dbPath: join(dir, "conv.sqlite"),
      models,
      modelRef,
      cacheRetention: "none",
      tools,
      systemPrompt: "sys",
      retry: { enabled: false },
    });

    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream 503" }),
      fauxAssistantMessage("recuperou-depois-do-erro"),
      fauxAssistantMessage([fauxToolCall("orch_status", {}, { id: "c-abort" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("ok-apos-abort"),
    ]);
    await assert.rejects(
      host.runRequest({
        kind: "input",
        sessionId: "s",
        requestId: "r-err",
        content: "status",
        tools,
        systemPrompt: "sys",
      }),
      /error|model_error|ended/i,
    );
    const okAfterErr = await host.runRequest({
      kind: "input",
      sessionId: "s",
      requestId: "r-ok",
      content: "tente de novo",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(okAfterErr.kind, "text");
    if (okAfterErr.kind === "text") assert.equal(okAfterErr.text, "recuperou-depois-do-erro");

    const ac = new AbortController();
    const inFlight = host.runRequest({
      kind: "input",
      sessionId: "s",
      requestId: "r-abort",
      content: "aborte em voo",
      tools,
      systemPrompt: "sys",
      signal: ac.signal,
    });
    const round = await inFlight;
    assert.equal(round.kind, "toolCalls");
    const waitResult = host.runRequest({
      kind: "toolResults",
      sessionId: "s",
      tools,
      systemPrompt: "sys",
      toolResults: [],
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(waitResult, /aborted/i);

    const okAfterAbort = await host.runRequest({
      kind: "input",
      sessionId: "s",
      requestId: "r-ok-2",
      content: "depois do abort",
      tools,
      systemPrompt: "sys",
    });
    assert.equal(okAfterAbort.kind, "text");
    if (okAfterAbort.kind === "text") assert.equal(okAfterAbort.text, "ok-apos-abort");
    await host.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#341 pi-durable cancela compactação frontend do Pi (evita loop infinito) e expõe janela do modelo base", async () => {
  const providers = new Map<string, { models: Array<{ id: string; contextWindow: number; maxTokens: number }> }>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const fakePi = {
    registerProvider(id: string, cfg: { models: Array<{ id: string; contextWindow: number; maxTokens: number }> }) {
      providers.set(id, cfg);
    },
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  piDurableNativeChat(fakePi);

  const durableProvider = providers.get("pi-orch-durable");
  assert.ok(durableProvider, "provider pi-orch-durable deve ser registrado");
  const model = durableProvider.models.find((m) => m.id === "orchestrator");
  assert.ok(model, "modelo orchestrator deve estar registrado");
  assert.equal(model.contextWindow >= 272_000, true, `esperado contextWindow >= 272000, obtido ${model.contextWindow}`);
  assert.equal(model.maxTokens >= 128_000, true, `esperado maxTokens >= 128000, obtido ${model.maxTokens}`);

  const beforeCompact = handlers.get("session_before_compact");
  assert.ok(beforeCompact, "handler session_before_compact deve ser registrado");
  assert.deepEqual(
    await beforeCompact(
      { type: "session_before_compact", reason: "threshold" },
      { model: { provider: "pi-orch-durable" } },
    ),
    { cancel: true },
  );
  assert.equal(
    await beforeCompact(
      { type: "session_before_compact", reason: "threshold" },
      { model: { provider: "openai-codex" } },
    ),
    undefined,
  );
});
