import { rmSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import orchestratorExtension, { type PrGateway } from "../src/orchestrator/extension.ts";
import { prSessionFixture } from "./fixtures/pr-session.ts";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

// keep: RED do gateway de GitHub: com um gateway injetado, a consulta de PR deve usar o gateway e não o gh do PATH.
test("gateway injetado substitui o gh na consulta de PR da sessão", async () => {
  const { root, stateDir, project } = prSessionFixture(200);

  const calls: string[] = [];
  const stateOf = (number: number) =>
    Promise.resolve({
      number,
      state: "OPEN" as const,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      headRefOid: "a".repeat(40),
      checks: [],
    });
  const gateway: PrGateway = {
    fetchPrState: (_remote, number) => {
      calls.push(`fetch:${number}`);
      return stateOf(number);
    },
    fetchPrStateAt: (_projectPath, pr) => {
      calls.push(`fetchAt:${pr.number}`);
      return stateOf(pr.number);
    },
  };

  // keep: herdr falso mantém a aba viva; sem ele forgetDeadTabs zera o tab_id e a PR nunca é consultada.
  const fakeBin = resolve("test/fixtures/fake-gh");
  const envBefore = { PI_ORCH_STATE_DIR: process.env.PI_ORCH_STATE_DIR, PATH: process.env.PATH };
  process.env.PI_ORCH_STATE_DIR = stateDir;
  process.env.PATH = `${fakeBin}:${process.env.PATH ?? ""}`;
  const handlers = new Map<string, Handler[]>();
  const pi = new Proxy({} as ExtensionAPI, {
    get: (_t, prop) =>
      prop === "on" ? (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]) : () => undefined,
  });
  try {
    orchestratorExtension(pi, { github: gateway });
    for (const h of handlers.get("session_start") ?? [])
      await h({}, { cwd: project, sessionManager: { getEntries: () => [] } });
    assert.deepEqual(calls, ["fetch:200"], "a consulta da PR deve passar pelo gateway injetado");
  } finally {
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, {});
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
