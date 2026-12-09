import { connect } from "node:net";

// keep: cliente JSONL do socket do worker: envia um registro e devolve a primeira linha de resposta.
export function sendToShim(sock: string, record: object): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    let buf = "";
    c.on("connect", () => c.write(`${JSON.stringify(record)}\n`));
    c.on("data", (d) => {
      buf += d.toString("utf8");
      const i = buf.indexOf("\n");
      if (i >= 0) {
        c.end();
        resolve(buf.slice(0, i));
      }
    });
    c.on("error", reject);
  });
}
