import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcessGroup } from "./harness-process.ts";
import {
  addNewUsage,
  entriesToMessages,
  newUsage,
  orchestratorUsage,
  summarizeTurns,
  type Usage,
  type UsageState,
} from "../src/shared/usage.ts";

// keep: o pi roda em grupo próprio; no prazo mata o grupo, senão o claude filho fica órfão.
async function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
): Promise<void> {
  const r = await runProcessGroup(cmd, args, opts);
  if (r.code === 0) return;
  throw Object.assign(new Error(r.stderr.slice(0, 300) || `exit ${r.code}`), { code: r.code, stderr: r.stderr });
}
const keep = process.argv.includes("--keep");
const real = process.argv.includes("--real");
const realExtIdx = process.argv.indexOf("--real-ext");
const realExt = realExtIdx > 0 ? resolve(process.argv[realExtIdx + 1]) : null;
if (real && !realExt) throw new Error("--real exige --real-ext <caminho da extensão claude-bridge>");
const IDLE_MS = 10_000;
const jsonOutIdx = process.argv.indexOf("--json-out");
const jsonOut = jsonOutIdx > 0 ? resolve(process.argv[jsonOutIdx + 1]) : null;

function fakeLlm(): Server {
  let n = 0;
  return createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      n++;
      const id = `chatcmpl-sim-${n}`;
      const sse = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
      const base = { id, object: "chat.completion.chunk", created: 0, model: "fake-model" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }),
      );
      res.write(
        sse({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 7,
            total_tokens: 127,
            prompt_tokens_details: { cached_tokens: 100 },
          },
        }),
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
}

interface AssistantRow {
  responseId?: string;
  timestamp?: number;
  provider?: string;
  model?: string;
  durationMs?: number;
  stopReason?: string;
  usage: Usage;
}

type AssistantMessage = {
  role?: string;
  responseId?: string;
  timestamp?: number;
  provider?: string;
  model?: string;
  durationMs?: number;
  stopReason?: string;
  usage?: Record<string, number>;
};

export function rowOf(m: AssistantMessage, u: Record<string, number>): AssistantRow {
  return {
    responseId: m.responseId,
    timestamp: m.timestamp,
    provider: m.provider,
    model: m.model,
    durationMs: m.durationMs,
    stopReason: m.stopReason,
    usage: {
      ...newUsage(),
      input: u.input ?? 0,
      output: u.output ?? 0,
      cacheRead: u.cacheRead ?? 0,
      cacheWrite: u.cacheWrite ?? 0,
      totalTokens: u.totalTokens ?? 0,
    },
  };
}

export function rowFromLine(line: string): AssistantRow | null {
  if (!line.trim()) return null;
  const e = JSON.parse(line) as { type?: string; message?: AssistantMessage };
  const m = e.message;
  if (e.type !== "message" || m?.role !== "assistant" || !m.usage) return null;
  return rowOf(m, m.usage);
}

function readAssistants(file: string): AssistantRow[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .map(rowFromLine)
    .filter((r): r is AssistantRow => r !== null);
}

const sum = (rows: AssistantRow[]) =>
  rows.reduce(
    (t, r) => ({
      input: t.input + r.usage.input,
      output: t.output + r.usage.output,
      cacheRead: t.cacheRead + r.usage.cacheRead,
      cacheWrite: t.cacheWrite + r.usage.cacheWrite,
      totalTokens: t.totalTokens + r.usage.totalTokens,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  );

interface PiResult {
  exit: number;
  ms: number;
  stderr?: string;
}

type PiFn = (args: string[], extraEnv?: Record<string, string>, production?: boolean) => Promise<PiResult>;

const HARNESS_FLAGS = [
  "-ne",
  "--no-context-files",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-tools",
  "--offline",
];

function modelArgs(): string[] {
  return real
    ? ["-e", realExt as string, "--provider", "claude-bridge", "--model", "claude-haiku-5-5"]
    : ["--provider", "fakellm", "--model", "fake-model"];
}

function piEnv(agentDir: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...(real ? {} : { PI_CODING_AGENT_DIR: agentDir }), ...extra };
}

function failureOf(err: unknown, ms: number): PiResult {
  const e = err as { code?: number; stderr?: string };
  return { exit: e.code ?? -1, ms, stderr: (e.stderr ?? "").slice(0, 300) };
}

function makePi(root: { cwd: string; sessionDir: string; agentDir: string }): PiFn {
  // keep: lançamento igual ao do orquestrador; --no-tools tira read/bash/orch_report e o modelo emite marcação de ferramenta como texto.
  return async (args, extraEnv = {}, production = false) => {
    const started = Date.now();
    const base = [...(production ? [] : HARNESS_FLAGS), "--session-dir", root.sessionDir, ...modelArgs()];
    try {
      await run("pi", [...base, ...args], { cwd: root.cwd, timeout: 180_000, env: piEnv(root.agentDir, extraEnv) });
      return { exit: 0, ms: Date.now() - started };
    } catch (err) {
      return failureOf(err, Date.now() - started);
    }
  };
}

function writeModels(agentDir: string, port: number): void {
  const model = {
    id: "fake-model",
    contextWindow: 100000,
    maxTokens: 4000,
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
  };
  const provider = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    api: "openai-completions",
    apiKey: "fake",
    models: [model],
  };
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fakellm: provider } }));
}

async function startServer(): Promise<{ server: Server; port: number }> {
  const server = fakeLlm();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  return { server, port: (server.address() as { port: number }).port };
}

interface Ctx {
  pi: PiFn;
  sessionDir: string;
  steps: Record<string, unknown>[];
}

const jsonlFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".jsonl"));

async function logStep(ctx: Ctx, label: string, args: string[], env: Record<string, string> = {}): Promise<void> {
  ctx.steps.push({ step: label, ...(await ctx.pi(args, env)) });
}

async function runSessionA(ctx: Ctx): Promise<string> {
  await logStep(ctx, "A1 status (sessão nova)", ["-p", "status?"]);
  const fileA = jsonlFiles(ctx.sessionDir)[0];
  if (!fileA) throw new Error(`sessão A não foi criada: ${JSON.stringify(ctx.steps)}`);
  const pathA = join(ctx.sessionDir, fileA);
  await logStep(ctx, "A2 continuação (processo novo)", ["--session", pathA, "-p", "continua"]);
  const [r1, r2] = await Promise.all([
    ctx.pi(["--session", pathA, "-p", "conclusão 1"]),
    ctx.pi(["--session", pathA, "-p", "conclusão 2"]),
  ]);
  ctx.steps.push({ step: "A3a rajada (concorrente)", ...r1 }, { step: "A3b rajada (concorrente)", ...r2 });
  return pathA;
}

async function runFork(ctx: Ctx, pathA: string): Promise<void> {
  await logStep(ctx, "B1 fork de A", ["--fork", pathA, "-p", "ramo B"]);
  const forks = jsonlFiles(ctx.sessionDir).filter((f) => join(ctx.sessionDir, f) !== pathA);
  const newest = forks.sort(
    (a, b) => statSync(join(ctx.sessionDir, b)).mtimeMs - statSync(join(ctx.sessionDir, a)).mtimeMs,
  )[0];
  if (newest)
    await logStep(ctx, "B2 reinício no fork", ["--session", join(ctx.sessionDir, newest), "-p", "após reinício"]);
}

async function runIdle(ctx: Ctx): Promise<Record<string, unknown>> {
  const before = new Set(jsonlFiles(ctx.sessionDir));
  await logStep(ctx, "D1 sessão ociosa: início", ["-p", "status?"]);
  const fileD = jsonlFiles(ctx.sessionDir).find((f) => !before.has(f));
  if (!fileD) throw new Error("sessão ociosa não foi criada");
  const pathD = join(ctx.sessionDir, fileD);
  const turnsBeforeIdle = readAssistants(pathD).length;
  await new Promise((ok) => setTimeout(ok, IDLE_MS));
  const turnsAfterIdle = readAssistants(pathD).length;
  await logStep(ctx, "D2 retomada após ociosa", ["--session", pathD, "-p", "após ociosa"]);
  return {
    kind: "sessão em disco sem processo Pi ativo",
    idle_ms: IDLE_MS,
    assistant_turns_before_idle: turnsBeforeIdle,
    turns_added_while_idle: turnsAfterIdle - turnsBeforeIdle,
    assistant_turns_after_resume: readAssistants(pathD).length,
  };
}

async function runDelegation(ctx: Ctx, root: string): Promise<Record<string, unknown>> {
  const taskDir = join(root, "task");
  mkdirSync(taskDir);
  writeFileSync(join(taskDir, "brief.md"), "# Tarefa\nResponda com a palavra ok.\n");
  const workerExt = fileURLToPath(new URL("../src/worker/worker-ext.ts", import.meta.url));
  // keep: mesma mensagem de lançamento do orquestrador (src/shared/launch.ts, modo report).
  const launch = `Leia o brief em ${join(taskDir, "brief.md")} com a ferramenta read e execute a tarefa que ele descreve. Ao terminar, chame orch_report.`;
  const delegationRun = await ctx.pi(
    ["-e", workerExt, "-p", launch],
    { PI_ORCH_ROLE: "worker", PI_ORCH_TASK_ID: "t-baseline", PI_ORCH_TASK_DIR: taskDir },
    true,
  );
  ctx.steps.push({ step: "C1 delegação (worker)", ...delegationRun });
  return workerFields(taskDir);
}

export function workerFields(taskDir: string): Record<string, unknown> {
  const workerUsage = readJsonIfExists<UsageState>(join(taskDir, "usage.json"));
  const workerReport = readJsonIfExists<{ status?: string; source?: string }>(join(taskDir, "report.json"));
  return {
    usage_json_written: workerUsage !== null,
    report_status: workerReport?.status ?? null,
    report_source: workerReport?.source ?? (workerReport ? "orch_report" : null),
    ...summarizeTurns(workerUsage?.turns ?? []),
  };
}

function readJsonIfExists<T>(file: string): T | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null;
}

async function runOrchestrator(ctx: Ctx, root: string): Promise<ReturnType<typeof orchestratorUsage>> {
  const orchStateDir = join(root, "orch-state");
  mkdirSync(orchStateDir);
  const orchExt = fileURLToPath(new URL("../src/orchestrator/extension.ts", import.meta.url));
  const orchEnv = { PI_ORCH_DRY_RUN: "1", PI_ORCH_STATE_DIR: orchStateDir };
  const before = new Set(jsonlFiles(ctx.sessionDir));
  await logStep(ctx, "E1 orquestrador: consulta", ["-e", orchExt, "-p", "status?"], orchEnv);
  const fileE = jsonlFiles(ctx.sessionDir).find((f) => !before.has(f));
  if (!fileE) throw new Error("sessão do orquestrador não foi criada");
  const pathE = join(ctx.sessionDir, fileE);
  await logStep(ctx, "E2 orquestrador: continuação", ["-e", orchExt, "--session", pathE, "-p", "continua"], orchEnv);
  return orchestratorUsage(entriesOf(pathE));
}

function entriesOf(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as unknown);
}

export function dedupe(perFile: { rows: AssistantRow[] }[]): {
  naive: AssistantRow[];
  uniq: Map<string, AssistantRow>;
} {
  const naive = perFile.flatMap((pf) => pf.rows);
  const uniq = new Map<string, AssistantRow>();
  for (const r of naive) uniq.set(r.responseId ?? `t:${r.timestamp}`, r);
  return { naive, uniq };
}

function aggregate(sessionDir: string, files: string[]) {
  const perFile = files.map((f) => ({ file: f, rows: readAssistants(join(sessionDir, f)) }));
  let state: UsageState = { total: newUsage(), counted: [], turns: [] };
  for (const pf of perFile) {
    const entries = entriesOf(join(sessionDir, pf.file));
    state = addNewUsage(state.total, entriesToMessages(entries), state.counted, state.turns ?? []);
  }
  return { perFile, state, ...dedupe(perFile) };
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pi-orch-usage-"));
  const dirs = { agentDir: join(root, "agent"), sessionDir: join(root, "sessions"), cwd: join(root, "work") };
  mkdirSync(dirs.agentDir);
  mkdirSync(dirs.sessionDir);
  mkdirSync(dirs.cwd);
  const { server, port } = await startServer();
  writeModels(dirs.agentDir, port);
  const ctx: Ctx = { pi: makePi(dirs), sessionDir: dirs.sessionDir, steps: [] };

  const pathA = await runSessionA(ctx);
  await runFork(ctx, pathA);
  const idle = await runIdle(ctx);
  const delegation = await runDelegation(ctx, root);
  const orchestrator = await runOrchestrator(ctx, root);
  server.close();

  const { perFile, state, naive, uniq } = aggregate(dirs.sessionDir, jsonlFiles(dirs.sessionDir));
  const result = {
    steps: ctx.steps,
    sessions: perFile.map((pf) => ({ file: pf.file, assistantTurns: pf.rows.length })),
    assistantEntriesAcrossFiles: naive.length,
    uniqueResponses: uniq.size,
    naiveSum: sum(naive),
    deduped: {
      input: state.total.input,
      output: state.total.output,
      cacheRead: state.total.cacheRead,
      cacheWrite: state.total.cacheWrite,
      totalTokens: state.total.totalTokens,
    },
    groundTruthSum: sum([...uniq.values()]),
    cacheHitRatio: state.total.cacheRead / (state.total.input + state.total.cacheRead + state.total.cacheWrite),
    costFromProvider: state.total.costFromProvider,
    kind: real
      ? "real Pi processes + real provider (claude-bridge/claude-haiku-5-5)"
      : "real Pi processes + simulated LLM (local HTTP); not a provider call",
    turns: summarizeTurns(state.turns ?? []),
    idle,
    delegation,
    orchestrator,
  };
  const text = JSON.stringify(result, null, 2);
  console.log(text);
  if (jsonOut) writeFileSync(jsonOut, text + "\n");
  if (keep) console.error(`sandbox mantido em ${root}`);
  else rmSync(root, { recursive: true, force: true });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
