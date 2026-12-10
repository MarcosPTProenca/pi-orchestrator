import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { join } from "node:path";

const SEND_TIMEOUT_MS = 15_000;

// keep: envia um prompt ao worker headless pelo socket do shim e espera a resposta com o mesmo id; nunca fica pendurado (prazo).
export function sendPromptToWorker(taskDir: string, message: string): Promise<void> {
  const sock = join(taskDir, "worker.sock");
  const id = randomUUID();
  return new Promise<void>((resolve, reject) => {
    const client = connect(sock);
    let buf = "";
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error("worker headless não respondeu ao envio a tempo"));
    }, SEND_TIMEOUT_MS);
    client.on("connect", () => client.write(`${JSON.stringify({ id, type: "prompt", message })}\n`));
    client.on("data", (d) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const rec = parseLine(line);
        if (rec?.type !== "response" || rec.id !== id) continue;
        clearTimeout(timer);
        client.end();
        if (rec.success === true) resolve();
        else reject(new Error(`worker recusou o envio: ${rec.error ?? "motivo não informado"}`));
        return;
      }
    });
    client.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function parseLine(line: string): { id?: string; type?: string; success?: boolean; error?: string } | null {
  try {
    return JSON.parse(line) as { id?: string; type?: string; success?: boolean; error?: string };
  } catch {
    return null;
  }
}
