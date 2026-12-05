import { test } from "node:test";
import assert from "node:assert/strict";
import { createLifecycle } from "../src/orchestrator/lifecycle.ts";

const STALE = new Error("This extension ctx is stale after session replacement or reload.");

test("#300 após session_shutdown, callbacks em voo não chamam pi.sendMessage/appendEntry", () => {
  const calls: string[] = [];
  const lifecycle = createLifecycle();
  const sink = lifecycle.guardSink({
    sendMessage: () => calls.push("send"),
    appendEntry: () => calls.push("append"),
  });
  sink.sendMessage({ customType: "x", content: "a", display: true }, { triggerTurn: false, deliverAs: "followUp" });
  lifecycle.dispose();
  sink.sendMessage({ customType: "x", content: "b", display: true }, { triggerTurn: true, deliverAs: "followUp" });
  sink.appendEntry("orch-ui", { content: "c" });
  assert.deepEqual(calls, ["send"]);
  assert.equal(lifecycle.isDisposed(), true);
});

test("#300 erro de contexto stale do pi é absorvido e não vira exceção não tratada", () => {
  const lifecycle = createLifecycle();
  const sink = lifecycle.guardSink({
    sendMessage: () => {
      throw STALE;
    },
    appendEntry: () => {
      throw STALE;
    },
  });
  assert.doesNotThrow(() =>
    sink.sendMessage({ customType: "x", content: "a", display: true }, { triggerTurn: true, deliverAs: "followUp" }),
  );
  assert.doesNotThrow(() => sink.appendEntry("orch-ui", { content: "a" }));
});

test("#300 erros que não são de contexto stale continuam propagando", () => {
  const lifecycle = createLifecycle();
  const sink = lifecycle.guardSink({
    sendMessage: () => {
      throw new Error("falha real de envio");
    },
    appendEntry: () => undefined,
  });
  assert.throws(
    () =>
      sink.sendMessage({ customType: "x", content: "a", display: true }, { triggerTurn: false, deliverAs: "followUp" }),
    /falha real/,
  );
});

test("#300 canDeliver é falso depois do dispose, para flush de batcher em voo", () => {
  const lifecycle = createLifecycle();
  assert.equal(lifecycle.canDeliver(), true);
  lifecycle.dispose();
  assert.equal(lifecycle.canDeliver(), false);
});
