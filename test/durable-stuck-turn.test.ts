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

// keep: #422, reabrir o host com um turno pendente de um processo morto não pode bloquear o startup.
test("#422: reabrir o host com turno pendente não bloqueia o startup e o próximo input responde", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stuck-restart-"));
  const dbPath = join(dir, "conv.sqlite");
  try {
    const first = createFauxDurableModels();
    first.faux.setResponses([() => new Promise<never>(() => undefined)]);
    const hostA = await openDurableHost({
      dbPath,
      models: first.models,
      modelRef: first.modelRef,
      cacheRetention: "none",
      tools: [],
      systemPrompt: "sys",
    });
    void hostA
      .runRequest({ kind: "input", sessionId: "s", requestId: "r-old", content: "a", tools: [], systemPrompt: "sys" })
      .catch(() => undefined);
    for (let i = 0; i < 50 && first.faux.state.callCount < 1; i++) await sleep(100);
    // keep: simula a morte do processo; hostA nunca é fechado e o turno fica pendente no storage

    const second = createFauxDurableModels();
    // keep: o turno pendente do processo morto não chega ao modelo na recuperação; o modelo de B só responde ao próximo input
    second.faux.setResponses([fauxAssistantMessage(fauxText("depois-do-restart"))]);
    const hostB = await Promise.race([
      openDurableHost({
        dbPath,
        models: second.models,
        modelRef: second.modelRef,
        cacheRetention: "none",
        tools: [],
        systemPrompt: "sys",
        recoveryTimeoutMs: 500,
      }),
      sleep(10_000).then(() => "PENDING" as const),
    ]);
    assert.notEqual(hostB, "PENDING", "openDurableHost não pode esperar o turno travado do processo anterior");
    if (hostB === "PENDING") return;
    try {
      const res = await Promise.race([
        hostB.runRequest({
          kind: "input",
          sessionId: "s",
          requestId: "r-new",
          content: "b",
          tools: [],
          systemPrompt: "sys",
        }),
        sleep(10_000).then(() => "PENDING" as const),
      ]);
      assert.notEqual(res, "PENDING", "o próximo input após o restart não pode esperar a conversa travada");
      assert.ok(res !== "PENDING" && res.kind === "text" && res.text === "depois-do-restart");
    } finally {
      await Promise.race([hostB.close(), sleep(3_000)]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// keep: #422, host.close não pode esperar uma conversa travada para sempre.
test("#422: host.close termina mesmo com conversa travada", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stuck-close-"));
  try {
    const { faux, models, modelRef } = createFauxDurableModels();
    faux.setResponses([() => new Promise<never>(() => undefined)]);
    const host = await openDurableHost({
      dbPath: join(dir, "conv.sqlite"),
      models,
      modelRef,
      cacheRetention: "none",
      tools: [],
      systemPrompt: "sys",
      recoveryTimeoutMs: 500,
    });
    void host
      .runRequest({ kind: "input", sessionId: "s", requestId: "r-close", content: "a", tools: [], systemPrompt: "sys" })
      .catch(() => undefined);
    for (let i = 0; i < 50 && faux.state.callCount < 1; i++) await sleep(100);
    const closed = await Promise.race([host.close().then(() => "closed"), sleep(10_000).then(() => "PENDING")]);
    assert.equal(closed, "closed", "host.close não pode esperar a conversa travada");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
