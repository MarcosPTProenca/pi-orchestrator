import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { READ_ONLY_TOOLS, ReviewCoordinator, type ReviewResult, type ReviewRunInput } from "../shared/review.ts";
import { writeReviewResult, type PrRef } from "../shared/review-verdict.ts";
import { defaultStateDir } from "../shared/store.ts";
import { hydrateReviewRequest } from "./hydrate.ts";

// keep: hook pr-review versionado, carregado por -e só no worker; dispara em PR aberta e atualizada, veredito fora do taskDir (limite em shared/review-verdict.ts).

const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/g;
const GH_PR_CREATE = /\bgh(?:-axi)?\s+pr\s+create\b/;
const GIT_PUSH = /\bgit\s+push\b/;
const DEFAULT_MODELS = ["kiro/auto", "openai-codex/gpt-6-luna", "claude-bridge/claude-haiku-5-5"];
const REVIEW_TIMEOUT_MS = 15 * 60_000;
const GH_TIMEOUT_MS = 120_000;

interface ToolResultLike {
  toolName: string;
  input: Record<string, unknown>;
  content: { type: string; text?: string }[];
  isError?: boolean;
}

export interface ReviewHookDeps {
  stateDir: string;
  gh(args: string[], cwd: string): Promise<string>;
  runner(input: ReviewRunInput & { cwd: string; models: string[] }): Promise<string>;
  log?(event: string, data: Record<string, unknown>): void;
}

export function reviewModels(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PI_ORCH_REVIEW_MODELS;
  if (!raw) return DEFAULT_MODELS;
  return raw
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
}

export function prRefFromUrl(url: string): PrRef {
  const m = url.match(/^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/);
  if (!m) throw new Error(`URL de PR não reconhecida (plataforma desconhecida): ${url}`);
  return { owner: m[1], name: m[2], number: Number(m[3]) };
}

export function prUrlsFromCreate(command: string, output: string): string[] {
  if (!GH_PR_CREATE.test(command)) return [];
  return [...new Set([...output.matchAll(PR_URL)].map((m) => m[0]))];
}

export interface ReviewTarget {
  url: string;
  cwd: string;
  projectPath?: string;
  taskDir?: string;
}

export async function executePrReview(
  deps: ReviewHookDeps,
  target: ReviewTarget,
): Promise<{ headSha: string; result: ReviewResult } | null> {
  const pr = prRefFromUrl(target.url);
  const info = JSON.parse(
    await deps.gh(["pr", "view", target.url, "--json", "state,headRefOid,baseRefOid,title,body"], target.cwd),
  ) as { state: string; headRefOid: string; baseRefOid: string; title: string; body?: string };
  if (info.state !== "OPEN") return null;
  const diff = await deps.gh(["pr", "diff", target.url], target.cwd);
  const req = hydrateReviewRequest({
    pr,
    prUrl: target.url,
    prTitle: info.title,
    prBody: info.body,
    baseSha: info.baseRefOid,
    headSha: info.headRefOid,
    diff,
    projectPath: target.projectPath ?? target.cwd,
    taskDir: target.taskDir,
    stateDir: deps.stateDir,
  });
  const models = reviewModels(process.env);
  const coordinator = new ReviewCoordinator({
    runner: (input) => deps.runner({ ...input, cwd: target.cwd, models }),
    timeoutMs: REVIEW_TIMEOUT_MS,
  });
  const result = await coordinator.request(req);
  writeReviewResult(deps.stateDir, pr, result);
  deps.log?.("recorded", { url: target.url, head: info.headRefOid, verdict: result.verdict });
  return { headSha: info.headRefOid, result };
}

export function createReviewHook(deps: ReviewHookDeps) {
  // keep: dedup por url@head; push novo tem SHA novo e reabre o review.
  const started = new Set<string>();

  async function reviewPr(url: string, cwd: string, taskDir: string | undefined): Promise<void> {
    const info = JSON.parse(await deps.gh(["pr", "view", url, "--json", "state,headRefOid"], cwd)) as {
      state: string;
      headRefOid: string;
    };
    if (info.state !== "OPEN") return;
    const key = `${url}@${info.headRefOid}`;
    if (started.has(key)) return;
    started.add(key);
    try {
      await executePrReview(deps, { url, cwd, projectPath: cwd, taskDir });
    } catch (err) {
      started.delete(key);
      throw err;
    }
  }

  return {
    async onToolResult(event: ToolResultLike, ctx: { cwd: string; taskDir?: string }): Promise<void> {
      if (event.toolName !== "bash" || event.isError) return;
      const command = typeof event.input.command === "string" ? event.input.command : "";
      const output = event.content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("\n");
      let urls: string[] = [];
      if (GH_PR_CREATE.test(command)) urls = prUrlsFromCreate(command, output);
      else if (GIT_PUSH.test(command)) {
        // keep: update usa a PR aberta da branch atual; gh pr view sem argumento a identifica.
        const current = await deps.gh(["pr", "view", "--json", "url"], ctx.cwd).catch(() => "");
        const url = current ? (JSON.parse(current) as { url?: string }).url : undefined;
        if (url) urls = [url];
      }
      await Promise.all(
        urls.map((url) =>
          reviewPr(url, ctx.cwd, ctx.taskDir).catch((err) =>
            deps.log?.("failed", { url, error: String(err instanceof Error ? err.message : err).slice(0, 300) }),
          ),
        ),
      );
    },
  };
}

export function ghRun(args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("gh", args, { cwd, encoding: "utf8", timeout: GH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
      err ? reject(new Error(`gh ${args[0]} ${args[1] ?? ""} falhou: ${err.message}`)) : resolvePromise(out),
    );
  });
}

const REVIEWER_EXT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "reviewer-ext.ts");

function headShaFromInput(input: ReviewRunInput): string {
  if (input.head_sha) return input.head_sha;
  return input.prompt.match(/^head_sha:\s*([0-9a-f]{40})$/m)?.[1] ?? "";
}

// keep: o prompt vai por stdin (pi -p lê stdin pipado) para não estourar o limite de argumento com diffs grandes.
// keep: PI_ORCH_ROLE=reviewer e --no-extensions impedem que a sessão do revisor dispare outro review.
function runPi(model: string, input: ReviewRunInput & { cwd: string }): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), "pi-review-out-"));
  const outFile = join(outDir, "verdict.json");
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      "pi",
      [
        "-p",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-context-files",
        "-e",
        REVIEWER_EXT_PATH,
        "--tools",
        [...READ_ONLY_TOOLS, "orch_submit_review"].join(","),
        "--model",
        model,
      ],
      {
        cwd: input.cwd,
        env: {
          ...process.env,
          PI_ORCH_ROLE: "reviewer",
          PI_REVIEW_HEAD_SHA: headShaFromInput(input),
          PI_REVIEW_DIFF_TRUNCATED: input.truncated ? "1" : "0",
          PI_REVIEW_OUT_FILE: outFile,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    let errText = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), input.timeoutMs);
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (errText += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      rmSync(outDir, { recursive: true, force: true });
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const fromTool = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
      rmSync(outDir, { recursive: true, force: true });
      const payload = fromTool.trim() !== "" ? fromTool : out;
      if (code === 0 && payload.trim() !== "") resolvePromise(payload);
      else reject(new Error(`${model} saiu com código ${code}: ${errText.slice(-300)}`));
    });
    child.stdin.end(input.prompt);
  });
}

export async function runHeadlessReviewer(input: ReviewRunInput & { cwd: string; models: string[] }): Promise<string> {
  const failures: string[] = [];
  for (const model of input.models) {
    try {
      return await runPi(model, input);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(`nenhum modelo concluiu o review:\n${failures.join("\n")}`);
}

export default function prReviewHook(pi: ExtensionAPI): void {
  if (process.env.PI_ORCH_ROLE !== "worker") return;
  const stateDir = defaultStateDir();
  const reviewsDir = join(stateDir, "reviews");
  const hook = createReviewHook({
    stateDir,
    gh: ghRun,
    runner: runHeadlessReviewer,
    log: (event, data) => {
      mkdirSync(reviewsDir, { recursive: true });
      appendFileSync(join(reviewsDir, "hook.log"), `${new Date().toISOString()} ${event} ${JSON.stringify(data)}\n`);
    },
  });
  pi.on("tool_result", (event, ctx) => {
    void hook.onToolResult(event, {
      cwd: ctx.cwd,
      taskDir: process.env.PI_ORCH_TASK_DIR,
    });
  });
}
