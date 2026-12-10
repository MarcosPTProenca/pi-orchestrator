import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";

interface Owner {
  pid: number;
  started_at: string;
  proc_start_ticks?: string | null;
  runtime?: "legacy" | "durable";
}

export interface Ownership {
  owner: boolean;
  holder?: Owner;
}

const FILE = "owner.json";

function readOwner(file: string): Owner | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Owner>;
    return typeof parsed.pid === "number" ? (parsed as Owner) : null;
  } catch {
    return null;
  }
}

// keep: campo 22 de /proc/<pid>/stat (início do processo). Mesma leitura usada pelo lock do orquestrador.
export function procStartTicks(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat
      .slice(close + 2)
      .trim()
      .split(/\s+/);
    return fields[19] && /^\d+$/.test(fields[19]) ? fields[19] : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// keep: mesma regra de vida para o lock do orquestrador e para o worker headless: pid vivo e, se gravado, o início do processo igual.
export function isHolderAlive(holder: Pick<Owner, "pid" | "proc_start_ticks">): boolean {
  if (!alive(holder.pid)) return false;
  if (!holder.proc_start_ticks) return true;
  const currentTicks = procStartTicks(holder.pid);
  if (!currentTicks) return true;
  return holder.proc_start_ticks === currentTicks;
}

export function scopeKey(cwd: string): string {
  let root = cwd;
  try {
    root =
      execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || cwd;
  } catch {}
  let real = root;
  try {
    real = realpathSync(root);
  } catch {}
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

export function scopeOwnerDir(stateDir: string, key: string): string {
  return join(stateDir, "owners", key);
}

export function hasLiveOwner(dir: string): boolean {
  const holder = readOwner(join(dir, FILE));
  return holder !== null && isHolderAlive(holder);
}

function within(child: string, parent: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const c = real(child);
  const p = real(parent);
  return c === p || c.startsWith(p.endsWith("/") ? p : `${p}/`);
}

export function legacyAdopter(scope: { key: string; cwd: string; stateDir: string }): (projectPath: string) => boolean {
  return (projectPath) => {
    const key = scopeKey(projectPath);
    if (key === scope.key) return true;
    const sameRepo = repoIdentity(projectPath) !== undefined && repoIdentity(projectPath) === repoIdentity(scope.cwd);
    return (sameRepo || within(projectPath, scope.cwd)) && !hasLiveOwner(scopeOwnerDir(scope.stateDir, key));
  };
}

function tryWriteOwner(file: string, runtime: "legacy" | "durable", myTicks: string | null): boolean {
  try {
    // keep: "wx" falha se o arquivo já existe; é o que impede duas sessões de tomarem a posse ao mesmo tempo.
    const fd = openSync(file, "wx");
    const payload: Owner = {
      pid: process.pid,
      started_at: new Date().toISOString(),
      runtime,
      ...(myTicks ? { proc_start_ticks: myTicks } : {}),
    };
    writeSync(fd, JSON.stringify(payload));
    closeSync(fd);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  }
}

export function acquireOwnership(dir: string, runtime: "legacy" | "durable" = "legacy"): Ownership {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, FILE);
  const myTicks = procStartTicks(process.pid);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryWriteOwner(file, runtime, myTicks)) return { owner: true };
    const holder = readOwner(file);
    if (holder && isHolderAlive(holder)) {
      return holder.pid === process.pid ? { owner: true } : { owner: false, holder };
    }
    if (existsSync(file)) unlinkSync(file);
  }
  return { owner: false };
}

export function releaseOwnership(dir: string): void {
  const file = join(dir, FILE);
  const holder = readOwner(file);
  if (holder?.pid === process.pid && isHolderAlive(holder)) unlinkSync(file);
}

const keyCache = new Map<string, string>();

function keyOf(path: string): string {
  let key = keyCache.get(path);
  if (key === undefined) {
    key = scopeKey(path);
    keyCache.set(path, key);
  }
  return key;
}

export function ownsByRepo(taskProject: string, sessionKey: string, sessionCwd: string): boolean {
  if (keyOf(taskProject) === sessionKey) return true;
  const identity = repoIdentity(taskProject);
  if (identity !== undefined && identity === repoIdentity(sessionCwd)) return true;
  return within(taskProject, sessionCwd) && keyOf(sessionCwd) === sessionKey && !isRepoRoot(sessionCwd);
}

function isRepoRoot(cwd: string): boolean {
  try {
    execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

const identityCache = new Map<string, string | undefined>();

function repoIdentity(path: string): string | undefined {
  if (identityCache.has(path)) return identityCache.get(path);
  let id: string | undefined;
  try {
    const out = execFileSync("git", ["-C", path, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    id = realpathSync(resolve(path, out));
  } catch {
    id = undefined;
  }
  identityCache.set(path, id);
  return id;
}
