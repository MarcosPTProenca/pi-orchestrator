import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openDurableHost } from "../src/durable/pi-extension.ts";
import { createFauxDurableModels } from "./durable-fixtures.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// keep: #422, um modelo que ignora o cancelamento não pode deixar a conversa ocupada para sempre; o próximo input tem de responder.
test("#422: turno travado que ignora o abort não bloqueia o próximo input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stuck-turn-"));
  try {
    const { faux, models, modelRef } = createFauxDurableModels();
    faux.setResponses([
      // keep: o primeiro turno nunca resolve e ignora o sinal de cancelamento, como o caso real do #422
      () => new Promise<never>(() => undefined),
      fauxAssistantMessage(fauxText("ok-depois-do-abort")),
    ]);
    const tools: never[] = [];
    const host = await openDurableHost({
      dbPath: join(dir, "conv.sqlite"),
      models,
      modelRef,
      cacheRetention: "none",
      tools,
      systemPrompt: "sys",
    });
    try {
      const ac = new AbortController();
      const first = host
        .runRequest({
          kind: "input",
          sessionId: "s",
          requestId: "r-stuck",
          content: "a",
          tools,
          systemPrompt: "sys",
          signal: ac.signal,
        })
        .then(
          () => "resolved",
          () => "rejected",
        );
      for (let i = 0; i < 50 && faux.state.callCount < 1; i++) await sleep(100);
      ac.abort();
      const firstOutcome = await Promise.race([first, sleep(10_000).then(() => "PENDING")]);
      assert.equal(
        firstOutcome,
        "rejected",
        "o abort do usuário precisa encerrar a requisição mesmo com o modelo travado",
      );

      const second = await Promise.race([
        host.runRequest({
          kind: "input",
          sessionId: "s",
          requestId: "r-next",
          content: "b",
          tools,
          systemPrompt: "sys",
        }),
        sleep(10_000).then(() => "PENDING" as const),
      ]);
      assert.notEqual(second, "PENDING", "o próximo input não pode esperar a conversa travada");
      assert.equal(second !== "PENDING" && second.kind, "text");
      assert.equal(second !== "PENDING" && second.kind === "text" && second.text, "ok-depois-do-abort");
    } finally {
      // keep: host.close também espera a conversa travada; o teste limita essa espera com timer
      await Promise.race([host.close(), sleep(3_000)]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
