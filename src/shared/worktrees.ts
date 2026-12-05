import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import { homedir } from "node:os";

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

function safety(ops: WorktreeOps, path: string): { ok: true } | { ok: false; reason: string } {
  let dirty = "";
  try {
    dirty = ops.git(path, ["status", "--porcelain"]).trim();
  } catch (err) {
    return { ok: false, reason: `não consegui ler o estado do git (${String(err).slice(0, 120)})` };
  }
  if (dirty !== "") return { ok: false, reason: "tem alterações não commitadas" };
  const remotes = ops.git(path, ["branch", "-r", "--contains", "HEAD"]).trim();
  if (remotes === "") return { ok: false, reason: "tem commit sem push (o HEAD não existe em nenhum remoto)" };
  return { ok: true };
}

const listFailed = (err: unknown): ReleaseNote => ({
  released: false,
  message: `não consegui listar o treehouse (${String(err).slice(0, 120)}); worktree não tocada`,
});
const returnOk = (path: string): ReleaseNote => ({ released: true, message: `worktree devolvida ao pool: ${path}` });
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
  const safe = safety(ops, lease.path);
  if (!safe.ok) return kept(lease.path, safe.reason);
  try {
    ops.returnTree(lease.path);
    return returnOk(lease.path);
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
  execFileSync("treehouse", args, { cwd: repo, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });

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
  status: (repo) => execFileSync("treehouse", ["status"], { cwd: repo, encoding: "utf8", timeout: 30_000 }),
  git: (path, args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", timeout: 30_000 }),
  returnTree: (path) => {
    execFileSync("treehouse", ["return", path], { encoding: "utf8", timeout: 60_000 });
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

async function safetyAsync(ops: WorktreeOpsAsync, path: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  let dirty = "";
  try {
    dirty = (await ops.git(path, ["status", "--porcelain"])).trim();
    if (dirty !== "") return { ok: false, reason: "tem alterações não commitadas" };
    const remotes = (await ops.git(path, ["branch", "-r", "--contains", "HEAD"])).trim();
    if (remotes === "") return { ok: false, reason: "tem commit sem push (o HEAD não existe em nenhum remoto)" };
  } catch (err) {
    return { ok: false, reason: `não consegui ler o estado do git (${String(err).slice(0, 120)})` };
  }
  return { ok: true };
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
  const safe = await safetyAsync(ops, lease.path);
  if (!safe.ok) return kept(lease.path, safe.reason);
  try {
    await ops.returnTree(lease.path);
    return returnOk(lease.path);
  } catch (err) {
    return returnFailed(lease.path, err);
  }
}
