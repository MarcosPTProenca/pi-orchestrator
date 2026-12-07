// keep: o orquestrador explora e abre issues; quem altera código é o worker. Este gate recusa tudo que escreve no repo.
const EDIT_TOOLS = ["edit", "write"];

const READ_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "pwd",
  "echo",
  "printf",
  "stat",
  "file",
  "diff",
  "which",
  "basename",
  "dirname",
  "realpath",
  "grep",
  "rg",
  "find",
  "true",
]);
const GIT_READ = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "blame",
  "ls-files",
  "rev-parse",
  "rev-list",
  "remote",
  "describe",
  "shortlog",
  "grep",
  "cat-file",
  "ls-remote",
]);
const GIT_BRANCH_READ_FLAGS = new Set([
  "--show-current",
  "--all",
  "--remotes",
  "--verbose",
  "-l",
  "--list",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--points-at",
  "--color",
  "--no-color",
  "--column",
  "--no-column",
  "--ignore-case",
  "--abbrev",
  "--no-abbrev",
  "--format",
  "--sort",
]);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--abbrev",
  "--color",
  "--column",
]);
const GH_AREAS: Record<string, readonly string[] | "any"> = {
  issue: ["create", "list", "view", "comment", "edit", "close", "reopen", "status"],
  pr: ["view", "list", "diff", "checks", "status"],
  repo: ["view", "list"],
  run: ["list", "view"],
  search: "any",
  label: ["list", "create"],
};
const GLAB_AREAS: Record<string, readonly string[] | "any"> = { issue: "any", mr: ["view", "list", "diff"] };
const AZ_BOARDS = ["work-item", "query"];
const API_WRITE_FLAGS = /^(-[XfF].+|(-[XfF]|--method|--field|--raw-field|--input)(=.*)?)$/;

type Words = string[];

// keep: separa o comando em segmentos (; && || |) respeitando aspas; devolve motivo se houver construção que escapa da análise.
class Tokenizer {
  segments: Words[] = [];
  private words: Words = [];
  private cur = "";
  private has = false;

  endWord() {
    if (this.has) this.words.push(this.cur);
    this.cur = "";
    this.has = false;
  }
  endSeg() {
    this.endWord();
    if (this.words.length > 0) this.segments.push(this.words);
    this.words = [];
  }
  add(c: string) {
    this.cur += c;
    this.has = true;
  }
  markQuoted() {
    this.has = true;
  }
  dropFdPrefix() {
    if (this.has && /^\d$/.test(this.cur)) {
      this.cur = "";
      this.has = false;
    }
  }
}

const SAFE_REDIRECT = /^(>&\d|>\/dev\/null)(?=$|[\s;&|])/;

// keep: devolve o motivo da recusa, ou o novo índice quando o caractere foi tratado como operador.
function operator(t: Tokenizer, cmd: string, i: number): { reason: string } | { next: number } | null {
  const c = cmd[i];
  if (c === "\n") return { reason: "quebra de linha" };
  if (c === "<") return { reason: "redirecionamento de entrada" };
  if (c === ">") {
    const m = SAFE_REDIRECT.exec(cmd.slice(i));
    if (!m) return { reason: "redirecionamento de saída" };
    t.dropFdPrefix();
    return { next: i + m[0].length - 1 };
  }
  if (c === "&" && cmd[i + 1] !== "&") return { reason: "execução em segundo plano" };
  if (c === "&" || c === "|") {
    t.endSeg();
    return { next: cmd[i + 1] === c ? i + 1 : i };
  }
  if (c === ";") {
    t.endSeg();
    return { next: i };
  }
  return null;
}

const isSubstitution = (cmd: string, i: number) => cmd[i] === "`" || (cmd[i] === "$" && cmd[i + 1] === "(");

type Step = { reason: string } | { next: number };

// keep: um passo do tokenizador; devolve o motivo da recusa ou o próximo índice.
function step(t: Tokenizer, cmd: string, i: number, quote: Quote): Step & { quote?: Quote } {
  const c = cmd[i];
  if (quote !== "'" && isSubstitution(cmd, i)) return { reason: "substituição de comando" };
  if (c === "\\" && quote !== "'" && i + 1 < cmd.length) {
    t.add(cmd[i + 1]);
    return { next: i + 1, quote };
  }
  if (quote) {
    if (c === quote) return { next: i, quote: null };
    t.add(c);
    return { next: i, quote };
  }
  if (c === "'" || c === '"') {
    t.markQuoted();
    return { next: i, quote: c };
  }
  if (c === " " || c === "\t") {
    t.endWord();
    return { next: i, quote };
  }
  const op = operator(t, cmd, i);
  if (op) return { ...op, quote };
  t.add(c);
  return { next: i, quote };
}

type Quote = "'" | '"' | null;

function split(cmd: string): { segments: Words[] } | { reason: string } {
  const t = new Tokenizer();
  let quote: Quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const r = step(t, cmd, i, quote);
    if ("reason" in r) return r;
    i = r.next;
    quote = r.quote ?? null;
  }
  if (quote) return { reason: "aspas sem fechar" };
  t.endSeg();
  return { segments: t.segments };
}

function extraAllowed(): Set<string> {
  return new Set(
    (process.env.PI_ORCH_BASH_ALLOW ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function areaOk(areas: Record<string, readonly string[] | "any">, w: Words): boolean {
  const rule = areas[w[1]];
  return rule === "any" || (rule !== undefined && rule.includes(w[2]));
}

const flag = (args: Words, re: RegExp) => args.some((a) => re.test(a));

function gitBranchReason(args: Words): string | null {
  let skipValue = false;
  for (const arg of args) {
    if (skipValue) {
      skipValue = false;
      continue;
    }
    if (!arg.startsWith("-")) return "git branch altera";
    const key = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const isRead = GIT_BRANCH_READ_FLAGS.has(key) || /^-[arvi]+$/.test(arg);
    if (!isRead) return "git branch altera";
    skipValue = !arg.includes("=") && GIT_BRANCH_VALUE_FLAGS.has(key);
  }
  return null;
}

function gitReason(args: Words): string | null {
  const rest = args[0] === "-C" ? args.slice(2) : args;
  if (!rest[0] || !GIT_READ.has(rest[0])) return `git ${rest[0] ?? ""} não é leitura`;
  if (flag(rest, /^--ou/)) return "git --output grava arquivo";
  if (flag(rest, /^(-O|--open-files-in-pager|--upload-pack|--exec)/)) return "git executa programa externo";
  if (rest[0] === "branch") return gitBranchReason(rest.slice(1));
  const remoteWrite = rest[0] === "remote" && rest.length > 1 && !["-v", "show", "get-url"].includes(rest[1]);
  return remoteWrite ? "git remote altera" : null;
}

function ghReason(w: Words): string | null {
  if (w[1] === "api") return w.slice(2).some((a) => API_WRITE_FLAGS.test(a)) ? "gh api com escrita" : null;
  return areaOk(GH_AREAS, w) ? null : `gh ${w[1] ?? ""} ${w[2] ?? ""} fora da lista`;
}

const READ_CHECKS: Record<string, [RegExp, string]> = {
  find: [/^-(delete|exec|execdir|ok|okdir|fprint\w*|fls)$/, "find que executa ou grava"],
  sort: [/^(-[a-zA-Z]*o|--o|--compress-program)/, "sort -o grava arquivo"],
  rg: [/^--pre/, "rg --pre executa comando"],
};

function readReason(cmd: string, args: Words): string | null {
  if (!READ_COMMANDS.has(cmd)) return `comando ${cmd} não é de leitura`;
  const check = READ_CHECKS[cmd];
  return check && flag(args, check[0]) ? check[1] : null;
}

function segmentReason(w: Words): string | null {
  const [cmd, ...args] = w;
  if (extraAllowed().has(cmd)) return null;
  if (cmd === "git") return gitReason(args);
  if (cmd === "gh") return ghReason(w);
  if (cmd === "glab") return areaOk(GLAB_AREAS, w) ? null : "glab fora da lista";
  if (cmd === "az") return w[1] === "boards" && AZ_BOARDS.includes(w[2]) ? null : "az fora da lista";
  return readReason(cmd, args);
}

const BASH_GATE_HELP =
  "orquestrador não altera código: bash só para leitura e para issues/PRs (gh, glab, az boards). Delegue a mudança a um worker. Outros trackers: PI_ORCH_BASH_ALLOW=cmd1,cmd2.";

export function orchestratorToolGate(toolName: string, input: { command?: unknown }): string | null {
  if (EDIT_TOOLS.includes(toolName)) return `orquestrador não usa ${toolName}; delegue a mudança a um worker.`;
  if (toolName !== "bash") return null;
  if (typeof input.command !== "string") return `bash sem comando em texto. ${BASH_GATE_HELP}`;
  const parsed = split(input.command);
  if ("reason" in parsed) return `bash recusado (${parsed.reason}). ${BASH_GATE_HELP}`;
  for (const seg of parsed.segments) {
    const reason = segmentReason(seg);
    if (reason) return `bash recusado (${reason}). ${BASH_GATE_HELP}`;
  }
  return null;
}
