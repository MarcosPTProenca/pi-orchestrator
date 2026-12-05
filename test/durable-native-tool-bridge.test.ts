import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createDurableReconciler } from "../src/durable/reconcile.ts";
import { bridgeCallId, createNativeToolBridge } from "../src/durable/native-tool-bridge.ts";
import { appendAck } from "../src/shared/ack.ts";
import { seedPendingAskOutbox } from "./durable-fixtures.ts";

const readTool = {
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const sendTool = {
  name: "orch_send",
  description: "Send message",
  parameters: { type: "object", properties: { task_id: { type: "string" }, text: { type: "string" } } },
};

test("#341 bridge suporta espera de resultado, erro, cancelamento e replay classificado", async () => {
  const bridge = createNativeToolBridge([readTool, sendTool]);
  assert.equal(bridge.tools[0]?.replay, "safe");
  assert.equal(bridge.tools[1]?.replay, "unsafe");

  const resPromise = bridge.tools[0].execute({ path: "a.txt" }, { callId: "c1" } as never, {} as never);
  const round = await bridge.nextRound();
  assert.equal(round.toolCalls.length, 1);
  assert.equal(round.toolCalls[0]?.id, bridgeCallId("c1"));
  assert.equal(bridge.resolve(round.toolCalls[0].id, [{ type: "text", text: "ok" }], false), true);
  assert.equal(bridge.resolve(round.toolCalls[0].id, [], false), false);
  assert.deepEqual(await resPromise, { output: [{ type: "text", text: "ok" }] });

  const cancelPromise = bridge.tools[1].execute({ task_id: "t-1", text: "oi" }, { callId: "c2" } as never, {} as never);
  await bridge.nextRound();
  bridge.cancelAll("cancelled");
  assert.deepEqual(await cancelPromise, { output: [{ type: "text", text: "cancelled" }], isError: true });
});

test("#341 bridge agrupa múltiplas tool calls paralelas na mesma rodada com usage", async () => {
  const bridge = createNativeToolBridge([readTool, sendTool]);
  const usage = {
    input: 120,
    output: 30,
    cacheRead: 10,
    cacheWrite: 0,
    totalTokens: 160,
    cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
  };
  bridge.onModelResponse({
    role: "assistant",
    content: [
      { type: "toolCall", id: "d1", name: "orch_send", arguments: { task_id: "t-1", text: "r1" } },
      { type: "toolCall", id: "d2", name: "orch_send", arguments: { task_id: "t-2", text: "r2" } },
      { type: "toolCall", id: "d3", name: "read", arguments: { path: "README.md" } },
    ],
    usage,
  } as unknown as AssistantMessage);

  const roundPromise = bridge.nextRound();
  const p1 = bridge.tools[1].execute({ task_id: "t-1", text: "r1" }, { callId: "d1" } as never, {} as never);
  const p2 = bridge.tools[1].execute({ task_id: "t-2", text: "r2" }, { callId: "d2" } as never, {} as never);
  const p3 = bridge.tools[0].execute({ path: "README.md" }, { callId: "d3" } as never, {} as never);

  const round = await roundPromise;
  assert.equal(round.toolCalls.length, 3, "todas as 3 calls saem na mesma rodada");
  assert.deepEqual(
    round.toolCalls.map((c) => c.id),
    [bridgeCallId("d1"), bridgeCallId("d2"), bridgeCallId("d3")],
  );
  assert.equal(round.usage?.totalTokens, 160);
  for (const c of round.toolCalls) bridge.resolve(c.id, [{ type: "text", text: `ok-${c.id}` }], false);
  await Promise.all([p1, p2, p3]);
});

test("#341 afterTool reconcilia chamada unsafe interrompida consultando acks.json (#340)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "durable-rec-"));
  const taskDir = join(dir, "tasks", "t-1");
  try {
    const store = seedPendingAskOutbox(dir, taskDir);
    appendAck(taskDir, { action_id: "send:t-1:ask:a1", ask_id: "a1", received_at: "t2" });

    const bridge = createNativeToolBridge([sendTool], {
      reconcileInterruptedUnsafe: createDurableReconciler(dir),
    });
    const reconciled = await bridge.onAfterTool(
      {
        type: "toolCall",
        id: "d-int-1",
        name: "orch_send",
        arguments: { task_id: "t-1", ask_id: "a1", text: "use A" },
      },
      {
        output: [{ type: "text", text: "interrupted" }],
        isError: true,
        diagnostics: [{ severity: "error", code: "interrupted", message: "interrupted" }],
      },
    );
    assert.equal(reconciled.isError, false);
    assert.match((reconciled.output?.[0] as { text: string }).text, /reconciliada.*NÃO reenvie/i);
    assert.equal(store.load().outbox?.["send:t-1:ask:a1"]?.status, "acknowledged");
    assert.equal(store.load().tasks["t-1"]?.pending_ask ?? null, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
