import { execFile } from "node:child_process";
import type { TaskRecord } from "../shared/contract.ts";
import { ghEnvFor, originUrl, prFromUrl, verifyPr, type PrState } from "../shared/prs.ts";
import { prUrlOf } from "./pr-watch.ts";

type MergeMethod = "squash" | "merge" | "rebase";

export interface OrchMergeInput {
  task_id?: string;
  pr_url?: string;
  project_path?: string;
  method?: MergeMethod;
  close_worker?: boolean;
}

export interface MergeDeps {
  tasks: () => TaskRecord[];
  fetchState: (remoteUrl: string, number: number, owner: string, name: string, cwd: string) => Promise<PrState>;
  runMerge: (args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<string>;
  originUrl?: (projectPath: string) => string;
  onMerged: (
    task: TaskRecord | null,
    source: string,
    pr: { owner: string; name: string; number: number },
    headSha: string,
    closeWorker: boolean,
  ) => Promise<{ closed: boolean; reason: string | null; plan: string[] }>;
}

const VALID_METHODS = new Set<MergeMethod>(["squash", "merge", "rebase"]);

export function execGhMerge(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { cwd, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`gh ${args.join(" ")} falhou: ${(stderr || err.message).trim()}`));
      else resolve(stdout);
    });
  });
}

function samePr(left: { owner: string; name: string; number: number }, url: string | null): boolean {
  const parsed = url ? prFromUrl(url) : null;
  return parsed !== null && parsed.owner === left.owner && parsed.name === left.name && parsed.number === left.number;
}

// keep: tarefa headless não tem aba por definição; a aba só conta como sinal para tarefa Herdr.
function isLive(t: TaskRecord): boolean {
  return t.backend === "headless" ? true : t.tab_id !== "";
}

function pickLatestPrTask(tasks: TaskRecord[], pr: { owner: string; name: string; number: number }): TaskRecord | null {
  const matches = tasks.filter((t) => samePr(pr, prUrlOf(t)));
  matches.sort((a, b) => {
    // keep: aba viva só desempata tarefa Herdr; headless nunca tem aba, então não perde por isso. Herdr sem aba está fechada e perde para uma com aba.
    const tabDiff = Number(isLive(b)) - Number(isLive(a));
    return tabDiff !== 0 ? tabDiff : String(b.updated_at).localeCompare(String(a.updated_at));
  });
  return matches[0] ?? null;
}

function canonicalPr(pr: { owner: string; name: string; number: number }): string {
  return `https://github.com/${pr.owner}/${pr.name}/pull/${pr.number}`;
}

function resolveRemote(originFn: (cwd: string) => string, cwd: string, owner: string, name: string): string {
  try {
    return originFn(cwd);
  } catch {
    return `https://github.com/${owner}/${name}.git`;
  }
}

function resolveTarget(deps: MergeDeps, params: OrchMergeInput) {
  if (!params.task_id && !params.pr_url) throw new Error("informe task_id ou pr_url para o merge");
  let task: TaskRecord | null = null;
  let rawUrl = params.pr_url ?? null;
  if (params.task_id) {
    task = deps.tasks().find((t) => t.task_id === params.task_id) ?? null;
    if (!task) throw new Error(`tarefa ${params.task_id} não encontrada`);
    rawUrl = params.pr_url ?? prUrlOf(task);
    if (!rawUrl) throw new Error(`tarefa ${params.task_id} não possui PR associada`);
  }
  const pr = rawUrl ? prFromUrl(rawUrl) : null;
  if (!pr) throw new Error(`URL de PR inválida: ${rawUrl ?? "(vazia)"}`);
  const matchedTask = task ?? pickLatestPrTask(deps.tasks(), pr);
  const cwd = params.project_path ?? matchedTask?.project_path ?? process.cwd();
  return { task: matchedTask, pr, source: canonicalPr(pr), cwd };
}

function formatMergeResult(
  source: string,
  pr: { number: number },
  method: MergeMethod,
  headSha: string,
  task: TaskRecord | null,
  alreadyMerged: boolean,
  finalized: { closed: boolean; reason: string | null; plan: string[] },
): Record<string, unknown> {
  return {
    pr_url: source,
    pr_number: pr.number,
    merged: true,
    already_merged: alreadyMerged,
    method,
    head_sha: headSha,
    task_id: task?.task_id ?? null,
    tab_closed: finalized.closed,
    ...(finalized.reason ? { reason: finalized.reason } : {}),
    plan: finalized.plan,
  };
}

export async function mergePr(deps: MergeDeps, params: OrchMergeInput): Promise<Record<string, unknown>> {
  const method = params.method ?? "squash";
  if (!VALID_METHODS.has(method)) throw new Error(`método de merge inválido: ${String(method)}`);
  const closeWorker = params.close_worker !== false;
  const { task, pr, source, cwd } = resolveTarget(deps, params);
  const remote = resolveRemote(deps.originUrl ?? originUrl, cwd, pr.owner, pr.name);
  const state = await deps.fetchState(remote, pr.number, pr.owner, pr.name, cwd);
  if (state.state === "MERGED") {
    const finalized = await deps.onMerged(task, source, pr, state.headRefOid, closeWorker);
    return formatMergeResult(source, pr, method, state.headRefOid, task, true, finalized);
  }
  const problems = [...verifyPr(state), ...(state.headRefOid ? [] : ["head commit ausente na PR"])];
  if (problems.length > 0) throw new Error(`merge recusado para PR #${pr.number}: ${problems.join("; ")}`);
  const args = [
    "pr",
    "merge",
    String(pr.number),
    "--repo",
    `${pr.owner}/${pr.name}`,
    `--${method}`,
    "--match-head-commit",
    state.headRefOid,
  ];
  await deps.runMerge(args, cwd, ghEnvFor(remote, process.env));
  const finalized = await deps.onMerged(task, source, pr, state.headRefOid, closeWorker);
  return formatMergeResult(source, pr, method, state.headRefOid, task, false, finalized);
}
