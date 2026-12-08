import assert from "node:assert/strict";
import { test } from "node:test";
import { createNativeProviderStream } from "../src/durable/native-provider.ts";

const model = { id: "orchestrator", provider: "pi-orch-durable", api: "openai-completions" } as never;

const transcript = { messages: [{ role: "user", content: "oi", timestamp: 1 }] } as never;

test("turno que nunca responde termina com erro dentro do prazo (provider)", async () => {
  const streamSimple = createNativeProviderStream(() => new Promise<never>(() => undefined), 200);
  const events: { type: string }[] = [];
  const consume = (async () => {
    for await (const e of streamSimple(model, transcript, { sessionId: "s-hang" })) events.push(e);
  })();
  const raced = await Promise.race([
    consume.then(() => "ended"),
    new Promise((r) => setTimeout(() => r("still-pending"), 1_000)),
  ]);
  assert.equal(raced, "ended");
  assert.equal(events.at(-1)?.type, "error");
});
