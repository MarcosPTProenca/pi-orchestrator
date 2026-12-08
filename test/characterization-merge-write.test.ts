import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorExtension, { type PrGateway } from "../src/orchestrator/extension.ts";
import { prSessionFixture, recordingGateway, startPrSession, type CapturedTool } from "./fixtures/pr-session.ts";
import { greenPr, recordingMergeGithub, withFakeGh } from "./fixtures/merge-gate-fakes.ts";
import { recordReviewVerdict, type PrRef } from "../src/shared/review-verdict.ts";
import { MergePolicyStore, defaultMergePolicy } from "../src/shared/merge-policy.ts";
import { Store } from "../src/shared/store.ts";
import { reviewVerdictJson } from "./review-fixtures.ts";

// keep: caracterização dos pontos de escrita da PR (573 merge gate e 666-667 orch_merge): o merge sai pelo gateway, com os argumentos certos, e nunca por um gh real.
const HEAD = "a".repeat(40);
const REPO = "acme/app";
const PR: PrRef = { owner: "acme", name: "app", number: 200 };

// keep: JSON GraphQL que o fetchPrState lê do gh falso: PR aberta, mesclável e com check "test" verde no HEAD.
const prJson = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        number: 200,
        state: "OPEN",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        headRefOid: HEAD,
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "test",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                        checkSuite: { databaseId: 1 },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
  },
});

const openState = (n: number) => ({
  number: n,
  state: "OPEN" as const,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  headRefOid: HEAD,
  checks: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
});

// keep: monta a sessão de PR com fake gh, roda a preparação antes do start, executa o corpo e restaura tudo no fim, mesmo se o teste falhar.
async function withMergeSession(
  opts: { gateway?: PrGateway; setup?: (stateDir: string) => void },
  body: (ghLog: string, session: ReturnType<typeof startPrSession>) => Promise<void> | void,
): Promise<void> {
  const { root, stateDir, project } = prSessionFixture(200);
  const logDir = mkdtempSync(join(tmpdir(), "merge-write-"));
  const gh = withFakeGh(logDir, prJson);
  opts.setup?.(stateDir);
  const session = startPrSession(stateDir);
  try {
    orchestratorExtension(session.pi, opts.gateway ? { github: opts.gateway } : {});
    await session.startSession(project);
    await body(gh.ghLog, session);
  } finally {
    await session.endSession();
    session.restore();
    gh.restore();
    rmSync(logDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

test("PR aprovada chega ao merge pelo gateway com argumentos corretos, sem gh real", async () => {
  const calls: string[] = [];
  const merges: string[][] = [];
  const gateway: PrGateway = {
    ...recordingGateway(calls, (n) => Promise.resolve({ ...openState(n), checks: [] })),
    // keep: o gateway devolve o MergeGithub fake; a escrita fica registrada em `merges`, sem chamar o gh.
    mergeGithub: (remote) => {
      calls.push(`mergeGithub:${remote}`);
      return recordingMergeGithub(greenPr(REPO, 200, HEAD), merges);
    },
  };
  const setup = (stateDir: string) => {
    // keep: a tarefa precisa de auto_merge gravado pelo orquestrador e de um plano que cubra src/x.ts, senão o escopo bloqueia antes do merge.
    new Store(join(stateDir, "state.json")).mutate((s) => {
      const t = s.tasks["t-abcd1234"] as unknown as Record<string, unknown>;
      t.auto_merge = true;
      t.branch = "feat/x";
    });
    writeFileSync(
      join(stateDir, "tasks", "t-abcd1234", "implementation-plan.json"),
      JSON.stringify({ task_id: "t-abcd1234", steps: [{ files: ["src/x.ts"] }] }),
    );
    // keep: política e revisão ficam no stateDir da sessão; o fake gh registra tudo, então um gh pr merge real apareceria no log.
    new MergePolicyStore(join(stateDir, "merge-policy")).save({ ...defaultMergePolicy(REPO), auto_merge: true });
    recordReviewVerdict(stateDir, PR, reviewVerdictJson(HEAD, "approve"), HEAD, false);
  };
  await withMergeSession({ gateway, setup }, (ghLog) => {
    assert.ok(
      calls.includes("mergeGithub:git@github.com:acme/app.git"),
      `o merge deve usar o gateway; chamadas: ${calls.join(",") || "nenhuma"}`,
    );
    assert.equal(merges.length, 1, "uma escrita de merge esperada");
    const args = merges[0] ?? [];
    assert.deepEqual(args.slice(0, 3), ["pr", "merge", "200"]);
    assert.ok(args.includes("--auto") && args.includes("--squash"), "merge automático em squash");
    assert.ok(args.includes("--match-head-commit") && args.includes(HEAD), "merge preso ao head revisado");
    assert.ok(!args.includes("--admin"), "nunca --admin");
    assert.equal(readFileSync(ghLog, "utf8").includes("pr merge"), false, "nenhum gh pr merge real deve rodar");
  });
});

test("CARACTERIZAÇÃO: orch_merge de PR verde chama gh pr merge com o head revisado", async () => {
  await withMergeSession({}, async (ghLog, session) => {
    const merge: CapturedTool | undefined = session.tools().get("orch_merge");
    if (!merge) throw new Error("orch_merge deve estar registrado");
    const out = await merge.execute("char", { task_id: "t-abcd1234" });
    assert.match(JSON.stringify(out), /merged/, "o retorno deve reportar a PR mesclada");
    const calls = readFileSync(ghLog, "utf8").trim().split("\n");
    assert.ok(
      calls.includes(`pr merge 200 --repo acme/app --squash --match-head-commit ${HEAD}`),
      `argv do gh pr merge fora do esperado; chamadas: ${calls.join(" | ")}`,
    );
  });
});

test("orch_merge manda o merge ao gateway injetado, sem gh pr merge real", async () => {
  const calls: string[] = [];
  const merged: string[][] = [];
  const gateway: PrGateway = {
    ...recordingGateway(calls, (n) => Promise.resolve(openState(n))),
    // keep: o gateway registra o merge em `merged` e devolve sucesso; nenhum gh real escreve na PR.
    runMerge: (args) => {
      merged.push(args);
      return Promise.resolve("ok");
    },
  };
  await withMergeSession({ gateway }, async (ghLog, session) => {
    const merge: CapturedTool | undefined = session.tools().get("orch_merge");
    if (!merge) throw new Error("orch_merge deve estar registrado");
    await merge.execute("char", { task_id: "t-abcd1234" });
    assert.deepEqual(merged, [["pr", "merge", "200", "--repo", "acme/app", "--squash", "--match-head-commit", HEAD]]);
    assert.equal(readFileSync(ghLog, "utf8").includes("pr merge"), false, "nenhum gh pr merge real deve rodar");
  });
});
