import { test } from "node:test";
import assert from "node:assert/strict";
import { isCard } from "../src/shared/always-on-contracts.ts";

const base = { lifecycle_id: "lc-1", offer_id: "of-1", project_id: "p", title: "t" };

test("isCard aceita tipos canônicos com lifecycle_id e offer_id", () => {
  for (const type of ["Decision", "Merge", "Note", "Attention"]) {
    assert.equal(isCard({ ...base, type }), true, type);
  }
});

test("isCard recusa tipo desconhecido e ids vazios (replay precisa de chave estável)", () => {
  assert.equal(isCard({ ...base, type: "Alert" }), false);
  assert.equal(isCard({ ...base, type: "Note", lifecycle_id: "" }), false);
  assert.equal(isCard({ ...base, type: "Note", offer_id: undefined }), false);
  assert.equal(isCard(null), false);
});

// keep: os tipos de contrato só são consumidos pela F1; este teste os usa para o knip e fixa a forma esperada.
import type {
  CardType,
  DaemonEvent,
  MediaAttachment,
  Wake,
  WakeKind,
  WorkerHandle,
} from "../src/shared/always-on-contracts.ts";

test("contratos da F0 têm a forma usada pelo daemon (Wake, MediaAttachment, WorkerHandle, DaemonEvent)", () => {
  const wake: Wake = {
    key: "k",
    kind: "worker_stalled",
    project_id: "p",
    task_id: "t",
    created_at: "2026-12-08T00:00:00Z",
  };
  const media: MediaAttachment = { sha256: "a".repeat(64), mime: "image/png", bytes: 10, role: "before" };
  const handle: WorkerHandle = { backend: "headless", task_id: "t", pid: 1, proc_start_ticks: "123", pane: null };
  const events: DaemonEvent[] = [
    { type: "wake", wake },
    { type: "worker", handle },
  ];
  const kinds: WakeKind[] = [wake.kind];
  const types: CardType[] = ["Decision"];
  assert.deepEqual(kinds, ["worker_stalled"]);
  assert.deepEqual(types, ["Decision"]);
  assert.equal(events[0]?.type, "wake");
  assert.equal(media.role, "before");
  assert.equal(handle.backend, "headless");
});
