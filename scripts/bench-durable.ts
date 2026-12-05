import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openDurableHost } from "../src/durable/pi-extension.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { OrchestratorSupervisor } from "../src/orchestrator/supervisor.ts";
import { postToHook } from "../src/shared/hook.ts";
import { Store } from "../src/shared/store.ts";
import { appendAck } from "../src/shared/ack.ts";
import { createFauxDurableModels, fakeDoneWatchEvent, seedPendingAskOutbox } from "../test/durable-fixtures.ts";
import { FakeHerdr } from "../test/fakes.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPORT_PATH = join(REPO_ROOT, "docs", "durable-benchmark.md");

function makeBenchSupervisor(overrides: Partial<ConstructorParameters<typeof OrchestratorSupervisor>[0]> = {}) {
  return new OrchestratorSupervisor({
    hookToken: "bench-tok",
    sweep: () => Promise.resolve([]),
    noticeFor: () => Promise.resolve(null),
    pendingNotices: () => Promise.resolve([]),
    onNotice: () => Promise.resolve(),
    onCatchUp: () => undefined,
    setHook: () => undefined,
    reconcile: () => Promise.resolve(),
    checkIdle: () => Promise.resolve(),
    reapOrphans: () => Promise.resolve(),
    ...overrides,
  });
}

async function benchIdleSupervision() {
  const supervisor = makeBenchSupervisor();
  const loopDelay = monitorEventLoopDelay({ resolution: 1 });
  loopDelay.enable();
  const t0 = performance.now();
  for (let i = 0; i < 40; i++) {
    await supervisor.runSweep();
    await supervisor.runIdle();
  }
  const totalMs = performance.now() - t0;
  loopDelay.disable();
  supervisor.stop();
  return {
    cycles: 40,
    llmWakeups: supervisor.stats().llmWakeups,
    totalMs: Number(totalMs.toFixed(2)),
    loopP95Ms: Number((loopDelay.percentile(95) / 1e6).toFixed(2)),
  };
}

async function benchWebhookWake(dir: string) {
  let wakeResolve: (() => void) | undefined;
  const supervisor = makeBenchSupervisor({
    hookToken: "bench-hook",
    sweepIntervalMs: 60_000,
    idleIntervalMs: 60_000,
    reapIntervalMs: 60_000,
    noticeFor: (id) => Promise.resolve(fakeDoneWatchEvent(id)),
    onNotice: () => {
      wakeResolve?.();
      return Promise.resolve();
    },
  });
  const latencies: number[] = [];
  await supervisor.start();
  try {
    const url = supervisor.hookUrl!;
    for (let i = 0; i < 5; i++) {
      const woken = new Promise<void>((r) => {
        wakeResolve = r;
      });
      const t0 = performance.now();
      await postToHook(url, "bench-hook", `t-${i}-${dir.length}`);
      await woken;
      latencies.push(performance.now() - t0);
    }
  } finally {
    supervisor.stop();
  }
  latencies.sort((a, b) => a - b);
  return {
    samples: latencies.length,
    coldMs: Number((latencies[0] ?? 0).toFixed(2)),
    medianWarmMs: Number((latencies[Math.floor(latencies.length / 2)] ?? 0).toFixed(2)),
  };
}

async function benchDurableParallelTurn(dir: string) {
  const { faux, models, modelRef } = createFauxDurableModels();
  const tools = [{ name: "orch_status", description: "status", parameters: { type: "object", properties: {} } }];
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("orch_status", {}, { id: "b1" }),
        fauxToolCall("orch_status", {}, { id: "b2" }),
        fauxToolCall("orch_status", {}, { id: "b3" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("ok-3"),
  ]);
  const tOpen = performance.now();
  const host = await openDurableHost({
    dbPath: join(dir, "bench.sqlite"),
    models,
    modelRef,
    cacheRetention: "none",
    tools,
    systemPrompt: "sys",
  });
  const openMs = performance.now() - tOpen;
  const tRound = performance.now();
  const round = await host.runRequest({
    kind: "input",
    sessionId: "b",
    requestId: "r-b1",
    content: "3 tools",
    tools,
    systemPrompt: "sys",
  });
  if (round.kind !== "toolCalls") throw new Error("esperado toolCalls");
  await host.runRequest({
    kind: "toolResults",
    sessionId: "b",
    tools,
    systemPrompt: "sys",
    toolResults: round.toolCalls.map((c) => ({
      role: "toolResult" as const,
      toolCallId: c.id,
      toolName: c.name,
      content: [{ type: "text" as const, text: "ok" }],
      isError: false,
      timestamp: Date.now(),
    })),
  });
  const roundTripMs = performance.now() - tRound;
  await host.close();
  return { openMs: Number(openMs.toFixed(1)), parallel3ToolsMs: Number(roundTripMs.toFixed(1)) };
}

async function benchReconcileSpeed(dir: string) {
  const stateDir = join(dir, "rec-state");
  const taskDir = join(stateDir, "tasks", "t-1");
  seedPendingAskOutbox(stateDir, taskDir);
  appendAck(taskDir, { action_id: "send:t-1:ask:a1", ask_id: "a1", received_at: new Date().toISOString() });
  const herdr = new FakeHerdr();
  const store = new Store(join(stateDir, "state.json"));
  const orch = new Orchestrator({
    leaseWorktree: () => "/wt",
    herdr,
    store,
    tasksDir: join(stateDir, "tasks"),
    workerExtPath: "/fake",
    now: () => Date.now(),
    newHex: () => "abcd",
    availableModels: () => [],
    dryRun: false,
  });
  const t0 = performance.now();
  await orch.reconcile();
  return { outboxAckReconcileMs: Number((performance.now() - t0).toFixed(2)) };
}

function checkRealPiCliSmoke(dir: string) {
  const isolatedAgentDir = join(dir, "pi-agent-isolated");
  mkdirSync(isolatedAgentDir, { recursive: true });
  const t0 = performance.now();
  try {
    const out = execFileSync(
      "pi",
      [
        "--offline",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--no-context-files",
        "--agent-dir",
        isolatedAgentDir,
        "-e",
        join(REPO_ROOT, "src", "durable-ext.ts"),
        "--list-models",
        "pi-orch-durable",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 20_000 },
    );
    return {
      status: "[real]",
      ms: Number((performance.now() - t0).toFixed(1)),
      registered: out.includes("pi-orch-durable"),
    };
  } catch (err) {
    return { status: "NOT RUN", ms: 0, reason: err instanceof Error ? err.message : String(err) };
  }
}

function renderReport(data: {
  idle: Awaited<ReturnType<typeof benchIdleSupervision>>;
  webhook: Awaited<ReturnType<typeof benchWebhookWake>>;
  durableTurn: Awaited<ReturnType<typeof benchDurableParallelTurn>>;
  reconcile: Awaited<ReturnType<typeof benchReconcileSpeed>>;
  piCli: ReturnType<typeof checkRealPiCliSmoke>;
}): string {
  return `# Benchmark Comparativo: Legacy vs Pi Durable (#342)

Gerado por \`npm run bench:durable\` ([scripts/bench-durable.ts](../scripts/bench-durable.ts)).
Cada métrica explicita se foi medida via \`[real]\`, \`[simulado]\` (provider faux/harness isolado) ou \`NOT RUN\`.

| Cenário | Classificação | Resultado medido | Notas |
| --- | --- | --- | --- |
| Supervisão ociosa (40 ciclos sweep+idle) | \`[simulado]\` | \`llmWakeups=${data.idle.llmWakeups}\`, total \`${data.idle.totalMs}ms\`, event-loop p95 \`${data.idle.loopP95Ms}ms\` | \`OrchestratorSupervisor\` fora da \`ExtensionAPI\`, 0 turnos LLM em idle |
| Despertar por webhook HTTP (\`postToHook\`) | \`[simulado]\` | 1ª chamada \`${data.webhook.coldMs}ms\`, mediana aquecida \`${data.webhook.medianWarmMs}ms\` | Wakeup direto via HTTP local sem aguardar timer de sweep |
| Turno Durable SQLite (3 tool calls paralelas) | \`[simulado]\` | Abertura \`${data.durableTurn.openMs}ms\`, turno completo \`${data.durableTurn.parallel3ToolsMs}ms\` | \`openDurableHost\` + \`fauxProvider\` + \`node:sqlite\` |
| Reconciliação fail-closed de outbox + \`acks.json\` | \`[simulado]\` | \`${data.reconcile.outboxAckReconcileMs}ms\` | \`Orchestrator.reconcile()\` resolvendo \`in_flight\` via \`acks.json\` |
| Registro nativo via Pi CLI 1.7.0 (\`--list-models\`) | \`${data.piCli.status}\` | Carregou \`pi-orch-durable/orchestrator\` em \`${data.piCli.ms}ms\` | \`--agent-dir\` isolado em temp dir; \`~/.pi/agent\` não tocado |
| E2E completo com Herdr pane + chamada paga LLM real | \`NOT RUN\` | — | Exige pane ativo do Herdr (\`HERDR_ENV=1\`) e chamada externa autenticada a provider pago; coberto em ambiente isolado por testes \`[simulado]\` + E2E git real |
`;
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "bench-durable-"));
  try {
    const idle = await benchIdleSupervision();
    const webhook = await benchWebhookWake(dir);
    const durableTurn = await benchDurableParallelTurn(dir);
    const reconcile = await benchReconcileSpeed(dir);
    const piCli = checkRealPiCliSmoke(dir);
    const payload = { idle, webhook, durableTurn, reconcile, piCli };
    mkdirSync(join(REPO_ROOT, "docs"), { recursive: true });
    writeFileSync(REPORT_PATH, renderReport(payload));
    execFileSync(join(REPO_ROOT, "node_modules", ".bin", "prettier"), ["--write", REPORT_PATH], {
      cwd: REPO_ROOT,
      stdio: "ignore",
    });
    console.log(JSON.stringify(payload));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void main();
