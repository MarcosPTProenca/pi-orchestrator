import assert from "node:assert/strict";
import { aggregate, type RunResult, type Scenario } from "../evals/pipeline/engine.ts";

export async function runSetAssertingNoMisfires(
  run: (sc: Scenario) => Promise<RunResult>,
  all: readonly Scenario[],
): Promise<{ results: RunResult[]; m: ReturnType<typeof aggregate> }> {
  const results: RunResult[] = [];
  for (const sc of all) results.push(await run(sc));
  const m = aggregate(results);
  assert.equal(m.improper_merges, 0);
  assert.equal(m.missed_merges, 0);
  assert.equal(m.scenarios, all.length);
  return { results, m };
}

export function assertFreshBootstrap(steps: { outcome: string }[]): void {
  assert.deepEqual(
    steps.map((s) => s.outcome),
    ["feito", "feito"],
  );
}
