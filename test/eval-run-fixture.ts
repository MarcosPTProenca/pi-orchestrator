import type { Run } from "../evals/scenarios.ts";

export const run = (calls: Run["calls"]): Run => ({
  calls,
  results: [],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  finalText: "",
  models: new Set(),
});
