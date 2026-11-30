import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerFields } from "../scripts/usage-real-pi.ts";

test("workerFields combines report fields with the usage summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-fields-"));
  try {
    writeFileSync(
      join(dir, "usage.json"),
      JSON.stringify({
        turns: [
          {
            trigger: "user",
            provider: "openai",
            model: "model-a",
            durationMs: 250,
            ok: false,
            totalTokens: 12,
            cost: 0.5,
          },
        ],
      }),
    );
    writeFileSync(join(dir, "report.json"), JSON.stringify({ status: "done", source: "orch_report" }));
    assert.deepEqual(workerFields(dir), {
      usage_json_written: true,
      report_status: "done",
      report_source: "orch_report",
      turns: 1,
      failed: 1,
      unknown_status: 0,
      duration_ms_total: 250,
      duration_samples: 1,
      cost: 0.5,
      by_model: { "model-a": 1 },
      by_trigger: { user: 1 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workerFields reports missing worker files without throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-fields-empty-"));
  try {
    assert.deepEqual(workerFields(dir), {
      usage_json_written: false,
      report_status: null,
      report_source: null,
      turns: 0,
      failed: 0,
      unknown_status: 0,
      duration_ms_total: 0,
      duration_samples: 0,
      cost: 0,
      by_model: {},
      by_trigger: {},
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
