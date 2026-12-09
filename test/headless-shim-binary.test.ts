import { test } from "node:test";
import assert from "node:assert/strict";
import { piBinary } from "../src/worker/headless-shim.ts";

// keep: RED do binário do pi: o shim acha o pi fixado no projeto mesmo sem pi no PATH (como no CI).
test("piBinary usa o pi fixado no projeto, sem depender do PATH", () => {
  const bin = piBinary();
  assert.match(bin, /node_modules\/\.bin\/pi$|pi-coding-agent/, "o binário deve vir do projeto, não só do PATH");
});
