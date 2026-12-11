import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { rpcSilenceMs } from "../shared/rpc-activity.ts";

const SKIP = new Set(["node_modules", ".git"]);
const MAX_ENTRIES = 2000;

// keep: lê a árvore de processos pelo /proc (Linux); descendente vivo do worker conta como atividade.
export function childAlive(pid: number, procRoot = "/proc"): boolean {
  const parentOf = new Map<number, number>();
  for (const name of readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(join(procRoot, name, "stat"), "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      parentOf.set(Number(name), ppid);
    } catch {
      // keep: processo que sumiu entre o readdir e a leitura não entra na conta.
    }
  }
  for (const start of parentOf.keys()) {
    let cur = start;
    for (let hops = 0; hops < 64; hops++) {
      const p = parentOf.get(cur);
      if (p === undefined) break;
      if (p === pid) return true;
      cur = p;
    }
  }
  return false;
}

// keep: idade do arquivo gravado mais recentemente na worktree; limite de entradas para não varrer repositório enorme.
export function worktreeAgeMs(path: string, now: number): number | null {
  if (!existsSync(path)) return null;
  let newest = 0;
  let seen = 0;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name) || ++seen > MAX_ENTRIES) continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.mtimeMs > newest) newest = st.mtimeMs;
    }
  };
  walk(path);
  return newest === 0 ? null : now - newest;
}

// keep: leitura tolerante: sem /proc ou worktree ilegível, o sinal vira "ausente" e o corte por tempo continua valendo.
export function activityOf(
  pid: number | null | undefined,
  path: string | null | undefined,
  now: number,
  taskDir?: string | null,
): { childAlive: boolean; worktreeAgeMs: number | null; rpcSilenceMs: number | null } {
  let alive = false;
  let age: number | null = null;
  let rpc: number | null = null;
  try {
    rpc = rpcSilenceMs(taskDir, now);
  } catch {
    rpc = null;
  }
  try {
    alive = pid ? childAlive(pid) : false;
  } catch {
    alive = false;
  }
  try {
    age = path ? worktreeAgeMs(path, now) : null;
  } catch {
    age = null;
  }
  return { childAlive: alive, worktreeAgeMs: age, rpcSilenceMs: rpc };
}
