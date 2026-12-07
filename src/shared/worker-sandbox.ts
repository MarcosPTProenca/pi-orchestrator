import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve, sep } from "node:path";

const SSH_CONFIG_DROPIN_DIR = "/etc/ssh/ssh_config.d";

export function workerSandboxArgs(stateDir: string, taskDir: string, command: string[]): string[] {
  if (process.platform !== "linux") throw new Error("workers exigem isolamento de filesystem Linux (bubblewrap)");
  const state = resolve(stateDir);
  const task = resolve(taskDir);
  if (!task.startsWith(`${state}${sep}`))
    throw new Error("a pasta da tarefa precisa ficar dentro do estado do orquestrador");
  if (!existsSync(state) || !existsSync(task))
    throw new Error("estado e pasta da tarefa precisam existir antes do isolamento");
  try {
    execFileSync("bwrap", ["--bind", "/", "/", "--", "true"], { stdio: "ignore", timeout: 5_000 });
  } catch {
    throw new Error("bubblewrap (bwrap) é obrigatório para iniciar workers com o estado do orquestrador protegido");
  }

  const ticket = resolve(task, "ticket.json");
  const reviews = resolve(state, "reviews");
  mkdirSync(reviews, { recursive: true });
  return [
    "bwrap",
    "--bind",
    "/",
    "/",
    "--dev",
    "/dev",
    // keep: em bwrap unprivileged os arquivos root do host viram nobody; OpenSSH exige que drop-ins em /etc/ssh/ssh_config.d pertençam a root ou ao usuário atual.
    ...(existsSync(SSH_CONFIG_DROPIN_DIR) ? ["--tmpfs", SSH_CONFIG_DROPIN_DIR] : []),
    "--ro-bind",
    state,
    state,
    "--bind",
    reviews,
    reviews,
    "--bind",
    task,
    task,
    ...(existsSync(ticket) ? ["--ro-bind", ticket, ticket] : []),
    "--",
    ...command,
  ];
}
