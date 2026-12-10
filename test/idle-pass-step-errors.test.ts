import { test } from "node:test";
import assert from "node:assert/strict";
import { runIdlePass } from "../src/orchestrator/factory-core.ts";

// keep: RED: um passo que falha não pode sumir em silêncio; o erro vai para o log e os passos seguintes continuam.
test("falha de passo é registrada no log e não impede os passos seguintes", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  const ran: string[] = [];
  try {
    await runIdlePass({
      readLive: () => Promise.resolve({ tabIds: new Set<string>(), panes: [] }),
      onHerdrFailure: () => undefined,
      onLive: () => undefined,
      steps: [
        () => Promise.reject(new Error("disco cheio ao gravar stall-watch")),
        () => Promise.resolve(void ran.push("segundo")),
      ],
    });
  } finally {
    console.error = original;
  }
  assert.deepEqual(ran, ["segundo"], "o passo seguinte continua");
  assert.equal(logged.length, 1, "a falha é registrada");
  assert.match(logged[0] ?? "", /disco cheio/, "o log traz a causa real");
});
