import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeLaunchRecord, launchRecordText } from "../src/shared/launch-record.ts";

// keep: #392, o formato é o mesmo que bin/pi-factory lê com sed (runtime=, model=).
test("#392: texto do registro tem runtime e model, uma chave por linha", () => {
  assert.equal(launchRecordText("legacy", undefined), "runtime=legacy\nmodel=\n");
  assert.equal(
    launchRecordText("durable", { provider: "pi-orch-durable", id: "orchestrator" }),
    "runtime=durable\nmodel=pi-orch-durable/orchestrator\n",
  );
});

test("#392: writeLaunchRecord grava <sessão>.launch e ignora sessão ausente", () => {
  const dir = mkdtempSync(join(tmpdir(), "launch-rec-"));
  const session = join(dir, "s.jsonl");
  writeLaunchRecord(session, "durable", { provider: "p", id: "m" });
  assert.equal(readFileSync(`${session}.launch`, "utf8"), "runtime=durable\nmodel=p/m\n");
  assert.doesNotThrow(() => writeLaunchRecord(undefined, "durable", undefined));
});
