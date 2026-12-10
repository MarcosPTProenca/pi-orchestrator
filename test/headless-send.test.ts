import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { headlessDoneWorker } from "./fixtures/headless-worker.ts";

// keep: RED do passo 5: envio a worker headless passa pelo socket do shim, e só quando o último turno é agent_settled.
test("envio a worker headless ocioso (agent_settled) chega pelo socket do shim", async () => {
  const { worker, h, t } = await headlessDoneWorker('{"type":"agent_settled"}\n');
  let received: { id?: string; type?: string; message?: string } | null = null;
  const { createServer } = await import("node:net");
  const server = createServer((c) => {
    c.on("data", (d) => {
      received = JSON.parse(d.toString().split("\n")[0]) as { id?: string; type?: string; message?: string };
      c.write(JSON.stringify({ id: received.id, type: "response", command: "prompt", success: true }) + "\n");
    });
  });
  await new Promise<void>((r) => server.listen(join(t.task_dir, "worker.sock"), () => r()));
  try {
    await h.orch.send(t.task_id, "corrija o teste");
    assert.ok(received, "a mensagem chegou ao socket do shim");
    assert.equal((received as { message?: string }).message, "corrija o teste");
  } finally {
    server.close();
    worker.kill();
  }
});

test("envio a worker headless em turno (último evento agent_start) é recusado", async () => {
  const { worker, h, t } = await headlessDoneWorker('{"type":"agent_settled"}\n{"type":"agent_start"}\n');
  await assert.rejects(() => h.orch.send(t.task_id, "corrija"), /não está disponível e ocioso/);
  worker.kill();
});
