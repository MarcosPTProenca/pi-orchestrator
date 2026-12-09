import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHarness } from "./fakes.ts";
import { classifyFailure } from "../src/policy/failure.ts";

const MIN = 60_000;

// keep: #394, mesmo passo que o sweep periódico: pane ocioso por 11 min sem relatório.
async function idleFor11Min(h: ReturnType<typeof makeHarness>, t: { task_id: string; pane_id: string }) {
  h.herdr.panesList = h.herdr.panesList.map((p) =>
    p.pane_id === t.pane_id ? { ...p, agent: "pi", agent_status: "idle" } : p,
  );
  await h.orch.refresh(t.task_id);
  h.clock.ms += 11 * MIN;
  await h.orch.refresh(t.task_id);
}

// keep: #394, worker que bateu em cota não é ocioso comum: o motivo gravado precisa dizer cota para o orquestrador relançar com outro modelo.
test("#394: worker parado após cota falha com motivo de cota, não só com 'ocioso'", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({ project_path: h.project, role: "a", request: "x", objective: "y", mode: "report" });
  const sessionFile = join(mkdtempSync(join(tmpdir(), "sess-394-")), "session.jsonl");
  const quotaLine = {
    type: "message",
    message: { role: "assistant", errorMessage: "Claude quota exceeded — rate limit (five_hour)" },
  };
  writeFileSync(sessionFile, JSON.stringify(quotaLine) + "\n");
  writeFileSync(join(t.task_dir, "session.txt"), sessionFile);
  await idleFor11Min(h, t);
  const after = h.orch.get(t.task_id);
  assert.equal(after.status, "failed");
  assert.equal(classifyFailure(after.error ?? ""), "quota", `motivo gravado: ${after.error}`);
});

test("#394: worker ocioso sem erro de cota mantém a mensagem de ociosidade", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({ project_path: h.project, role: "a", request: "x", objective: "y", mode: "report" });
  await idleFor11Min(h, t);
  assert.match(h.orch.get(t.task_id).error ?? "", /ocioso/);
});
