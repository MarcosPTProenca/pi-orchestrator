import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHarness, writeReport, type Harness } from "../fakes.ts";
import type { WorkerBackend } from "../../src/shared/always-on-contracts.ts";
import { Store } from "../../src/shared/store.ts";

// keep: launcher falso que grava worker.pid como o shim faria, para o lançamento não esperar o timeout.
// keep: mensagens que o worker falso recebeu, em ordem; o teste lê daqui em vez de subir outro socket.
export const receivedMessages: Array<{ id: string; type: string; message?: string }> = [];

// keep: sobe o socket do worker falso na pasta da tarefa e responde a cada linha com o handler dado; devolve o servidor para fechar depois.
function listenWorkerSocket(
  taskDir: string,
  onLine: (rec: { id: string; type: string; message?: string }, reply: (msg: object) => void) => void,
): Promise<Server> {
  const server = createServer((c) => {
    c.on("data", (d) => {
      const rec = JSON.parse(d.toString().split("\n")[0]) as { id: string; type: string; message?: string };
      onLine(rec, (msg) => c.write(JSON.stringify(msg) + "\n"));
    });
  });
  return new Promise((resolve) => server.listen(join(taskDir, "worker.sock"), () => resolve(server)));
}

// keep: o handler padrão aceita qualquer comando com resposta de sucesso.
const acceptAll = (rec: { id: string; type: string; message?: string }, reply: (msg: object) => void): void => {
  receivedMessages.push(rec);
  reply({ id: rec.id, type: "response", command: rec.type, success: true });
};

export function launcherFor(pid: number | null): WorkerBackend {
  const servers: Server[] = [];
  return {
    launch: async (input: { taskDir: string }) => {
      mkdirSync(input.taskDir, { recursive: true });
      if (pid) writeFileSync(join(input.taskDir, "worker.pid"), `${pid}\n`);
      servers.push(await listenWorkerSocket(input.taskDir, acceptAll));
      return { backend: "headless" as const, task_id: "x", pid, proc_start_ticks: null };
    },
    stop: () => {
      for (const s of servers) s.close();
      return Promise.resolve();
    },
  };
}

// keep: launcher falso com pid do worker e pid do launcher separados (o bwrap é o launcher, o pi é o worker); sobe o socket como o shim.
export function launcherWithPids(workerPid: number, launcherPid: number): WorkerBackend {
  const servers: Server[] = [];
  return {
    launch: async (input: { taskDir: string }) => {
      mkdirSync(input.taskDir, { recursive: true });
      writeFileSync(join(input.taskDir, "worker.pid"), `${workerPid}\n`);
      servers.push(
        await listenWorkerSocket(input.taskDir, (rec, reply) =>
          reply({ id: rec.id, type: "response", command: rec.type, success: true }),
        ),
      );
      return { backend: "headless" as const, task_id: "x", pid: launcherPid, proc_start_ticks: null };
    },
    stop: () => {
      for (const s of servers) s.close();
      return Promise.resolve();
    },
  };
}

// keep: delegação padrão de teste headless (modo report, sem Herdr); o mesmo pedido em todos os testes do lançamento.
export function delegateHeadless(h: Harness) {
  return h.orch.delegate({ project_path: h.project, role: "impl", request: "x", objective: "x", mode: "report" });
}

// keep: sobe um worker headless de mentira (sleep) já lançado pelo orquestrador; sem relatório, para o teste decidir o estado.
export async function launchedHeadless() {
  const worker = spawn("sleep", ["60"], { stdio: "ignore" });
  const launcher = launcherFor(worker.pid ?? null);
  const h = makeHarness({ extra: { launcher } });
  const t = await delegateHeadless(h);
  // keep: close fecha o socket falso e mata o sleep; sem isso o processo do teste não termina.
  const close = async (): Promise<void> => {
    await launcher.stop(t.task_id);
    worker.kill();
  };
  return { worker, h, t, close };
}

// keep: worker headless com a tarefa já em done e ociosa, se pedido pelo stream de turnos.
export async function headlessDoneWorker(turns?: string) {
  const { worker, h, t, close } = await launchedHeadless();
  writeReport(t.task_dir, t.task_id, { status: "done", result: "ok" }, "1");
  await h.orch.refresh(t.task_id);
  new Store(join(h.stateDir, "state.json")).mutate((s) => {
    s.tasks[t.task_id].backend = "headless";
  });
  if (turns !== undefined) writeFileSync(join(t.task_dir, "turns.jsonl"), turns);
  return { worker, h, t, close };
}

// keep: verdadeiro se o processo já não existe (sinal 0 falha com ESRCH).
export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

// keep: launcher falso com socket de comportamento próprio: o teste decide o que o worker responde a cada linha recebida.
export function launcherWithSocket(
  onLine: (rec: { id: string; type: string; message?: string }, reply: (msg: object) => void) => void,
  delayMs = 0,
): WorkerBackend {
  const servers: Server[] = [];
  return {
    launch: (input: { taskDir: string }) => {
      mkdirSync(input.taskDir, { recursive: true });
      writeFileSync(join(input.taskDir, "worker.pid"), `${process.pid}\n`);
      const server = createServer((c) => {
        c.on("data", (d) => {
          const rec = JSON.parse(d.toString().split("\n")[0]) as { id: string; type: string; message?: string };
          const reply = (msg: object): void => {
            setTimeout(() => c.write(JSON.stringify(msg) + "\n"), delayMs);
          };
          onLine(rec, reply);
        });
      });
      servers.push(server);
      return new Promise((resolve) => {
        server.listen(join(input.taskDir, "worker.sock"), () =>
          resolve({ backend: "headless" as const, task_id: "x", pid: process.pid, proc_start_ticks: null }),
        );
      });
    },
    stop: () => {
      for (const s of servers) s.close();
      return Promise.resolve();
    },
  };
}
