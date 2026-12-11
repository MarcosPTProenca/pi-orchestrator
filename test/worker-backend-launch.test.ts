import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness } from "./fakes.ts";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";
import { delegateHeadless, launcherFor } from "./fixtures/headless-worker.ts";

// keep: o caminho headless lança o worker dentro do bwrap (o shim é o embrulho do pi), sem tocar o Herdr.
test("headless: o comando do worker roda dentro do bwrap e aponta o socket da tarefa", async () => {
  // keep: dry-run grava o comando; o socket falso aceita o brief, como o shim real faria.
  const headlessBackend = new HeadlessWorkerBackend(true);
  const fixture = launcherFor(null);
  const launcher = {
    launch: async (input: { taskId: string; taskDir: string; command: string[]; piArgs: string[]; cwd?: string }) => {
      await fixture.launch(input);
      return headlessBackend.launch(input);
    },
    stop: (taskId: string) => fixture.stop(taskId),
  };
  const h = makeHarness({ extra: { launcher } });
  const t = await delegateHeadless(h);
  const launch = headlessBackend.recorded[0];
  await fixture.stop(t.task_id);
  assert.ok(launch, "o backend headless registra o lançamento");
  assert.match(launch.command, /^bwrap --bind \/ \//, "o worker headless nasce dentro do bwrap");
  assert.ok(launch.command.includes(`${t.task_dir}/worker.sock`), "o socket fica na pasta da tarefa");
  assert.match(launch.command, /headless-runner/, "o embrulho é o runner do shim");
});
