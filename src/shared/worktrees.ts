import { execFile, execFileSync } from "node:child_process";
import { existsSync, rmSync, rmdirSync } from "node:fs";
import { promisify } from "node:util";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";

const QUIET_STDIO: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];
const EPHEMERAL_UNTRACKED = new Set([".pi/typed-memory.json"]);

export interface Lease {
  path: string;
  holder: string;
}

export interface WorktreeOps {
  status(repo: string): string;
  git(path: string, args: string[]): string;
  returnTree(path: string): void;
}

export interface ReleaseNote {
  released: boolean;
  message: string;
}

const LEASE_RE = /(\S+)\s+leased\s+(\S+)(?:\s+(?:\[[^\]]*\]|\(detached\)))?\s+\(held by (\S+)\)/;

export function parseLeases(text: string, home: string = homedir()): Lease[] {
  const out: Lease[] = [];
  for (const line of text.split("\n")) {
    const m = LEASE_RE.exec(line);
    if (!m) continue;
    out.push({ holder: m[3], path: m[2].startsWith("~") ? home + m[2].slice(1) : m[2] });
  }
  return out;
}

function ephemeralUntrackedOnly(porcelain: string): string[] | null {
  const lines = porcelain
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const files: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("?? ")) return null;
    const rel = line.slice(3);
    if (!EPHEMERAL_UNTRACKED.has(rel)) return null;
    files.push(rel);
  }
  return files;
}

function cleanEphemeralUntracked(worktreePath: string, relPaths: string[]): void {
  for (const rel of relPaths) {
    const abs = join(worktreePath, rel);
    if (existsSync(abs)) rmSync(abs, { force: true });
  }
  try {
    rmdirSync(join(worktreePath, ".pi"));
  } catch {}
}

function resolveDirtyWorktree(worktreePath: string, rawStatus: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = rawStatus.trimEnd();
  if (trimmed === "") return { ok: true };
  const ephemeral = ephemeralUntrackedOnly(trimmed);
  if (ephemeral === null) return { ok: false, reason: "tem alterações não commitadas" };
  cleanEphemeralUntracked(worktreePath, ephemeral);
  return { ok: true };
}

// keep: nada some ao devolver a árvore. Alteração suja vai para stash e commit sem push ganha branch wip/; ambos ficam no repositório.
type Saved = { ok: true; saved: string[] } | { ok: false; reason: string };

function stashArgs(holder: string): string[] {
  return ["stash", "push", "-u", "-m", `orch-wip ${holder}`];
}

function commitSaveFailed(err: unknown): Saved {
  return { ok: false, reason: `não consegui guardar o commit sem push (${String(err).slice(0, 120)})` };
}

// keep: nunca sobrescreve branch alheia. Reutiliza o nome se já aponta para o HEAD; senão tenta o próximo sufixo.
const WIP_ATTEMPTS = 9;

function wipCandidates(holder: string, shortHead: string): string[] {
  const base = `wip/${holder}-${shortHead}`;
  return Array.from({ length: WIP_ATTEMPTS }, (_, i) => (i === 0 ? base : `${base}-${i + 1}`));
}

// keep: 7 caracteres é o padrão do `git rev-parse --short`; evita uma chamada extra ao git.
const wipRefsArgs = (holder: string, head: string): string[] => [
  "for-each-ref",
  "--format=%(objectname) %(refname)",
  `refs/heads/wip/${holder}-${head.slice(0, 7)}*`,
];

// keep: lê de uma vez as branches wip/ existentes (sha e nome) e escolhe o nome sem tocar em nenhuma.
function pickWipName(holder: string, head: string, refs: string): { name: string; create: boolean } {
  const taken = new Map<string, string>();
  for (const line of refs.split("\n")) {
    const [sha, ref] = line.trim().split(" ");
    if (sha && ref) taken.set(ref.replace("refs/heads/", ""), sha);
  }
  for (const name of wipCandidates(holder, head.slice(0, 7))) {
    const at = taken.get(name);
    if (at === undefined) return { name, create: true };
    if (at === head) return { name, create: false };
  }
  throw new Error("nenhum nome wip/ livre para o commit");
}

// keep: guarda o HEAD sem push numa branch wip/ e devolve a nota; nunca move branch existente.
function wipCommitSync(ops: WorktreeOps, path: string, holder: string): string {
  const head = ops.git(path, ["rev-parse", "HEAD"]).trim();
  const pick = pickWipName(holder, head, ops.git(path, wipRefsArgs(holder, head)));
  if (pick.create) ops.git(path, ["branch", pick.name, "HEAD"]);
  return `commit sem push guardado na branch ${pick.name}`;
}

async function wipCommitAsync(ops: WorktreeOpsAsync, path: string, holder: string): Promise<string> {
  const head = (await ops.git(path, ["rev-parse", "HEAD"])).trim();
  const pick = pickWipName(holder, head, await ops.git(path, wipRefsArgs(holder, head)));
  if (pick.create) await ops.git(path, ["branch", pick.name, "HEAD"]);
  return `commit sem push guardado na branch ${pick.name}`;
}

function safety(ops: WorktreeOps, path: string, holder: string): Saved {
  let dirty = "";
  try {
    dirty = ops.git(path, ["status", "--porcelain", "-uall"]);
  } catch (err) {
    return { ok: false, reason: `não consegui ler o estado do git (${String(err).slice(0, 120)})` };
  }
  const saved: string[] = [];
  if (!resolveDirtyWorktree(path, dirty).ok) {
    try {
      ops.git(path, stashArgs(holder));
    } catch (err) {
      return { ok: false, reason: `não consegui guardar as alterações em stash (${String(err).slice(0, 120)})` };
    }
    saved.push(`alterações guardadas em stash (orch-wip ${holder})`);
  }
  try {
    const remotes = ops.git(path, ["branch", "-r", "--contains", "HEAD"]).trim();
    if (remotes === "") {
      saved.push(wipCommitSync(ops, path, holder));
    }
  } catch (err) {
    return commitSaveFailed(err);
  }
  return { ok: true, saved };
}

const listFailed = (err: unknown): ReleaseNote => ({
  released: false,
  message: `não consegui listar o treehouse (${String(err).slice(0, 120)}); worktree não tocada`,
});
const returnOk = (path: string, saved: string[] = []): ReleaseNote => ({
  released: true,
  message: `worktree devolvida ao pool: ${path}${saved.length ? `. Preservado: ${saved.join("; ")}` : ""}`,
});
const returnFailed = (path: string, err: unknown): ReleaseNote => ({
  released: false,
  message: `treehouse recusou devolver ${path}: ${String(err).slice(0, 160)}`,
});
const kept = (path: string, reason: string): ReleaseNote => ({
  released: false,
  message: `worktree mantida em ${path}: ${reason}. Nada foi apagado.`,
});
const NO_LEASE: ReleaseNote = { released: false, message: "nenhuma worktree arrendada por esta tarefa" };

export function releaseLease(ops: WorktreeOps, repo: string, holder: string, home: string = homedir()): ReleaseNote {
  let lease: Lease | undefined;
  try {
    lease = parseLeases(ops.status(repo), home).find((l) => l.holder === holder);
  } catch (err) {
    return listFailed(err);
  }
  if (!lease) return NO_LEASE;
  const safe = safety(ops, lease.path, holder);
  if (!safe.ok) return kept(lease.path, safe.reason);
  try {
    ops.returnTree(lease.path);
    return returnOk(lease.path, safe.saved);
  } catch (err) {
    return returnFailed(lease.path, err);
  }
}

export interface LeaseFacts {
  path: string;
  head: string | null;
  dirty: boolean;
  pushed: boolean;
  // keep: commits alcançáveis pelo HEAD e por nenhuma referência remota; não depende de publish-state.json.
  unpushed: number;
}

// keep: só lê a worktree arrendada pela própria tarefa (holder = task_id); nunca toca em lease de outra tarefa. Erro propaga para o chamador registrar como indisponível.
export function inspectLease(
  ops: WorktreeOps,
  repo: string,
  holder: string,
  home: string = homedir(),
): LeaseFacts | null {
  const lease = parseLeases(ops.status(repo), home).find((l) => l.holder === holder);
  if (!lease) return null;
  const dirty = ops.git(lease.path, ["status", "--porcelain"]).trim() !== "";
  const head = ops.git(lease.path, ["rev-parse", "HEAD"]).trim() || null;
  const pushed = head !== null && ops.git(lease.path, ["branch", "-r", "--contains", "HEAD"]).trim() !== "";
  const unpushed = Number(ops.git(lease.path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]).trim());
  return { path: lease.path, head, dirty, pushed, unpushed };
}

export type TreehouseRun = (repo: string, args: string[]) => string;

const runTreehouse: TreehouseRun = (repo, args) =>
  execFileSync("treehouse", args, { cwd: repo, encoding: "utf8", timeout: 60_000, stdio: QUIET_STDIO });

// keep: o orquestrador arrenda antes de lançar o pane; o caminho impresso (última linha de stdout) é o cwd do worker.
export function leaseTreehouse(repo: string, holder: string, run: TreehouseRun = runTreehouse): string {
  let out: string;
  try {
    out = run(repo, ["get", "--lease", "--lease-holder", holder]);
  } catch (err) {
    throw new Error(`treehouse não arrendou worktree para ${holder}: ${String(err).slice(0, 200)}`);
  }
  const path =
    out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? "";
  if (!isAbsolute(path))
    throw new Error(`treehouse não devolveu caminho absoluto para ${holder}: "${path.slice(0, 120)}"`);
  return path;
}

export const treehouseOps: WorktreeOps = {
  status: (repo) =>
    execFileSync("treehouse", ["status"], { cwd: repo, encoding: "utf8", timeout: 30_000, stdio: QUIET_STDIO }),
  git: (path, args) =>
    execFileSync("git", ["-C", path, ...args], { encoding: "utf8", timeout: 30_000, stdio: QUIET_STDIO }),
  returnTree: (path) => {
    execFileSync("treehouse", ["return", path], { encoding: "utf8", timeout: 60_000, stdio: QUIET_STDIO });
  },
};

const execFileAsync = promisify(execFile);

// keep: versão que não bloqueia o event loop do orquestrador; o ciclo periódico roda a cada poucos minutos e usa esta, a síncrona fica para o fluxo de comando.
export interface WorktreeOpsAsync {
  status(repo: string): Promise<string>;
  git(path: string, args: string[]): Promise<string>;
  returnTree(path: string): Promise<void>;
}

export const treehouseOpsAsync: WorktreeOpsAsync = {
  status: async (repo) =>
    (await execFileAsync("treehouse", ["status"], { cwd: repo, encoding: "utf8", timeout: 30_000 })).stdout,
  git: async (path, args) =>
    (await execFileAsync("git", ["-C", path, ...args], { encoding: "utf8", timeout: 30_000 })).stdout,
  returnTree: async (path) => {
    await execFileAsync("treehouse", ["return", path], { encoding: "utf8", timeout: 60_000 });
  },
};

export async function listLeases(
  ops: Pick<WorktreeOpsAsync, "status">,
  repo: string,
  home: string = homedir(),
): Promise<Lease[]> {
  try {
    return parseLeases(await ops.status(repo), home);
  } catch {
    return [];
  }
}

async function safetyAsync(ops: WorktreeOpsAsync, path: string, holder: string): Promise<Saved> {
  const saved: string[] = [];
  try {
    const dirty = await ops.git(path, ["status", "--porcelain", "-uall"]);
    if (!resolveDirtyWorktree(path, dirty).ok) {
      await ops.git(path, stashArgs(holder));
      saved.push(`alterações guardadas em stash (orch-wip ${holder})`);
    }
  } catch (err) {
    return { ok: false, reason: `não consegui guardar as alterações em stash (${String(err).slice(0, 120)})` };
  }
  try {
    const remotes = (await ops.git(path, ["branch", "-r", "--contains", "HEAD"])).trim();
    if (remotes === "") {
      saved.push(await wipCommitAsync(ops, path, holder));
    }
  } catch (err) {
    return commitSaveFailed(err);
  }
  return { ok: true, saved };
}

export async function releaseLeaseAsync(
  ops: WorktreeOpsAsync,
  repo: string,
  holder: string,
  home: string = homedir(),
): Promise<ReleaseNote> {
  let lease: Lease | undefined;
  try {
    lease = parseLeases(await ops.status(repo), home).find((l) => l.holder === holder);
  } catch (err) {
    return listFailed(err);
  }
  if (!lease) return NO_LEASE;
  const safe = await safetyAsync(ops, lease.path, holder);
  if (!safe.ok) return kept(lease.path, safe.reason);
  try {
    await ops.returnTree(lease.path);
    return returnOk(lease.path, safe.saved);
  } catch (err) {
    return returnFailed(lease.path, err);
  }
}
