// keep: entrypoint do worker headless: roda dentro do bwrap, sobe o shim no socket da tarefa e mantém o pi vivo até o socket sumir.
import { HeadlessShim } from "./headless-shim.ts";
import { parseRunnerArgs } from "./headless-runner-args.ts";

const parsed = parseRunnerArgs(process.argv.slice(2));
if (!parsed.socketPath) {
  console.error("uso: headless-runner <socket> pi <args do pi...>");
  process.exit(2);
}
const shim = new HeadlessShim({ socketPath: parsed.socketPath, piArgs: parsed.piArgs });
await shim.start();
// keep: o runner sai quando o orquestrador manda parar (sinal) ou quando o pi termina; sem o segundo caso o sandbox fica aberto depois do pi morrer.
const stop = () => void shim.stop().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
shim.onExit(stop);
