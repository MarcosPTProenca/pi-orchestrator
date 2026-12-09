import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";
import { sendToShim } from "./fixtures/shim-client.ts";
import { headlessLaunchCommand } from "../src/orchestrator/orchestrator.ts";

// keep: E2E com bwrap real do worker headless: o comando é o que o orquestrador monta; o pi dentro do sandbox responde pelo socket e grava o ack.
// keep: pula só se o bwrap não funciona na máquina (ausência do binário); não há fake de bwrap.
const bwrapOk = spawnSync("bwrap", ["--bind", "/", "/", "--", "true"], { stdio: "ignore" }).status === 0;
const root = process.cwd();

test(
  "E2E bwrap: pi dentro do sandbox responde get_state, reconecta e grava o ack",
  { skip: !bwrapOk && "bwrap indisponível" },
  async () => {
    const state = mkdtempSync(join(tmpdir(), "e2e-bw-"));
    const task = join(state, "tasks", "t-e2e");
    mkdirSync(task, { recursive: true });
    const sock = join(task, "worker.sock");
    // keep: o comando vem da mesma função que o orquestrador usa, então uma regressão lá aparece aqui.
    const cmd = headlessLaunchCommand({
      taskId: "t-e2e",
      taskDir: task,
      worktree: task,
      piArgs: ["-e", join(root, "src/worker-ext.ts"), "--mode", "rpc", "--no-session"],
      stateDir: state,
      toolPolicy: "{}",
    });
    const backend = new HeadlessWorkerBackend(false);
    try {
      await backend.launch({ taskId: "t-e2e", taskDir: task, command: cmd, piArgs: [] });
      for (let i = 0; i < 80 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 250));
      const st = JSON.parse(await sendToShim(sock, { id: "g1", type: "get_state" })) as { success: boolean };
      if (st.success !== true) {
        const log = existsSync(join(task, "runner.log"))
          ? readFileSync(join(task, "runner.log"), "utf8")
          : "(sem runner.log)";
        throw new Error(`get_state falhou; runner.log:\n${log.slice(-1500)}`);
      }
      // keep: o cliente desconecta; o pi precisa continuar vivo e responder no mesmo socket.
      const again = JSON.parse(await sendToShim(sock, { id: "g2", type: "get_state" })) as { success: boolean };
      assert.equal(again.success, true, "reconexão no mesmo socket");
      const p = JSON.parse(
        await sendToShim(sock, { id: "p1", type: "prompt", message: "[action_id:act-reg-1] confirme" }),
      ) as {
        success: boolean;
      } & { error?: string; data?: unknown };
      assert.equal(p.success, true, `prompt recusado: ${JSON.stringify(p).slice(0, 400)}`);
      let acks = "";
      for (let i = 0; i < 40 && !acks; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (existsSync(join(task, "acks.json"))) acks = readFileSync(join(task, "acks.json"), "utf8");
      }
      assert.match(acks, /act-reg-1/, "a identidade da tarefa chega ao pi: o ack é gravado na pasta da tarefa");
    } finally {
      await backend.stop("t-e2e");
      rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  },
);
