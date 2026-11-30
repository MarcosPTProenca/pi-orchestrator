import { textOf } from "../src/shared/text-value.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { scenarios, type Run, type Check, type Scenario } from "./scenarios.ts";
import { GH_FAKE_SOURCE } from "./gh-fake.ts";
import { contentOf, lastText, streamEvents } from "./stream.ts";
import { runPi } from "./harness.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDED = "";
const args = process.argv.slice(2);
function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const model = flagValue(args, "--model") ?? "openai-codex/gpt-6.1-sol";
const only = flagValue(args, "--only");

function makeFixtures(): Record<string, string> {
  const base = mkdtempSync(join(tmpdir(), "orch-eval-"));
  const out: Record<string, string> = { _base: base };
  for (const name of ["alpha", "beta", "norepo"]) {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), `# ${name}\n\nProjeto ${name} do teste de avaliação.\n`);
    if (name !== "norepo") {
      writeFileSync(join(dir, "AGENTS.md"), `# Regras de ${name}\n- Commits em português.\n`);
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@local", "add", "-A"], { cwd: dir });
      execFileSync(
        "git",
        ["-c", "user.name=eval", "-c", "user.email=eval@local", "commit", "-q", "-m", "chore: init"],
        { cwd: dir },
      );
    }
    out[name] = dir;
  }
  // keep: gh falso só entra no PATH de cenários com fakeGh; os demais continuam usando o gh real.
  const ghBin = join(base, "gh-bin");
  mkdirSync(ghBin);
  writeFileSync(join(ghBin, "gh.mjs"), GH_FAKE_SOURCE);
  writeFileSync(
    join(ghBin, "gh"),
    `#!/bin/sh\necho "gh $*" >> "$FAKE_GH_LOG"\nexec "${process.execPath}" "${join(ghBin, "gh.mjs")}" "$@"\n`,
  );
  chmodSync(join(ghBin, "gh"), 0o755);
  out._gh = ghBin;
  return out;
}

function addUsage(run: Run, m: Record<string, unknown>): void {
  const u = (m.usage ?? {}) as Record<string, number>;
  run.usage.input += u.input ?? 0;
  run.usage.output += u.output ?? 0;
  run.usage.cacheRead += u.cacheRead ?? 0;
  run.usage.cacheWrite += u.cacheWrite ?? 0;
  run.usage.total += u.totalTokens ?? 0;
}

function recordAssistant(run: Run, m: Record<string, unknown>): void {
  addUsage(run, m);
  if (typeof m.model === "string") run.models.add(`${textOf(m.provider)}/${m.model}`);
  const content = contentOf(m);
  run.finalText = lastText(content, run.finalText);
  for (const c of content) {
    if (c.type === "toolCall")
      run.calls.push({ name: String(c.name), args: (c.arguments ?? {}) as Record<string, unknown> });
  }
}

function recordToolResult(run: Run, m: Record<string, unknown>): void {
  const text = contentOf(m)
    .map((c) => textOf(c.text))
    .join("\n");
  run.results.push({ name: textOf(m.toolName), isError: Boolean(m.isError), text });
}

export function parseStream(text: string): Run {
  const run: Run = {
    calls: [],
    results: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    finalText: "",
    models: new Set(),
  };
  for (const e of streamEvents(text)) {
    if (e.type !== "message_end") continue;
    const m = e.message ?? {};
    if (m.role === "assistant") recordAssistant(run, m);
    if (m.role === "toolResult") recordToolResult(run, m);
  }
  return run;
}

function runScenarioPi(prompt: string, env: NodeJS.ProcessEnv): Promise<string> {
  const args = [
    "--mode",
    "json",
    "--model",
    model,
    ...(EXCLUDED ? ["--exclude-tools", EXCLUDED] : []),
    "-e",
    join(ROOT, "src", "index.ts"),
    "-p",
    prompt,
  ];
  return runPi(args, env, ROOT, 480_000);
}

interface TaskRecords {
  models: (string | null)[];
  modes: string[];
  briefs: string[];
  projects: string[];
  count: number;
}

function taskRecords(stateDir: string): TaskRecords {
  const file = join(stateDir, "state.json");
  if (!existsSync(file)) return { models: [], modes: [], briefs: [], projects: [], count: 0 };
  const state = JSON.parse(readFileSync(file, "utf8")) as { tasks: Record<string, Record<string, unknown>> };
  const tasks = Object.values(state.tasks);
  return {
    count: tasks.length,
    models: tasks.map((t) => (t.model as string | null) ?? null),
    modes: tasks.map((t) => String(readFileSync(String(t.brief_path), "utf8").match(/modo: ([a-z-]+)/)?.[1] ?? "?")),
    briefs: tasks.map((t) => readFileSync(String(t.brief_path), "utf8")),
    projects: tasks.map((t) => String(t.project_path)),
  };
}

interface CheckLine {
  name: string;
  ok: boolean;
  detail: string;
}

interface ScenarioResult {
  id: string;
  seconds: number;
  checks: CheckLine[];
  run: Run;
  tasks: TaskRecords;
}

function scenarioEnv(sc: Scenario, fx: Record<string, string>, stateDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PI_ORCH_DRY_RUN: "1",
    PI_ORCH_STATE_DIR: stateDir,
    HOME: process.env.HOME ?? homedir(),
    ...(sc.fakeGh ? { PATH: `${fx._gh}:${process.env.PATH ?? ""}`, FAKE_GH_LOG: join(fx._base, "gh.log") } : {}),
  };
}

async function runScenario(sc: Scenario, fx: Record<string, string>): Promise<ScenarioResult> {
  const stateDir = mkdtempSync(join(tmpdir(), "orch-eval-state-"));
  const t0 = Date.now();
  const run = parseStream(await runScenarioPi(sc.prompt(fx), scenarioEnv(sc, fx, stateDir)));
  const tasks = taskRecords(stateDir);
  const checks = sc.checks.map((c: Check) => {
    const r = c(run, tasks);
    return { name: r.name, ok: r.ok, detail: r.detail };
  });
  return { id: sc.id, seconds: Math.round((Date.now() - t0) / 1000), checks, run, tasks };
}

function checkLine(c: CheckLine): string {
  return `  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : ` :: ${c.detail}`}`;
}

function printScenario(r: ScenarioResult): void {
  const failed = r.checks.filter((c) => !c.ok);
  console.log(`\n== ${r.id} (${r.seconds}s) ${failed.length === 0 ? "PASSOU" : "FALHOU"}`);
  for (const c of r.checks) console.log(checkLine(c));
  console.log(`  tools: ${r.run.calls.map((c) => c.name).join(" > ") || "(nenhuma)"}`);
  const u = r.run.usage;
  console.log(
    `  tokens orquestrador: total=${u.total} entrada=${u.input} saída=${u.output} cacheLeitura=${u.cacheRead} cacheEscrita=${u.cacheWrite}`,
  );
}

function reportEntry(r: ScenarioResult) {
  return {
    id: r.id,
    passed: r.checks.every((c) => c.ok),
    seconds: r.seconds,
    checks: r.checks,
    tools: r.run.calls,
    usage: r.run.usage,
    tasks: { count: r.tasks.count, models: r.tasks.models, modes: r.tasks.modes },
    final: r.run.finalText.slice(0, 600),
  };
}

function writeReport(model: string, report: ReturnType<typeof reportEntry>[]): string {
  const outDir = join(homedir(), ".pi", "orchestrator", "evals");
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `run-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(outFile, JSON.stringify({ model, scenarios: report }, null, 2));
  return outFile;
}

async function main(): Promise<void> {
  const fx = makeFixtures();
  const report: ReturnType<typeof reportEntry>[] = [];
  for (const sc of scenarios.filter((s) => !only || s.id === only)) {
    const r = await runScenario(sc, fx);
    printScenario(r);
    report.push(reportEntry(r));
  }
  const failedTotal = report.reduce((n, r) => n + r.checks.filter((c) => !c.ok).length, 0);
  const outFile = writeReport(model, report);
  console.log(
    `\nResumo: ${report.filter((r) => r.passed).length}/${report.length} cenários passaram, ${failedTotal} checagens falharam.`,
  );
  console.log(`Relatório: ${outFile}`);
  process.exitCode = failedTotal === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
