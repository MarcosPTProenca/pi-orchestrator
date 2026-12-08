import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FactoryCore } from "../src/orchestrator/factory-core.ts";
import type { EventSink } from "../src/policy/event-policy.ts";
import type { TaskRecord } from "../src/shared/contract.ts";
import { Store } from "../src/shared/store.ts";
import type { PrRef } from "../src/shared/review-verdict.ts";
import { prSessionFixture, startPrSession } from "./fixtures/pr-session.ts";
import { greenPr, recordingMergeGithub, seedApprovedAutoMerge } from "./fixtures/merge-gate-fakes.ts";

// keep: seam da F1: o núcleo do orquestrador (FactoryCore) roda sem ExtensionAPI; o teste fala com ele direto, sem pi.
const HEAD = "a".repeat(40);
const REPO = "acme/app";
const PR: PrRef = { owner: "acme", name: "app", number: 200 };
const SOURCE = "https://github.com/acme/app/pull/200";

test("FactoryCore sem ExtensionAPI: PR aprovada chega ao merge pelo gateway injetado", async () => {
  const { root, stateDir } = prSessionFixture(200);
  const session = startPrSession(stateDir);
  try {
    // keep: a tarefa precisa de auto_merge gravado e de um plano que cubra src/x.ts; sem isso o escopo bloqueia o merge.
    const store = new Store(join(stateDir, "state.json"));
    store.mutate((s) => {
      const t = s.tasks["t-abcd1234"] as unknown as Record<string, unknown>;
      t.auto_merge = true;
      t.branch = "feat/x";
    });
    const task: TaskRecord = store.load().tasks["t-abcd1234"];
    seedApprovedAutoMerge(stateDir, REPO, PR, HEAD);

    const merges: string[][] = [];
    const calls: string[] = [];
    const sent: unknown[] = [];
    // keep: sink sem pi: registra o que o núcleo emitiria; nenhum método do Pi é necessário.
    const sink: EventSink = {
      sendMessage: (msg) => sent.push(msg),
      appendEntry: (_type, data) => sent.push(data),
    };
    const github = {
      fetchPrState: (_remote: string, n: number) => {
        calls.push(`fetch:${n}`);
        return Promise.resolve({
          number: n,
          state: "OPEN" as const,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          headRefOid: HEAD,
          checks: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
        });
      },
      fetchPrStateAt: () => Promise.reject(new Error("não previsto neste teste")),
      mergeGithub: () => {
        calls.push("mergeGithub");
        return recordingMergeGithub(greenPr(REPO, 200, HEAD), merges);
      },
      runMerge: () => Promise.reject(new Error("merge manual não previsto neste teste")),
    };

    const core = new FactoryCore(sink, github);
    await core.checkPr(task, SOURCE, { owner: "acme", name: "app", number: 200 });

    assert.ok(calls.includes("mergeGithub"), `o merge deve usar o gateway; chamadas: ${calls.join(",")}`);
    assert.equal(merges.length, 1, "uma escrita de merge esperada");
    assert.ok(merges[0]?.includes("--match-head-commit") && merges[0]?.includes(HEAD), "merge preso ao head revisado");
    assert.ok(!merges[0]?.includes("--admin"), "nunca --admin");
  } finally {
    session.restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("factory-core.ts não importa o tipo do Pi (ExtensionAPI)", () => {
  const src = readFileSync(new URL("../src/orchestrator/factory-core.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /@earendil-works\/pi-coding-agent/);
  assert.doesNotMatch(src, /ExtensionAPI/);
});
