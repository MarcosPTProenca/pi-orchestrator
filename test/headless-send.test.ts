import { test } from "node:test";
import assert from "node:assert/strict";
import { headlessDoneWorker, receivedMessages } from "./fixtures/headless-worker.ts";

// keep: RED do passo 5: envio a worker headless passa pelo socket do shim, e só quando o último turno é agent_settled.
test("envio a worker headless ocioso (agent_settled) chega pelo socket do shim", async () => {
  const { h, t, close } = await headlessDoneWorker('{"type":"agent_settled"}\n');
  const before = receivedMessages.length;
  try {
    await h.orch.send(t.task_id, "corrija o teste");
    const got = receivedMessages.slice(before);
    assert.equal(got.length, 1, "a mensagem chegou ao socket do shim uma vez");
    assert.equal(got[0].message, "corrija o teste");
  } finally {
    await close();
  }
});

test("envio a worker headless em turno (último evento agent_start) é recusado", async () => {
  const { h, t, close } = await headlessDoneWorker('{"type":"agent_settled"}\n{"type":"agent_start"}\n');
  try {
    await assert.rejects(() => h.orch.send(t.task_id, "corrija"), /não está disponível e ocioso/);
  } finally {
    await close();
  }
});
