import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStream } from "../evals/run.ts";
import { parseTurn } from "../evals/stream.ts";

const STREAM = [
  "aviso não é JSON",
  JSON.stringify({ type: "message_end", message: { role: "user", content: "oi" } }),
  JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: "p",
      model: "m1",
      usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 1, totalTokens: 18 },
      content: [
        { type: "text", text: "vou criar" },
        { type: "toolCall", name: "orch_delegate", arguments: { task: "x" } },
        { type: "toolCall", name: "gh" },
      ],
    },
  }),
  JSON.stringify({
    type: "message_end",
    message: { role: "toolResult", toolName: "orch_delegate", isError: true, content: [{ text: "falhou" }] },
  }),
  JSON.stringify({
    type: "message_end",
    message: { role: "assistant", provider: "p", model: "m2", content: [{ type: "text", text: "pronto" }] },
  }),
  JSON.stringify({ type: "message_start", message: { role: "assistant" } }),
].join("\n");

test("parseStream soma uso, modelos, chamadas, resultados e o último texto final", () => {
  const run = parseStream(STREAM);
  assert.deepEqual(run.usage, { input: 10, output: 2, cacheRead: 5, cacheWrite: 1, total: 18 });
  assert.deepEqual([...run.models], ["p/m1", "p/m2"]);
  assert.deepEqual(
    run.calls.map((c) => c.name),
    ["orch_delegate", "gh"],
  );
  assert.deepEqual(run.calls[0].args, { task: "x" });
  assert.deepEqual(run.results, [{ name: "orch_delegate", isError: true, text: "falhou" }]);
  assert.equal(run.finalText, "pronto");
});

test("parseTurn lê só message_end do assistente: textos, chamadas e delegações", () => {
  const turn = parseTurn(STREAM.replace(/aviso não é JSON\n/, ""));
  assert.deepEqual(turn.calls, ["orch_delegate", "gh"]);
  assert.equal(turn.delegates, 1);
  assert.equal(turn.finalText, "pronto");
});
