import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRunnerArgs } from "../src/worker/headless-runner-args.ts";

// keep: RED do encadeamento: o orquestrador passa "pi" e depois os argumentos; o runner não pode repassar "pi" como argumento do próprio pi.
test("runner separa o socket dos argumentos do pi sem duplicar o executável", () => {
  const parsed = parseRunnerArgs(["/t/worker.sock", "pi", "--mode", "rpc", "--no-session"]);
  assert.equal(parsed.socketPath, "/t/worker.sock");
  assert.deepEqual(parsed.piArgs, ["--mode", "rpc", "--no-session"], "piArgs são só os argumentos, sem o executável");
});
