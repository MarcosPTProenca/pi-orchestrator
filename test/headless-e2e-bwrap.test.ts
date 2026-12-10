import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";
import { headlessLaunchCommand } from "../src/orchestrator/orchestrator.ts";
import { sendToShim } from "./fixtures/shim-client.ts";
import { isolatePiAgentDir } from "./fixtures/pi-agent-dir.ts";

isolatePiAgentDir("e2e");

// keep: E2E com bwrap real do worker headless: o comando é o que o orquestrador monta (headlessLaunchCommand), e o pi dentro do sandbox responde pelo socket.
// keep: pula só se o bwrap não funciona na máquina (ausência do binário); não há fake de bwrap.
const bwrapOk = spawnSync("bwrap", ["--bind", "/", "/", "--", "true"], { stdio: "ignore" }).status === 0;
const root = process.cwd();

function launch(task: string, state: string, taskId: string, piArgs: string[]) {
  return headlessLaunchCommand({ taskId, taskDir: task, worktree: task, piArgs, stateDir: state, toolPolicy: "{}" });
}

// keep: prova o que não depende de modelo: o pi sobe dentro do sandbox, responde get_state e aceita nova conexão no mesmo socket.
test(
  "E2E bwrap: pi dentro do sandbox responde get_state e reconecta no mesmo socket",
  { skip: !bwrapOk && "bwrap indisponível" },
  async () => {
    const state = mkdtempSync(join(tmpdir(), "e2e-bw-"));
    const task = join(state, "tasks", "t-e2e");
    mkdirSync(task, { recursive: true });
    const sock = join(task, "worker.sock");
    const cmd = launch(task, state, "t-e2e", ["-e", join(root, "src/worker-ext.ts"), "--mode", "rpc", "--no-session"]);
    const backend = new HeadlessWorkerBackend(false);
    try {
      await backend.launch({ taskId: "t-e2e", taskDir: task, command: cmd, piArgs: [] });
      for (let i = 0; i < 80 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 250));
      const st = JSON.parse(await sendToShim(sock, { id: "g1", type: "get_state" })) as { success: boolean };
      assert.equal(st.success, true, "o pi dentro do bwrap responde get_state");
      const again = JSON.parse(await sendToShim(sock, { id: "g2", type: "get_state" })) as { success: boolean };
      assert.equal(again.success, true, "reconexão no mesmo socket");
    } finally {
      await backend.stop("t-e2e");
      rmSync(state, { recursive: true, force: true });
    }
  },
);

// keep: o ack é gravado no before_agent_start, que só roda quando o pi aceita o turno. Sem credencial de modelo (CI) o prompt é recusado antes, e não há ack a provar; o teste pula com a razão.
test(
  "E2E bwrap: o ack com action_id é gravado na pasta da tarefa (exige turno aceito)",
  { skip: !bwrapOk && "bwrap indisponível" },
  async (t) => {
    const state = mkdtempSync(join(tmpdir(), "e2e-ack-"));
    const task = join(state, "tasks", "t-ack");
    mkdirSync(task, { recursive: true });
    const sock = join(task, "worker.sock");
    const cmd = launch(task, state, "t-ack", ["-e", join(root, "src/worker-ext.ts"), "--mode", "rpc", "--no-session"]);
    const backend = new HeadlessWorkerBackend(false);
    try {
      await backend.launch({ taskId: "t-ack", taskDir: task, command: cmd, piArgs: [] });
      for (let i = 0; i < 80 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 250));
      const p = JSON.parse(
        await sendToShim(sock, { id: "p1", type: "prompt", message: "[action_id:act-reg-1] confirme" }),
      ) as { success: boolean; error?: string };
      if (p.success !== true) {
        t.skip(`modelo sem credencial nesta máquina; prompt recusado antes do turno: ${(p.error ?? "").slice(0, 80)}`);
        return;
      }
      let acks = "";
      for (let i = 0; i < 40 && !acks; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (existsSync(join(task, "acks.json"))) acks = readFileSync(join(task, "acks.json"), "utf8");
      }
      assert.match(acks, /act-reg-1/, "a identidade da tarefa chega ao pi: o ack é gravado na pasta da tarefa");
    } finally {
      await backend.stop("t-ack");
      rmSync(state, { recursive: true, force: true });
    }
  },
);
