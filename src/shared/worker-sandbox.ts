import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

export function workerSandboxArgs(stateDir: string, taskDir: string, command: string[]): string[] {
  if (process.platform !== "linux") throw new Error("workers exigem isolamento de filesystem Linux (bubblewrap)");
  const state = resolve(stateDir);
  const task = resolve(taskDir);
  if (!task.startsWith(`${state}${sep}`))
    throw new Error("a pasta da tarefa precisa ficar dentro do estado do orquestrador");
  if (!existsSync(state) || !existsSync(task))
    throw new Error("estado e pasta da tarefa precisam existir antes do isolamento");
  try {
    execFileSync("bwrap", ["--version"], { stdio: "ignore", timeout: 5_000 });
  } catch {
    throw new Error("bubblewrap (bwrap) é obrigatório para iniciar workers com o estado do orquestrador protegido");
  }

  const ticket = resolve(task, "ticket.json");
  return [
    "bwrap",
    "--bind",
    "/",
    "/",
    "--ro-bind",
    state,
    state,
    "--bind",
    task,
    task,
    ...(existsSync(ticket) ? ["--ro-bind", ticket, ticket] : []),
    "--",
    ...command,
  ];
}
