import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness } from "./fakes.ts";
import { HeadlessWorkerBackend } from "../src/worker/headless-backend.ts";

// keep: o caminho headless lança o worker dentro do bwrap (o shim é o embrulho do pi), sem tocar o Herdr.
test("headless: o comando do worker roda dentro do bwrap e aponta o socket da tarefa", async () => {
  const headlessBackend = new HeadlessWorkerBackend(true);
  const h = makeHarness({ extra: { workerBackend: "headless", headlessBackend } });
  const t = await h.orch.delegate({
    project_path: h.project,
    role: "impl",
    request: "x",
    objective: "x",
    mode: "report",
  });
  const launch = headlessBackend.recorded[0];
  assert.ok(launch, "o backend headless registra o lançamento");
  assert.match(launch.command, /^bwrap --bind \/ \//, "o worker headless nasce dentro do bwrap");
  assert.ok(launch.command.includes(`${t.task_dir}/worker.sock`), "o socket fica na pasta da tarefa");
  assert.match(launch.command, /headless-runner/, "o embrulho é o runner do shim");
});
