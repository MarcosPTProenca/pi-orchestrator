import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { existsSync, rmSync } from "node:fs";

export interface HeadlessShimOptions {
  socketPath: string;
  piArgs: string[];
}

// keep: o shim é o dono do pi: mantém o stdin do pi aberto enquanto o socket existe, para o pi não sair com a queda do cliente.
// keep: o pi responde a comandos JSONL; o shim devolve cada resposta ao cliente que enviou o comando, pelo id.
export class HeadlessShim {
  private pi: ChildProcessWithoutNullStreams | null = null;
  private server: Server | null = null;
  private readonly clients = new Map<string, Socket>();
  private buf = "";

  constructor(private readonly opts: HeadlessShimOptions) {}

  async start(): Promise<void> {
    if (existsSync(this.opts.socketPath)) rmSync(this.opts.socketPath);
    this.pi = spawn("pi", this.opts.piArgs, { stdio: ["pipe", "pipe", "pipe"] });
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
        const cmd = JSON.parse(line) as { id?: string };
        if (cmd.id) this.clients.set(cmd.id, client);
        this.pi?.stdin.write(`${line}\n`);
      }
    });
    client.on("error", () => undefined);
  }

  private onPiData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      const rec = JSON.parse(line) as { id?: string; type?: string };
      if (rec.type === "response" && rec.id) {
        const client = this.clients.get(rec.id);
        this.clients.delete(rec.id);
        client?.write(`${line}\n`);
      }
    }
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
