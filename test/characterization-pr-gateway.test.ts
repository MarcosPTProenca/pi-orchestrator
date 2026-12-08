import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import orchestratorExtension from "../src/orchestrator/extension.ts";
import { prSessionFixture } from "./fixtures/pr-session.ts";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

// keep: caracterização do bloco PR pelo entry point. gh falso via PATH (test/fixtures/fake-gh); tempo e estado vêm de arquivos temporários.
function prFixture(number: number): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number,
          state: "OPEN",
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          headRefOid: "a".repeat(40),
          commits: { nodes: [] },
        },
      },
    },
  });
}

test("CARACTERIZAÇÃO: tarefa com PR aberta é consultada no GitHub ao iniciar a sessão", async () => {
  const { root, stateDir, project } = prSessionFixture(200);
  const prJson = join(root, "pr.json");
  const log = join(root, "gh.log");
  writeFileSync(prJson, prFixture(200));

  const bin = resolve("test/fixtures/fake-gh");
  const overrides: Record<string, string> = {
    PI_ORCH_STATE_DIR: stateDir,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    FAKE_GH_PR_JSON: prJson,
    FAKE_GH_LOG: log,
  };
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const handlers = new Map<string, Handler[]>();
  try {
    const pi = new Proxy({} as ExtensionAPI, {
      get: (_t, prop) =>
        prop === "on" ? (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]) : () => undefined,
    });
    orchestratorExtension(pi);
    const sessionStart = handlers.get("session_start") ?? [];
    for (const h of sessionStart) await h({}, { cwd: project, sessionManager: { getEntries: () => [] } });
    const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
    // keep: a consulta carrega owner, repo e número da PR da URL da tarefa (acme/app#200); sem isso a caracterização aceitaria uma PR errada.
    assert.match(calls, /api graphql/, "o runtime deve consultar a PR no GitHub ao iniciar a sessão");
    assert.match(calls, /-F owner=acme/, "a consulta deve usar o owner da PR");
    assert.match(calls, /-F name=app/, "a consulta deve usar o repositório da PR");
    assert.match(calls, /-F n=200/, "a consulta deve usar o número da PR");
  } finally {
    // keep: encerra o supervisor (timers e hook) para o processo de teste não ficar pendurado.
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, {});
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
