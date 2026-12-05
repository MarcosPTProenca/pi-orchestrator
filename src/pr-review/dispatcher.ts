import type { ReviewResult } from "../shared/review.ts";
import { readReview, type PrRef } from "../shared/review-verdict.ts";
import { executePrReview, ghRun, runHeadlessReviewer, type ReviewHookDeps } from "./hook.ts";

export interface ReviewDispatchTarget {
  pr: PrRef;
  url: string;
  cwd: string;
  projectPath?: string;
  taskDir?: string;
  headSha?: string;
}

export interface ReviewDispatcherOptions {
  stateDir: string;
  gh?: ReviewHookDeps["gh"];
  runner?: ReviewHookDeps["runner"];
  log?: ReviewHookDeps["log"];
}

function dispatchKey(pr: PrRef, headSha: string | undefined): string {
  return `${pr.owner}/${pr.name}#${pr.number}@${headSha ?? "unknown"}`;
}

export class ReviewDispatcher {
  private readonly inFlight = new Map<string, Promise<ReviewResult | null>>();
  private readonly deps: ReviewHookDeps;

  constructor(opts: ReviewDispatcherOptions) {
    this.deps = {
      stateDir: opts.stateDir,
      gh: opts.gh ?? ghRun,
      runner: opts.runner ?? runHeadlessReviewer,
      log: opts.log,
    };
  }

  ensureReviewed(
    target: ReviewDispatchTarget,
    onReviewed?: (result: ReviewResult) => Promise<void> | void,
  ): Promise<ReviewResult | null> {
    if (target.headSha) {
      const existing = readReview(this.deps.stateDir, target.pr, target.headSha);
      if (existing) return Promise.resolve(existing);
    }
    const key = dispatchKey(target.pr, target.headSha);
    const active = this.inFlight.get(key);
    if (active) return active;

    const job = this.runOnce(target, onReviewed).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, job);
    return job;
  }

  private async runOnce(
    target: ReviewDispatchTarget,
    onReviewed?: (result: ReviewResult) => Promise<void> | void,
  ): Promise<ReviewResult | null> {
    const out = await executePrReview(this.deps, {
      url: target.url,
      cwd: target.cwd,
      projectPath: target.projectPath,
      taskDir: target.taskDir,
    });
    if (!out) return null;
    await onReviewed?.(out.result);
    return out.result;
  }
}
