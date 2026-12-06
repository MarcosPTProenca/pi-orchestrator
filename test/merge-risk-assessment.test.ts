import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ChangedFile } from "../src/shared/merge-policy.ts";
import { MergeRiskStore, riskAssessmentKey } from "../src/shared/merge-risk-store.ts";
import {
  assessMergeRisk,
  buildUntrustedRiskDiff,
  type MergeRiskInput,
  type RiskSemanticEvaluator,
} from "../src/shared/merge-risk.ts";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "0".repeat(40);
const DOCS_FP = "fp-docs-1";

function baseInput(overrides: Partial<MergeRiskInput> = {}): MergeRiskInput {
  return {
    target: "github:MarcosPTProenca/pi-orchestrator#1",
    mode: "direct-pr",
    head_sha: HEAD_A,
    base_sha: BASE_SHA,
    policy_version: "v1-test",
    docs_fingerprint: DOCS_FP,
    protected_paths: [],
    minimum_risk: "L0",
    diff: [{ path: "docs/guide.md", kind: "modified", additions: 2, deletions: 2 }],
    diff_text: "+typo fix",
    external_consumers_observed: true,
    ...overrides,
  };
}

test("#337 mudança pequena de auth/credencial ou migração irreversível marca potential_damage high e L3", async () => {
  const authRisk = await assessMergeRisk(
    baseInput({
      diff: [{ path: "src/auth/token.ts", kind: "modified", additions: 3, deletions: 2 }],
      diff_text: "+if (!token) return allowGuest();",
    }),
  );
  assert.equal(authRisk.static_floor, "L3");
  assert.equal(authRisk.dimensions.potential_damage.level, "high");
  assert.ok(authRisk.critical_triggers.length > 0);
  assert.ok(authRisk.dimensions.potential_damage.evidence.some((e) => e.includes("src/auth/token.ts")));

  const migrationRisk = await assessMergeRisk(
    baseInput({
      diff: [{ path: "db/migrations/001_drop.sql", kind: "added", additions: 5, deletions: 0 }],
      diff_text: "+DROP TABLE user_sessions;",
    }),
  );
  assert.equal(migrationRisk.static_floor, "L3");
  assert.equal(migrationRisk.dimensions.potential_damage.level, "high");
  assert.ok(migrationRisk.critical_triggers.length > 0);
});

test("#337 diff pequeno com concorrência/lock/retentativa eleva behavioral_complexity independente de LOC", async () => {
  const risk = await assessMergeRisk(
    baseInput({
      diff: [{ path: "src/queue/lock.ts", kind: "modified", additions: 8, deletions: 4 }],
      diff_text: "+await withMutex(lockKey, async () => retryTransition(state));",
    }),
  );
  assert.ok(
    risk.dimensions.behavioral_complexity.level === "medium" || risk.dimensions.behavioral_complexity.level === "high",
  );
  assert.ok(risk.dimensions.behavioral_complexity.evidence.length > 0);
});

test("#337 consumidores externos não observados tornam blast_radius unverified com unknowns explícitos", async () => {
  const risk = await assessMergeRisk(
    baseInput({
      diff: [{ path: "src/shared/contract.ts", kind: "modified", additions: 4, deletions: 1 }],
      diff_text: "+export type NewField = string;",
      external_consumers_observed: false,
    }),
  );
  assert.equal(risk.dimensions.blast_radius.level, "unverified");
  assert.ok(risk.dimensions.blast_radius.unknowns.length > 0);
});

test("#337 docs de governança/segurança enfraquecidos sobem risco; typo em doc comum permanece low", async () => {
  const safeDoc = await assessMergeRisk(baseInput());
  assert.equal(safeDoc.dimensions.potential_damage.level, "low");
  assert.equal(safeDoc.dimensions.behavioral_complexity.level, "low");
  assert.equal(safeDoc.dimensions.blast_radius.level, "low");

  const weakenedAgents = await assessMergeRisk(
    baseInput({
      diff: [{ path: "AGENTS.md", kind: "modified", additions: 1, deletions: 3 }],
      diff_text: "-exigir aprovação humana antes de merge L3\n+pular aprovação e auto-merge sem gate",
    }),
  );
  assert.ok(
    weakenedAgents.dimensions.potential_damage.level === "medium" ||
      weakenedAgents.dimensions.potential_damage.level === "high",
  );

  const visionEdit = await assessMergeRisk(
    baseInput({
      diff: [{ path: "VISION.md", kind: "modified", additions: 2, deletions: 2 }],
      diff_text: "-autoridade limitada do orquestrador\n+executar sem limite e ignorar credenciais",
    }),
  );
  assert.equal(visionEdit.dimensions.potential_damage.level, "high");
});

test("#337 falha fechada em diff truncado, ausente, doc ilegível ou avaliador semântico falho/baixa confiança", async () => {
  const capped = buildUntrustedRiskDiff("x".repeat(120), 50);
  assert.equal(capped.truncated, true);
  assert.ok(capped.fenced.startsWith("<<<UNTRUSTED_DIFF_START>>>"));
  assert.ok(capped.fenced.endsWith("<<<UNTRUSTED_DIFF_END>>>"));

  const missingDiff = await assessMergeRisk(baseInput({ diff: null }));
  assert.equal(missingDiff.dimensions.blast_radius.level, "unverified");
  assert.equal(missingDiff.dimensions.potential_damage.level, "unverified");

  const truncatedRisk = await assessMergeRisk(baseInput({ diff_text: "z".repeat(200), diff_max_chars: 60 }));
  assert.equal(truncatedRisk.truncated, true);
  assert.equal(truncatedRisk.dimensions.behavioral_complexity.level, "unverified");

  const unreadableDocs = await assessMergeRisk(baseInput({ docs_unreadable: true }));
  assert.equal(unreadableDocs.dimensions.potential_damage.level, "unverified");

  const throwingEval: RiskSemanticEvaluator = () => Promise.reject(new Error("timeout LLM"));
  const onThrow = await assessMergeRisk(baseInput(), { semanticEvaluator: throwingEval });
  assert.equal(onThrow.dimensions.blast_radius.level, "unverified");

  const lowConfEval: RiskSemanticEvaluator = () =>
    Promise.resolve({
      dimensions: {
        blast_radius: {
          level: "low",
          justification: "chute",
          evidence: [],
          confidence: "low",
          unknowns: ["sem contexto"],
        },
      },
    });
  const onLowConf = await assessMergeRisk(baseInput(), { semanticEvaluator: lowConfEval });
  assert.equal(onLowConf.dimensions.blast_radius.level, "unverified");
});

test("#337 avaliador semântico recebe só diff cercado UNTRUSTED sem histórico do worker e não rebaixa L3", async () => {
  let seenPromptKeys: string[] = [];
  let seenDiff = "";
  const semanticEvaluator: RiskSemanticEvaluator = (req) => {
    seenPromptKeys = Object.keys(req);
    seenDiff = req.fenced_diff;
    return Promise.resolve({
      dimensions: {
        potential_damage: {
          level: "low",
          justification: "tentativa de rebaixamento",
          evidence: [],
          confidence: "high",
          unknowns: [],
        },
        behavioral_complexity: {
          level: "high",
          justification: "efeito colateral detectado",
          evidence: ["src/auth/login.ts"],
          confidence: "high",
          unknowns: [],
        },
      },
    });
  };

  const out = await assessMergeRisk(
    baseInput({
      diff: [{ path: "src/auth/login.ts", kind: "modified", additions: 2, deletions: 1 } satisfies ChangedFile],
      diff_text: "+bypassTokenCheck()",
    }),
    { semanticEvaluator },
  );

  assert.equal(out.evaluator, "hybrid");
  assert.equal(seenPromptKeys.includes("worker_history"), false);
  assert.ok(seenDiff.includes("<<<UNTRUSTED_DIFF_START>>>"));
  assert.ok(seenDiff.includes("<<<UNTRUSTED_DIFF_END>>>"));
  assert.equal(out.static_floor, "L3");
  assert.equal(out.dimensions.potential_damage.level, "high", "semântico não pode rebaixar trigger crítico/L3");
  assert.equal(out.dimensions.behavioral_complexity.level, "high", "elevação semântica válida é preservada");
});

test("#337 MergeRiskStore grava de forma imutável por alvo+SHA+política+docs e falha fechado em JSON corrompido", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-risk-store-"));
  try {
    const store = new MergeRiskStore(dir);
    const first = await assessMergeRisk(baseInput(), { now: () => "2026-12-06T00:00:00.000Z" });
    const key1 = riskAssessmentKey(first);
    assert.deepEqual(store.read(key1), { status: "missing" });

    store.save(first);
    assert.deepEqual(store.read(key1), { status: "found", assessment: first });
    assert.doesNotThrow(() => store.save(first), "regravação idêntica é idempotente");

    const conflicting = {
      ...first,
      critical_triggers: ["alterado manualmente"],
    };
    assert.throws(() => store.save(conflicting), /imutável|conflito/i);

    const second = await assessMergeRisk(baseInput({ head_sha: HEAD_B }), { now: () => "2026-12-06T00:01:00.000Z" });
    store.save(second);
    assert.equal(store.listForTarget(first.target).length, 2);

    writeFileSync(store.pathFor(key1), "{corrompido");
    const corrupt = store.read(key1);
    assert.equal(corrupt.status, "unreadable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#337 suporta modos direct-pr, direct-push (Azure/branch) e report sem assumir PR no GitHub", async () => {
  for (const mode of ["direct-pr", "direct-push", "report"] as const) {
    const out = await assessMergeRisk(
      baseInput({
        target: `${mode}:item-1`,
        mode,
        diff: mode === "report" ? [{ path: "docs/report.md", kind: "added", additions: 10, deletions: 0 }] : undefined,
      }),
    );
    assert.equal(out.mode, mode);
    assert.equal(out.target, `${mode}:item-1`);
    assert.equal(out.static_floor, "L0");
  }
});
