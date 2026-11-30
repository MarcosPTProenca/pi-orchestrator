import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupe, rowOf } from "../scripts/usage-real-pi.ts";

test("rowOf copia tokens e zera o que falta", () => {
  const row = rowOf({ role: "assistant", responseId: "r1", provider: "p" }, { input: 3, cacheRead: 2 });
  assert.equal(row.responseId, "r1");
  assert.equal(row.usage.input, 3);
  assert.equal(row.usage.cacheRead, 2);
  assert.equal(row.usage.output, 0);
  assert.equal(row.usage.totalTokens, 0);
});

test("dedupe conta cada resposta uma vez e usa timestamp quando não há responseId", () => {
  const a = rowOf({ responseId: "r1" }, {});
  const b = rowOf({ responseId: "r1" }, {});
  const c = rowOf({ timestamp: 7 }, {});
  const { naive, uniq } = dedupe([{ rows: [a] }, { rows: [b, c] }]);
  assert.equal(naive.length, 3);
  assert.deepEqual([...uniq.keys()], ["r1", "t:7"]);
});
