import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { join } from "node:path";

// keep: o pi real leva ~10 s para responder ao primeiro comando (medido); 60 s dá folga para máquina carregada e ainda falha um worker travado.
const SEND_TIMEOUT_MS = 60_000;

// keep: envia um prompt ao worker headless pelo socket do shim e espera a resposta com o mesmo id; nunca fica pendurado (prazo).
export function sendPromptToWorker(taskDir: string, message: string): Promise<void> {
  const sock = join(taskDir, "worker.sock");
  const id = randomUUID();
  return new Promise<void>((resolve, reject) => {
    let buf = "";
    let client: ReturnType<typeof connect> | null = null;
    let done = false;
    // keep: escrita feita em qualquer tentativa; a partir daí nenhuma outra tentativa pode escrever (duplicaria o turno).
    let written = false;
    // keep: só o socket que escreveu pode falhar a promise; a tentativa descartada (que não escreveu) fecha sem efeito.
    let writer: ReturnType<typeof connect> | null = null;
    const timer = setTimeout(() => {
      done = true;
      client?.destroy();
      reject(new Error("worker headless não respondeu ao envio a tempo"));
    }, SEND_TIMEOUT_MS);
    // keep: o pid do worker sai antes do socket; enquanto o socket não aceita conexão (ENOENT/ECONNREFUSED), tenta de novo até o prazo.
    const attempt = (): void => {
      if (done || written) return;
      const c = connect(sock);
      client = c;
      // keep: `error` e `close` da mesma tentativa chamam fail; só a primeira agenda a próxima, senão as tentativas dobram a cada 200 ms.
      let retryScheduled = false;
      c.on("connect", () => {
        if (written) {
          c.destroy();
          return;
        }
        written = true;
        writer = c;
        c.write(`${JSON.stringify({ id, type: "prompt", message })}\n`);
      });
      // keep: só reenvia se a mensagem ainda não saiu; depois do write, um reenvio duplicaria o turno.
      const fail = (err: Error): void => {
        if (done || (c !== writer && writer !== null)) return;
        if (writer === null) {
          if (!retryScheduled) {
            retryScheduled = true;
            setTimeout(attempt, 200);
          }
          return;
        }
        done = true;
        clearTimeout(timer);
        reject(err);
      };
      c.on("error", (err) => {
        c.destroy();
        fail(err);
      });
      // keep: a conexão do escritor fechou sem resposta; a entrega é incerta e não há o que esperar até o prazo.
      c.on("close", () => fail(new Error("conexão com o worker fechou antes da resposta")));
      c.on("data", (d) => onData(d));
    };
    const onData = (d: Buffer): void => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const rec = parseLine(line);
        if (rec?.type !== "response" || rec.id !== id) continue;
        done = true;
        clearTimeout(timer);
        // keep: a resposta já chegou inteira; destroy libera o socket na hora (end só fecha a escrita e deixa a conexão aberta).
        writer?.destroy();
        if (rec.success === true) resolve();
        else reject(new Error(`worker recusou o envio: ${rec.error ?? "motivo não informado"}`));
        return;
      }
    };
    attempt();
  });
}

function parseLine(line: string): { id?: string; type?: string; success?: boolean; error?: string } | null {
  try {
    return JSON.parse(line) as { id?: string; type?: string; success?: boolean; error?: string };
  } catch {
    return null;
  }
}
