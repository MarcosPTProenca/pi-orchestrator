import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { withTurnTimeout } from "../src/durable/native-provider.ts";
import { Store } from "../src/shared/store.ts";
import {
  recordTurnTimeoutNotice,
  openNotices,
  resolveNotice,
  resolveTurnTimeoutNotices,
} from "../src/shared/notices.ts";
import { makeHarness } from "./fakes.ts";

// keep: #383, o limite do turno do modelo precisa avisar o operador: o erro não pode ficar só no provider.
test("#383: o limite de turno chama o aviso com a mensagem do erro", async () => {
  const seen: string[] = [];
  const run = withTurnTimeout(
    () => new Promise<never>(() => undefined),
    20,
    (err) => seen.push(err.message),
  );
  await assert.rejects(
    run({ kind: "input", sessionId: "s", requestId: "r", content: "a", tools: [], systemPrompt: "" } as never),
  );
  assert.deepEqual(seen, ["Turno do modelo sem resposta após 20 ms"]);
});

// keep: #383, o aviso fica no estado do orquestrador até o operador resolver; não some com o processo.
test("#383: aviso de turno aparece na inbox e no chat, e só sai quando resolvido", async () => {
  const h = makeHarness({});
  const store = new Store(join(h.stateDir, "state.json"));
  recordTurnTimeoutNotice(store, {
    id: "turn-1",
    message: "Turno do modelo sem resposta após 600000 ms",
    now: h.clock.ms,
  });
  recordTurnTimeoutNotice(store, { id: "turn-1", message: "outra mensagem", now: h.clock.ms });
  assert.equal(openNotices(store.load()).length, 1, "o mesmo id não duplica o aviso");

  const inbox = await h.orch.inboxPage({ consume: true });
  const item = inbox.items.find((e) => e.kind === "notice");
  assert.ok(item, "a inbox mostra o aviso");
  assert.equal(item.event_id, "turn-1");
  assert.match(item.error ?? "", /sem resposta após 600000 ms/);

  const chat = await h.orch.pendingNotices();
  assert.ok(
    chat.some((e) => e.kind === "notice" && e.event_id === "turn-1"),
    "o chat recebe o aviso",
  );
  h.orch.markEventDelivered(item);
  const chatAgain = await h.orch.pendingNotices();
  assert.ok(!chatAgain.some((e) => e.kind === "notice"), "entregue ao chat, não repete");

  const stillInbox = await h.orch.inboxPage({ consume: true });
  assert.ok(
    stillInbox.items.some((e) => e.kind === "notice"),
    "continua na inbox até resolver",
  );

  resolveNotice(store, "turn-1", h.clock.ms);
  const afterResolve = await h.orch.inboxPage({ consume: true });
  assert.ok(!afterResolve.items.some((e) => e.kind === "notice"), "resolvido sai da inbox");
});

// keep: #383, o aviso de turno é informativo: some sozinho quando o orquestrador volta a responder, sem ação do operador.
test("#383: aviso de turno some da inbox quando um turno posterior responde", async () => {
  const h = makeHarness({});
  const store = new Store(join(h.stateDir, "state.json"));
  recordTurnTimeoutNotice(store, {
    id: "turn-timeout-1",
    message: "Turno do modelo sem resposta após 600000 ms",
    now: h.clock.ms,
  });
  assert.ok(
    (await h.orch.inboxPage({ consume: true })).items.some((e) => e.kind === "notice"),
    "aberto antes da resposta",
  );

  resolveTurnTimeoutNotices(store, h.clock.ms);
  assert.ok(
    !(await h.orch.inboxPage({ consume: true })).items.some((e) => e.kind === "notice"),
    "resolvido sozinho após resposta",
  );
  assert.equal(openNotices(store.load()).length, 0);
});
