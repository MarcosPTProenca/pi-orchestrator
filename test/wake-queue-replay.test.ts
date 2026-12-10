import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WakeQueue } from "../src/orchestrator/wake-queue.ts";

// keep: replay com processo real: o filho enfileira avisos e confirma cada um no stdout só depois de gravado; o pai mata o filho no meio e reabre a fila.
// keep: o que o filho confirmou não pode sumir, nada pode duplicar, e o arquivo tem que continuar JSON válido após o kill.
const TOTAL = 1000;
const KILL_AFTER_ACKS = 60;
const modUrl = new URL("../src/orchestrator/wake-queue.ts", import.meta.url).href;

const child = `
const [mod, file] = process.argv.slice(1);
const { WakeQueue } = await import(mod);
const q = new WakeQueue(file);
for (let i = 0; i < ${TOTAL}; i++) {
  q.enqueue({ lifecycle_id: "lc-" + i, kind: "worker_stalled", task_id: "t-" + (i % 7) });
  if (i % 3 === 0 && i > 0) q.enqueue({ lifecycle_id: "lc-" + (i - 1), kind: "worker_stalled", task_id: "t-x" });
  process.stdout.write("ACK " + i + "\\n");
  await new Promise((r) => setTimeout(r, 2));
}
`;

test("replay com kill: nenhum aviso confirmado se perde, nada duplica, arquivo íntegro", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wq-replay-"));
  const file = join(dir, "wakes.json");
  try {
    const acked = await new Promise<number[]>((resolve, reject) => {
      const p = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child, "--", modUrl, file], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const ids: number[] = [];
      let buf = "";
      p.stdout.setEncoding("utf8");
      p.stdout.on("data", (d: string) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const m = /^ACK (\d+)$/.exec(line);
          if (m) ids.push(Number(m[1]));
          if (ids.length === KILL_AFTER_ACKS) p.kill("SIGKILL");
        }
      });
      p.on("error", reject);
      p.on("exit", () => resolve(ids));
    });
    assert.ok(acked.length >= KILL_AFTER_ACKS, "o filho chegou a confirmar avisos antes do kill");

    // keep: o arquivo cru tem que ser JSON válido; WakeQueue sozinha esconderia corrupção como fila vazia.
    const raw = JSON.parse(readFileSync(file, "utf8")) as { lifecycle_id: string }[];
    const ids = raw.map((e) => e.lifecycle_id);
    assert.equal(new Set(ids).size, ids.length, "nenhum aviso duplicado depois do kill");
    for (const i of acked) assert.ok(ids.includes(`lc-${i}`), `aviso confirmado lc-${i} não pode se perder`);

    // keep: replay: o pai reenfileira a fonte inteira; o resultado tem que ser exatamente o conjunto completo.
    const q = new WakeQueue(file);
    for (let i = 0; i < TOTAL; i++) q.enqueue({ lifecycle_id: `lc-${i}`, kind: "worker_stalled", task_id: null });
    const final = q.pending().map((e) => e.lifecycle_id);
    assert.equal(final.length, TOTAL, "após o replay, exatamente um aviso por fonte");
    assert.equal(new Set(final).size, TOTAL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
