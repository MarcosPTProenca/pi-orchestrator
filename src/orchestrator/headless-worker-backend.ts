import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createWriteStream, type WriteStream } from "node:fs";
import { join } from "node:path";
import type { WorkerHandle } from "../shared/always-on-contracts.ts";
import { workerSandboxArgs } from "../shared/worker-sandbox.ts";

export interface HeadlessOpenInput {
  cwd: string;
  label: string;
  projected: boolean;
  workspaceId: string;
  taskId: string;
  taskDir: string;
  stateDir: string;
  // keep: argumentos extras do pi (extensão do worker, modelo). O brief nunca entra aqui: ele vai por prompt depois do start.
  piArgs?: string[];
  env?: Record<string, string>;
}

export interface RpcAnswer {
  id: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

interface Pending {
  resolve: (a: RpcAnswer) => void;
  reject: (err: Error) => void;
}

interface Live {
  child: ChildProcessWithoutNullStreams;
  log: WriteStream;
  pending: Map<string, Pending>;
  piPid: number;
}

// keep: o filho direto do bwrap é o pi; o pid do spawn é o do bwrap, então o handle guarda o do pi.
function piChildOf(launcher: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "pid=", "--ppid", String(launcher)], (err, stdout) => {
      if (err) return resolve(null);
      const first = stdout.trim().split(/\s+/).find(Boolean);
      resolve(first ? Number(first) : null);
    });
  });
}

// keep: o worker headless é um pi --mode rpc sob bwrap. Só o orquestrador fala com ele (stdin/stdout JSONL); o log vai para o task_dir.
export class HeadlessWorkerBackend {
  private readonly live = new Map<number, Live>();

  async open(input: HeadlessOpenInput): Promise<WorkerHandle> {
    const piCmd = ["pi", "--mode", "rpc", ...(input.piArgs ?? [])];
    const argv = workerSandboxArgs(input.stateDir, input.taskDir, piCmd);
    const [bin, ...args] = argv;
    const child = spawn(bin, args, {
      cwd: input.cwd,
      env: { ...process.env, ...(input.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    if (child.pid === undefined) throw new Error("falha ao iniciar o worker headless");
    const piPid = await waitForChild(child.pid);
    if (piPid === null) throw new Error("o pi do worker não iniciou sob o bwrap");
    const log = createWriteStream(join(input.taskDir, "worker.jsonl"), { flags: "a" });
    // keep: erro de escrita no log não pode virar evento não tratado e derrubar o orquestrador.
    log.on("error", () => undefined);
    const pending = new Map<string, Pending>();
    let closed = false;
    const write = (text: string): void => {
      // keep: depois do exit o log já foi fechado; escrever nele derruba o orquestrador com write after end.
      if (!closed) log.write(text);
    };
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      write(`${line}\n`);
      try {
        const msg = JSON.parse(line) as { type?: string; id?: string };
        if (msg.type === "response" && msg.id) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          waiter?.resolve(msg as RpcAnswer);
        }
      } catch {
        // keep: linha que não é JSON (ruído do processo) só vai para o log.
      }
    });
    child.stderr.on("data", (chunk: Buffer) => write(`#stderr ${chunk.toString()}`));
    // keep: a saída do processo encerra os comandos pendentes; sem isso um command de worker morto espera para sempre.
    child.on("exit", () => {
      closed = true;
      for (const waiter of pending.values()) waiter.reject(new Error("worker headless encerrou antes de responder"));
      pending.clear();
      rl.close();
      log.end();
      this.live.delete(piPid);
    });
    this.live.set(piPid, { child, log, pending, piPid });
    return {
      backend: "headless",
      task_id: input.taskId,
      pid: piPid,
      proc_start_ticks: null,
      pane: null,
    };
  }

  command(handle: WorkerHandle, cmd: { type: string } & Record<string, unknown>): Promise<RpcAnswer> {
    const live = this.live.get(handle.pid ?? -1);
    if (!live) return Promise.reject(new Error("worker headless não está ativo neste processo"));
    const id = randomUUID();
    return new Promise<RpcAnswer>((resolve, reject) => {
      live.pending.set(id, { resolve, reject });
      live.child.stdin.write(`${JSON.stringify({ id, ...cmd })}\n`, (err) => {
        if (err) {
          live.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  close(handle: WorkerHandle): Promise<void> {
    const live = this.live.get(handle.pid ?? -1);
    if (!live) return Promise.resolve();
    this.live.delete(live.piPid);
    // keep: o grupo inclui o bwrap e o pi; matar o grupo é o que encerra o worker, fechar o stdin sozinho não encerra.
    if (live.child.pid !== undefined) {
      try {
        process.kill(-live.child.pid, "SIGTERM");
      } catch {
        // keep: grupo já encerrado.
      }
    }
    return Promise.resolve();
  }
}

async function waitForChild(launcher: number): Promise<number | null> {
  for (let i = 0; i < 50; i++) {
    const pid = await piChildOf(launcher);
    if (pid !== null) return pid;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}
