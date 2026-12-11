import { markRpcActivity } from "../shared/rpc-activity.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { appendFileSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";

export interface HeadlessShimOptions {
  socketPath: string;
  piArgs: string[];
  // keep: comando do pi; omitido = o pi do projeto ou do PATH. Injetável só para teste sem LLM.
  piCommand?: string;
  piCommandArgs?: string[];
}

function parseRecord(line: string): { id?: unknown; type?: unknown } | null {
  try {
    const v: unknown = JSON.parse(line);
    return typeof v === "object" && v !== null ? v : null;
  } catch {
    return null;
  }
}

// keep: o shim é o dono do pi: mantém o stdin do pi aberto enquanto o socket existe, para o pi não sair com a queda do cliente.
// keep: o pi responde a comandos JSONL; o shim devolve cada resposta ao cliente que enviou o comando, pelo id.
// keep: o pi do projeto (fixado em devDependencies) vale primeiro; sem ele, cai para o pi do PATH, como o launcher faz.
export function piBinary(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const local = resolve(here, "../../node_modules/.bin/pi");
  return existsSync(local) ? local : "pi";
}

// keep: escrita atômica (tmp + rename) para o orquestrador nunca ler o pid pela metade.
function writePidFile(file: string, pid: number | undefined): void {
  if (pid === undefined) return;
  writeFileSync(`${file}.tmp`, `${pid}\n`);
  renameSync(`${file}.tmp`, file);
}

export class HeadlessShim {
  private pi: ChildProcessWithoutNullStreams | null = null;
  private server: Server | null = null;
  private readonly clients = new Map<string, Socket>();
  private readonly exitCallbacks: Array<() => void> = [];
  private buf = "";

  constructor(private readonly opts: HeadlessShimOptions) {}

  async start(): Promise<void> {
    if (existsSync(this.opts.socketPath)) rmSync(this.opts.socketPath);
    const command = this.opts.piCommand ?? piBinary();
    const args = [...(this.opts.piCommandArgs ?? []), ...this.opts.piArgs];
    this.pi = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.pi.on("exit", () => {
      for (const cb of this.exitCallbacks) cb();
    });
    // keep: o pid do pi fica na pasta da tarefa; o orquestrador confere a vida por ele, e não pelo bwrap nem pelo runner.
    writePidFile(join(dirname(this.opts.socketPath), "worker.pid"), this.pi.pid);
    this.pi.stdout.setEncoding("utf8");
    this.pi.stdout.on("data", (d: string) => this.onPiData(d));
    this.pi.stderr.resume();
    this.server = createServer((client) => this.onClient(client));
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(this.opts.socketPath, () => resolve());
    });
  }

  private onClient(client: Socket): void {
    let cbuf = "";
    client.setEncoding("utf8");
    client.on("data", (d: string) => {
      cbuf += d;
      let i: number;
      while ((i = cbuf.indexOf("\n")) >= 0) {
        const line = cbuf.slice(0, i).replace(/\r$/, "");
        cbuf = cbuf.slice(i + 1);
        if (!line) continue;
        // keep: linha inválida de um cliente é descartada; um JSON.parse sem guarda derrubaria o shim e o pi com ele.
        const cmd = parseRecord(line);
        if (!cmd) continue;
        if (typeof cmd.id === "string") this.clients.set(cmd.id, client);
        this.pi?.stdin.write(`${line}\n`);
      }
    });
    client.on("error", () => undefined);
  }

  private onPiData(chunk: string): void {
    markRpcActivity(dirname(this.opts.socketPath), Date.now());
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      // keep: saída do pi que não é JSON (log solto) não pode derrubar o shim.
      const rec = parseRecord(line);
      // keep: o orquestrador sabe se o worker está ocioso pelo último evento de turno gravado em turns.jsonl.
      if (rec?.type === "agent_start" || rec?.type === "agent_settled") {
        appendFileSync(join(dirname(this.opts.socketPath), "turns.jsonl"), `${line}\n`);
      }
      if (rec?.type === "response" && typeof rec.id === "string") {
        const client = this.clients.get(rec.id);
        this.clients.delete(rec.id);
        client?.write(`${line}\n`);
      }
    }
  }

  // keep: avisa quando o pi termina, para o runner sair junto e não deixar o sandbox aberto.
  onExit(cb: () => void): void {
    this.exitCallbacks.push(cb);
  }

  pid(): number | null {
    return this.pi?.pid ?? null;
  }

  piAlive(): boolean {
    return this.pi !== null && this.pi.exitCode === null && this.pi.signalCode === null;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.pi?.stdin.end();
    this.pi?.kill("SIGTERM");
    if (existsSync(this.opts.socketPath)) rmSync(this.opts.socketPath);
  }
}
