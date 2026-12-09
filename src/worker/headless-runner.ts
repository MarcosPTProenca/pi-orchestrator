// keep: entrypoint do worker headless: roda dentro do bwrap, sobe o shim no socket da tarefa e mantém o pi vivo até o socket sumir.
import { HeadlessShim } from "./headless-shim.ts";

const [socketPath, ...piArgs] = process.argv.slice(2);
if (!socketPath) {
  console.error("uso: headless-runner <socket> <args do pi...>");
  process.exit(2);
}
const shim = new HeadlessShim({ socketPath, piArgs });
await shim.start();
// keep: o runner só sai quando o shim para (sinal do orquestrador ou pi encerrado).
const stop = () => void shim.stop().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
