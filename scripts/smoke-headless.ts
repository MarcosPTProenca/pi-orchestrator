// keep: smoke real do worker headless (pi --mode rpc sob bwrap) com LLM. Não roda em npm test: gasta cota e exige credencial do provider.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HeadlessWorkerBackend } from "../src/orchestrator/headless-worker-backend.ts";
import { makeToolPolicy } from "../src/shared/worker-tools.ts";

const MODEL = process.env.SMOKE_MODEL ?? "openai-codex/gpt-6-luna";
const TIMEOUT_MS = 180_000;

async function main(): Promise<void> {
  const stateDir = mkdtempSync(join(tmpdir(), "smoke-headless-"));
  const taskId = "t-smoke";
  const taskDir = join(stateDir, "tasks", taskId);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "brief.md"), "Palavra secreta: ABACAXI-7. Quando perguntarem, responda só com ela.\n");
  const policy = makeToolPolicy("report", []);
  const backend = new HeadlessWorkerBackend();
  const handle = await backend.open({
    cwd: taskDir,
    label: "smoke",
    projected: false,
    workspaceId: "smoke",
    taskId,
    taskDir,
    stateDir,
    piArgs: ["-e", resolve("src/worker/worker-ext.ts"), "--no-session", "--model", MODEL, "--no-mcp"],
    env: {
      PI_ORCH_ROLE: "worker",
      PI_ORCH_TASK_ID: taskId,
      PI_ORCH_TASK_DIR: taskDir,
      PI_ORCH_STATE_DIR: stateDir,
      PI_ORCH_TOOL_POLICY: JSON.stringify(policy),
    },
  });
  const message = `[action_id:act-smoke-1] Leia o brief em ${taskDir}/brief.md com a ferramenta read e siga a tarefa.`;
  const answer = await backend.command(handle, { type: "prompt", message });
  console.log("prompt aceito:", answer.success, answer.error ?? "");
  const acks = join(taskDir, "acks.json");
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline && !existsSync(acks)) await new Promise((r) => setTimeout(r, 1000));
  await backend.close(handle);
  if (!existsSync(acks)) throw new Error("acks.json não foi gravado: o worker não recebeu o prompt");
  console.log("acks:", readFileSync(acks, "utf8").trim());
  console.log("smoke headless OK, state:", stateDir);
}

main().catch((err: unknown) => {
  console.error("smoke headless FALHOU:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
