import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createNativeProviderStream,
  nativeInputSubmission,
  type NativeDurableResponse,
} from "../src/durable/native-provider.ts";
import { orchestratorUsage } from "../src/shared/usage.ts";

type ProviderStream = ReturnType<typeof createNativeProviderStream>;
type ProviderModel = Parameters<ProviderStream>[0];
type ProviderContext = Parameters<ProviderStream>[1];

const model = {
  id: "orchestrator",
  name: "Pi Durable Orchestrator",
  api: "openai-completions",
  provider: "pi-orch-durable",
  baseUrl: "https://unused.invalid",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384,
  reasoning: false,
} as ProviderModel;

function transcript(text: string, timestamp = 1234): ProviderContext {
  return {
    messages: [{ role: "user", content: text, timestamp }],
  } as ProviderContext;
}

async function collect<T extends { type: string }>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("#341 native provider propaga usage e custo reais para orchestratorUsage", async () => {
  const usage = {
    input: 200,
    output: 50,
    cacheRead: 40,
    cacheWrite: 10,
    totalTokens: 300,
    cost: {
      input: 0.002,
      output: 0.004,
      cacheRead: 0.0002,
      cacheWrite: 0.0003,
      total: 0.0065,
      totalFromProvider: true,
    },
  };
  const streamSimple = createNativeProviderStream(() => Promise.resolve({ kind: "text", text: "ok-usage", usage }));
  const events = await collect(streamSimple(model, transcript("status"), { sessionId: "s-usage" }));
  const finalEvent = events.at(-1);
  assert.equal(finalEvent?.type, "done");
  if (finalEvent?.type === "done") {
    assert.equal(finalEvent.message.usage.totalTokens, 300);
    assert.equal(finalEvent.message.usage.cost.total, 0.0065);
    const summary = orchestratorUsage([{ type: "message", message: finalEvent.message }]);
    assert.equal(summary.totalTokens, 300);
    assert.equal(summary.cost, 0.0065);
  }
});

test("#341 requestId não depende do índice em memória do histórico do chat", async () => {
  const ids: string[] = [];
  const streamSimple = createNativeProviderStream((req) => {
    if (req.kind === "input") ids.push(req.requestId);
    return Promise.resolve({ kind: "text", text: "ok" });
  });
  await collect(streamSimple(model, transcript("mesmo turno", 5555), { sessionId: "s-1" }));
  await collect(
    streamSimple(
      model,
      {
        messages: [
          { role: "user", content: "turno antigo", timestamp: 1111 },
          { role: "user", content: "mesmo turno", timestamp: 5555 },
        ],
      } as ProviderContext,
      { sessionId: "s-1" },
    ),
  );
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1], "requestId deve ser idêntico mesmo mudando o índice no array");
});

test("#341 native provider emite múltiplas tool calls paralelas no mesmo AssistantMessage", async () => {
  const streamSimple = createNativeProviderStream(() =>
    Promise.resolve<NativeDurableResponse>({
      kind: "toolCalls",
      toolCalls: [
        { type: "toolCall", id: "pi-1", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "pi-2", name: "orch_send", arguments: { task_id: "t-1", text: "ok" } },
      ],
    }),
  );
  const context = {
    messages: [
      {
        role: "system",
        content: "rules",
        timestamp: 1,
        toolsAdded: [
          { name: "read", description: "read", parameters: { type: "object", properties: {} } },
          { name: "orch_send", description: "send", parameters: { type: "object", properties: {} } },
        ],
      },
      ...transcript("run").messages,
    ],
  } as ProviderContext;
  const events = await collect(streamSimple(model, context, { sessionId: "s-multi" }));
  const finalEvent = events.at(-1);
  assert.equal(finalEvent?.type, "done");
  if (finalEvent?.type === "done") {
    assert.equal(finalEvent.reason, "toolUse");
    assert.equal(finalEvent.message.content.length, 2);
    assert.deepEqual(
      finalEvent.message.content.map((c) => (c as { id: string }).id),
      ["pi-1", "pi-2"],
    );
  }
});

test("#341 native provider rejeita tool indisponível, imagens, continuação e mascara segredos", async () => {
  let calls = 0;
  const streamSimple = createNativeProviderStream(() => {
    calls++;
    return Promise.resolve({
      kind: "toolCalls",
      toolCalls: [{ type: "toolCall", id: "pi-x", name: "write", arguments: { path: "x", content: "y" } }],
    });
  });
  const unavail = await collect(streamSimple(model, transcript("write"), { sessionId: "s-sec" }));
  assert.equal(unavail.at(-1)?.type, "error");
  assert.equal(calls, 1);

  const cont = await collect(streamSimple(model, transcript("p"), { sessionId: "s-sec", disableContinuation: true }));
  const img = await collect(
    streamSimple(
      model,
      {
        messages: [{ role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }], timestamp: 1 }],
      } as ProviderContext,
      { sessionId: "s-sec" },
    ),
  );
  assert.equal(cont.at(-1)?.type, "error");
  assert.equal(img.at(-1)?.type, "error");

  const secretStream = createNativeProviderStream(() => Promise.reject(new Error("api_key=secret-value-1234567890")));
  const errEvents = await collect(secretStream(model, transcript("x"), { sessionId: "s-sec" }));
  const lastErr = errEvents.at(-1);
  assert.equal(lastErr?.type, "error");
  if (lastErr?.type === "error") assert.match(lastErr.error.errorMessage ?? "", /\[mascarado\]/);

  assert.deepEqual(nativeInputSubmission({ content: "done", requestId: "ev:1" }), {
    type: "input",
    content: "done",
    requestId: "ev:1",
    whenBusy: "followUp",
  });
});
