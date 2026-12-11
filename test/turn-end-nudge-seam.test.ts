import { test } from "node:test";
import assert from "node:assert/strict";
import { seedRunningTask, coreWithoutHerdr, tempOrchState } from "./fixtures/running-task.ts";
import { scopeKey } from "../src/shared/lock.ts";
import { Store } from "../src/shared/store.ts";
import { join } from "node:path";

// keep: costura do FactoryCore: o sink é falso; o aviso fica preso (delivery_pending) como se a entrega tivesse falhado.
function setup(): {
  env: ReturnType<typeof tempOrchState>;
  sent: { content: string; opts?: unknown }[];
  core: ReturnType<typeof coreWithoutHerdr>;
} {
  const env = tempOrchState("nudge-seam-");
  seedRunningTask(env.stateDir, env.project, "t-stuck", {
    status: "blocked",
    delivery_pending: "blocked",
    artifacts: [],
  });
  const sent: { content: string; opts?: unknown }[] = [];
  const core = coreWithoutHerdr({
    sendMessage: (m, opts) => void sent.push({ content: m.content, opts }),
    appendEntry: () => undefined,
  });
  (core as unknown as { orch: { setScope: (k: string) => void } }).orch.setScope(scopeKey(env.project));
  return { env, sent, core };
}

// keep: aviso recém-pendente não recebe nudge no primeiro fim de turno.
test("primeiro fim de turno não envia nudge", async () => {
  const { env, sent, core } = setup();
  try {
    await core.onTurnEnd();
    assert.equal(sent.length, 0);
  } finally {
    env.restore();
  }
});

// keep: aviso que sobrevive a um fim de turno inteiro recebe nudge com o id da tarefa.
test("aviso que persiste ao segundo fim de turno recebe nudge", async () => {
  const { env, sent, core } = setup();
  try {
    await core.onTurnEnd();
    await core.onTurnEnd();
    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /t-stuck/);
  } finally {
    env.restore();
  }
});

// keep: decisão do operador: um nudge por aviso. Nudgeado, o aviso é marcado como entregue e não volta a ser cutucado, mesmo com seis fins de turno presos.
test("aviso preso recebe exatamente um nudge em seis fins de turno", async () => {
  const { env, sent, core } = setup();
  try {
    for (let i = 0; i < 6; i++) await core.onTurnEnd();
    assert.equal(sent.length, 1, `esperado 1 nudge por aviso, saíram ${sent.length}`);
  } finally {
    env.restore();
  }
});

// keep: entrada do operador zera o teto e um novo ciclo de nudge volta a sair.
test("entrada do operador zera o teto de nudges", async () => {
  const { env, sent, core } = setup();
  try {
    for (let i = 0; i < 4; i++) await core.onTurnEnd();
    const before = sent.length;
    core.onUserInput();
    // keep: o aviso precisa voltar a ficar preso: o store é reposto no estado pendente.
    new Store(join(env.stateDir, "state.json")).mutate((s) => {
      (s.tasks["t-stuck"] as { delivery_pending: string | null }).delivery_pending = "blocked";
    });
    for (let i = 0; i < 2; i++) await core.onTurnEnd();
    assert.ok(sent.length > before, "depois do operador falar, o nudge volta");
  } finally {
    env.restore();
  }
});
