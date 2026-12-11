import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";
import { isolatePiAgentDir } from "./fixtures/pi-agent-dir.ts";

isolatePiAgentDir("live");

// keep: fim a fim sem bwrap: o backend executa o runner com o comando montado no mesmo formato do orquestrador; um cliente no socket recebe get_state do pi real.
const runner = join(process.cwd(), "src/worker/headless-runner.ts");

function ask(sock: string): Promise<{ success: boolean }> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    let buf = "";
    c.on("connect", () => c.write(JSON.stringify({ id: "live", type: "get_state" }) + "\n"));
    c.on("data", (d) => {
      buf += d.toString("utf8");
      const i = buf.indexOf("\n");
      if (i >= 0) {
        c.end();
        resolve(JSON.parse(buf.slice(0, i)) as { success: boolean });
      }
    });
    c.on("error", reject);
  });
}

test("runner lançado pelo backend sobe o pi e responde no socket da tarefa", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hb-live-"));
  const sock = join(dir, "worker.sock");
  const backend = new HeadlessWorkerBackend(false);
  try {
    const handle = await backend.launch({
      taskId: "t-live",
      taskDir: dir,
      command: ["node", "--import", "tsx", runner, sock, "pi", "--mode", "rpc", "--no-session"],
      piArgs: [],
    });
    assert.equal(typeof handle.pid, "number");
    for (let i = 0; i < 40 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 250));
    const resp = await ask(sock);
    assert.equal(resp.success, true, "o pi real deve responder pelo socket");
  } finally {
    await backend.stop("t-live");
    rmSync(dir, { recursive: true, force: true });
  }
});
