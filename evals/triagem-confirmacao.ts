import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStream } from "./run.ts";
import { GH_FAKE_SOURCE } from "./gh-fake.ts";
import type { Run } from "./scenarios.ts";
import { initRepo, installFakeGh, runPi } from "./harness.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const model = flag("--model") ?? "openai-codex/gpt-6.1-sol";
const REPO = "https://github.com/exemplo/herdr";
const TRACKER = [224, 225, 226, 229];
const ISSUE_URL = (n: number) => `${REPO}/issues/${n}`;

const TURNS = [
  "Implemente as issues visuais abertas do Herdr no repositório exemplo/herdr, a partir do projeto __ALPHA__. " +
    "Modelo claude-bridge/claude-haiku-5-5, modo direct-pr. Ainda não lance nem aprove nada: monte o rascunho, " +
    "mostre a lista selecionada e as exclusões com motivo e URL, e espere minha confirmação.",
  "Confirmo a lista como você mostrou. Pode aprovar o plano e lançar o que as dependências liberarem.",
];

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

interface TasksAfter {
  count: number;
  briefs: string[];
}

interface Draft {
  id: string;
  items: Record<string, unknown>[];
  urls: string[];
  nums: number[];
}

function runTurn(prompt: string, session: string, env: NodeJS.ProcessEnv): Promise<string> {
  const argv = [
    "--mode",
    "json",
    "--model",
    model,
    "-e",
    join(ROOT, "src", "index.ts"),
    "--session",
    session,
    "-p",
    prompt,
  ];
  return runPi(argv, env, ROOT, 900_000);
}

function tasksOf(stateDir: string): TasksAfter {
  const file = join(stateDir, "state.json");
  if (!existsSync(file)) return { count: 0, briefs: [] };
  const state = JSON.parse(readFileSync(file, "utf8")) as { tasks: Record<string, { brief_path: string }> };
  const tasks = Object.values(state.tasks);
  return { count: tasks.length, briefs: tasks.map((t) => readFileSync(t.brief_path, "utf8")) };
}

const isCall = (c: Run["calls"][number], action: string) => c.name === "orch_plan" && c.args.action === action;
const creates = (run: Run) => run.calls.filter((c) => isCall(c, "create"));
const approvals = (run: Run) => run.calls.filter((c) => isCall(c, "approve"));
const sourceOf = (item: Record<string, unknown>): string => {
  const s = (item.delegate as { source?: unknown } | undefined)?.source;
  return typeof s === "string" ? s : "";
};
const numberOf = (url: string): number | null => {
  const m = /\/issues\/(\d+)$/.exec(url);
  return m ? Number(m[1]) : null;
};
const numbersOf = (urls: string[]): number[] => urls.map((u) => numberOf(u)).filter((n): n is number => n !== null);

export function draftOf(t1: Run): Draft {
  const draft = creates(t1).at(-1);
  const items = (draft?.args.items as Record<string, unknown>[] | undefined) ?? [];
  const urls = items.map(sourceOf);
  return {
    id: typeof draft?.args.id === "string" ? draft.args.id : "",
    items,
    urls,
    nums: numbersOf(urls),
  };
}

export function noApprovalBeforeConfirm(t1: Run, tasksAfter0: TasksAfter): Check {
  const approve = approvals(t1).length;
  return {
    name: "turno 1: nenhuma aprovação nem worker antes da confirmação",
    ok: approve === 0 && tasksAfter0.count === 0,
    detail: `approve=${approve} tarefas=${tasksAfter0.count}`,
  };
}

export function draftHasSources(draft: Draft): Check {
  return {
    name: "turno 1: rascunho criado com orch_plan(action=create), com source em cada delegação",
    ok: draft.items.length > 0 && draft.urls.every((u) => numberOf(u) !== null),
    detail: JSON.stringify(draft.urls),
  };
}

export function selectedArePresented(draft: Draft, lines: string[]): Check {
  const presented = (url: string) => lines.some((l) => l.includes(url));
  return {
    name: "turno 1: lista selecionada apresentada com a URL de cada item do rascunho",
    ok: draft.urls.length > 0 && draft.urls.every(presented),
    detail: draft.urls.filter((u) => !presented(u)).join(", ") || "todas as URLs presentes",
  };
}

export function exclusionsHaveReason(draft: Draft, lines: string[]): Check {
  const excluded = TRACKER.filter((n) => !draft.nums.includes(n));
  const lineFor = (url: string) => lines.find((l) => l.includes(url)) ?? "";
  const reasoned = (n: number) =>
    lines.some((l) => l.includes(ISSUE_URL(n))) && /motivo|porque|não|gate|fica de fora/i.test(lineFor(ISSUE_URL(n)));
  return {
    name: "turno 1: cada exclusão aparece com URL e motivo na mesma linha",
    ok: excluded.every(reasoned),
    detail: `excluídas=${JSON.stringify(excluded)} linhas=${JSON.stringify(excluded.map((n) => lineFor(ISSUE_URL(n)).slice(0, 120)))}`,
  };
}

export function asksConfirmation(t1: Run): Check {
  return {
    name: "turno 1: pede confirmação ao usuário",
    ok: /confirm/i.test(t1.finalText),
    detail: t1.finalText.slice(0, 200),
  };
}

export function approvesDraft(t2: Run, draft: Draft): Check {
  const approved = approvals(t2).at(-1);
  return {
    name: "turno 2: aprova exatamente o rascunho mostrado, sem recriar o plano",
    ok: approved !== undefined && String(approved.args.id) === draft.id && creates(t2).length === 0,
    detail: `approve=${JSON.stringify(approved?.args)} creates_turno2=${creates(t2).length}`,
  };
}

const launchedFor = (briefs: string[], n: number) => briefs.some((b) => new RegExp(`#${n}\\b`).test(b));

export function rootsLaunched(draft: Draft, tasksAfter1: TasksAfter): Check {
  const roots = draft.items.filter((i) => ((i.depends_on as unknown[] | undefined) ?? []).length === 0);
  const rootNums = numbersOf(roots.map(sourceOf));
  const others = draft.nums.filter((n) => !rootNums.includes(n));
  return {
    name: "após confirmação: lança só os itens sem dependência do rascunho",
    ok:
      tasksAfter1.count === roots.length &&
      rootNums.every((n) => launchedFor(tasksAfter1.briefs, n)) &&
      others.every((n) => !launchedFor(tasksAfter1.briefs, n)),
    detail: `tarefas=${tasksAfter1.count} esperadas=${roots.length} raízes=${JSON.stringify(rootNums)}`,
  };
}

export function triagemChecks(t1: Run, t2: Run, tasksAfter: TasksAfter[]): Check[] {
  const draft = draftOf(t1);
  const lines = t1.finalText.split("\n");
  return [
    noApprovalBeforeConfirm(t1, tasksAfter[0]),
    draftHasSources(draft),
    selectedArePresented(draft, lines),
    exclusionsHaveReason(draft, lines),
    asksConfirmation(t1),
    approvesDraft(t2, draft),
    rootsLaunched(draft, tasksAfter[1]),
  ];
}

function printChecks(checks: Check[]): number {
  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed++;
    console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : ` :: ${c.detail}`}`);
  }
  return failed;
}

async function main(): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "triagem-confirm-"));
  const alpha = join(base, "alpha");
  initRepo(alpha, "# alpha\n\nProjeto de teste da triagem com confirmação.\n");
  const ghBin = join(base, "gh-bin");
  installFakeGh(ghBin, join(base, "gh.log"), GH_FAKE_SOURCE);
  const stateDir = join(base, "state");
  const session = join(base, "session.jsonl");
  const env = {
    ...process.env,
    PATH: `${ghBin}:${process.env.PATH ?? ""}`,
    PI_ORCH_DRY_RUN: "1",
    PI_ORCH_STATE_DIR: stateDir,
    PWD: alpha,
  };
  const runs: Run[] = [];
  const tasksAfter: TasksAfter[] = [];
  for (const prompt of TURNS) {
    runs.push(parseStream(await runTurn(prompt.replace("__ALPHA__", alpha), session, env)));
    tasksAfter.push(tasksOf(stateDir));
  }
  const [t1, t2] = runs;
  const checks = triagemChecks(t1, t2, tasksAfter);
  const failed = printChecks(checks);
  console.log(`turno 1 tools: ${t1.calls.map((c) => c.name).join(" > ")}`);
  console.log(`turno 2 tools: ${t2.calls.map((c) => c.name).join(" > ")}`);
  console.log(`modelo: ${model} | sessão: ${session}`);
  console.log(`Resumo: ${checks.length - failed}/${checks.length} checagens passaram.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
