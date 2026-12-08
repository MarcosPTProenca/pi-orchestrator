import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckRunFact, MergeGithub, PrSnapshot } from "../../src/shared/merge-gate.ts";
import { MergePolicyStore, defaultMergePolicy } from "../../src/shared/merge-policy.ts";
import { recordReviewVerdict, type PrRef } from "../../src/shared/review-verdict.ts";
import { reviewVerdictJson } from "../review-fixtures.ts";

// keep: check "test" verde no head dado; é o contexto obrigatório da proteção de branch nos fakes de merge.
export function greenCheckRun(head: string): CheckRunFact {
  return { name: "test", app_slug: "github-actions", head_sha: head, status: "COMPLETED", conclusion: "SUCCESS" };
}

// keep: PR aberta, mesclável e verde no head dado; os overrides trocam só o que o teste precisa.
export function greenPr(repo: string, number: number, head: string, over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    repo,
    number,
    state: "OPEN",
    is_draft: false,
    head_ref: "feat/x",
    head_sha: head,
    base_ref: "master",
    mergeable: "MERGEABLE",
    merge_state_status: "CLEAN",
    auto_merge_enabled: false,
    linked_issue: 7,
    changed_files: 1,
    files: [{ path: "src/x.ts", kind: "modified", additions: 1, deletions: 0 }],
    check_runs: [greenCheckRun(head)],
    ...over,
  };
}

// keep: MergeGithub fake: devolve o snapshot dado e registra cada merge em `merges`; nunca executa merge real.
export function recordingMergeGithub(snap: PrSnapshot | null, merges: string[][]): MergeGithub {
  return {
    snapshot: () =>
      Promise.resolve({
        pr: snap,
        repo: { allow_auto_merge: true, default_branch: "master" },
        protection: { status: "protected", required_contexts: ["test"] },
      }),
    merge: (args) => {
      merges.push(args);
      return Promise.resolve("ok");
    },
  };
}

// keep: fake gh do PATH: registra cada chamada em FAKE_GH_LOG e responde FAKE_GH_PR_JSON; devolve o log e a restauração do ambiente.
export function withFakeGh(logDir: string, prJson: string): { ghLog: string; restore: () => void } {
  const ghLog = join(logDir, "gh.log");
  const jsonFile = join(logDir, "pr.json");
  writeFileSync(ghLog, "");
  writeFileSync(jsonFile, prJson);
  const before = { FAKE_GH_LOG: process.env.FAKE_GH_LOG, FAKE_GH_PR_JSON: process.env.FAKE_GH_PR_JSON };
  process.env.FAKE_GH_LOG = ghLog;
  process.env.FAKE_GH_PR_JSON = jsonFile;
  return {
    ghLog,
    restore: () => {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

// keep: tarefa do fixture pronta para merge automático: plano cobrindo src/x.ts, política com auto_merge e review aprovado no head dado.
export function seedApprovedAutoMerge(stateDir: string, repo: string, pr: PrRef, head: string): void {
  writeFileSync(
    join(stateDir, "tasks", "t-abcd1234", "implementation-plan.json"),
    JSON.stringify({ task_id: "t-abcd1234", steps: [{ files: ["src/x.ts"] }] }),
  );
  new MergePolicyStore(join(stateDir, "merge-policy")).save({ ...defaultMergePolicy(repo), auto_merge: true });
  recordReviewVerdict(stateDir, pr, reviewVerdictJson(head, "approve"), head, false);
}
