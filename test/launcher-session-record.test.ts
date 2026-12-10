import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// keep: #392, reabrir com --session deve usar o runtime e o modelo gravados ao lado da sessão, não o padrão do launcher.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function launch(args: string[], env: Record<string, string> = {}, record?: string) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-record-"));
  const stub = join(root, "stub");
  mkdirSync(stub);
  writeFileSync(join(stub, "pi"), '#!/usr/bin/env bash\necho "PI ARGS: $*"\n');
  chmodSync(join(stub, "pi"), 0o755);
  const session = join(root, "s.jsonl");
  if (record !== undefined) writeFileSync(`${session}.launch`, record);
  const res = spawnSync(join(repoRoot, "bin", "pi-factory"), ["--session", session, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${stub}:/usr/bin:/bin`,
      HOME: root,
      HERDR_ENV: "1",
      HERDR_PANE_ID: "x",
      PI_ORCH_NO_SYNC: "1",
      ...env,
    },
  });
  return res.stdout.trim().split("\n").pop() ?? "";
}

test("#392: --session sem variáveis reabre com o runtime gravado (legacy)", () => {
  const out = launch([], {}, "runtime=legacy\nmodel=\n");
  assert.doesNotMatch(out, /durable-ext/);
  assert.doesNotMatch(out, /pi-orch-durable/);
});

test("#392: --session sem gravação mantém o padrão durable", () => {
  const out = launch([]);
  assert.match(out, /durable-ext\.ts/);
  assert.match(out, /--model pi-orch-durable\/orchestrator/);
});

test("#392: PI_ORCH_RUNTIME explícito prevalece sobre a gravação", () => {
  const out = launch([], { PI_ORCH_RUNTIME: "durable" }, "runtime=legacy\nmodel=\n");
  assert.match(out, /durable-ext\.ts/);
});

test("#392: --model explícito prevalece sobre o modelo gravado", () => {
  const out = launch(["--model", "x/y"], {}, "runtime=durable\nmodel=pi-orch-durable/orchestrator\n");
  assert.match(out, /--model x\/y/);
  assert.doesNotMatch(out, /pi-orch-durable\/orchestrator/);
});
