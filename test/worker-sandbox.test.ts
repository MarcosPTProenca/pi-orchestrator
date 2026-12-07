import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerSandboxArgs } from "../src/shared/worker-sandbox.ts";
import { readReview } from "../src/shared/review-verdict.ts";
import { reviewVerdictJson } from "./review-fixtures.ts";

test(
  "worker sandbox protects orchestrator state and ticket, while task reports stay writable (#308)",
  { skip: process.platform !== "linux" },
  () => {
    const stateDir = mkdtempSync(join(tmpdir(), "orch-sandbox-"));
    const taskDir = join(stateDir, "tasks", "t-test");
    mkdirSync(taskDir, { recursive: true });
    const state = join(stateDir, "state.json");
    const ticket = join(taskDir, "ticket.json");
    const report = join(taskDir, "report.json");
    const reviewedSha = "a".repeat(40);
    const pr = { owner: "owner", name: "repo", number: 1 };
    const hookLog = join(stateDir, "reviews", "hook.log");
    writeFileSync(state, "state-original");
    writeFileSync(ticket, "ticket-original");
    try {
      const source = `
      import { recordReviewVerdict } from ${JSON.stringify(new URL("../src/shared/review-verdict.ts", import.meta.url).href)};
      const fs = await import("node:fs");
      for (const path of [${JSON.stringify(state)}, ${JSON.stringify(ticket)}]) {
        let blocked = false;
        try { fs.writeFileSync(path, "forged"); }
        catch (error) { blocked = error.code === "EROFS" || error.code === "EACCES"; }
        if (!blocked) process.exit(9);
        fs.readFileSync(path);
      }
      fs.writeFileSync(${JSON.stringify(report)}, "worker-report");
      recordReviewVerdict(${JSON.stringify(stateDir)}, ${JSON.stringify(pr)}, ${JSON.stringify(reviewVerdictJson(reviewedSha))}, ${JSON.stringify(reviewedSha)}, false);
      fs.appendFileSync(${JSON.stringify(hookLog)}, "hook-event\\n");
    `;
      const args = workerSandboxArgs(stateDir, taskDir, [
        process.execPath,
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        source,
      ]);
      execFileSync(args[0], args.slice(1), { stdio: "pipe", timeout: 10_000 });
      assert.equal(readFileSync(state, "utf8"), "state-original");
      assert.equal(readFileSync(ticket, "utf8"), "ticket-original");
      assert.equal(readFileSync(report, "utf8"), "worker-report");
      assert.equal(readReview(stateDir, pr, reviewedSha)?.verdict, "approve");
      assert.equal(readFileSync(hookLog, "utf8"), "hook-event\n");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  },
);

test(
  "worker sandbox supports the detached bash process used by Pi (#308)",
  { skip: process.platform !== "linux" },
  () => {
    const stateDir = mkdtempSync(join(tmpdir(), "orch-sandbox-bash-"));
    const taskDir = join(stateDir, "tasks", "t-test");
    mkdirSync(taskDir, { recursive: true });
    try {
      const source = `
        const { spawn } = await import("node:child_process");
        const child = spawn("/bin/bash", ["-c", "printf bash-ok"], {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { output += chunk; });
        child.on("error", (error) => { console.error(error.code); process.exitCode = 1; });
        child.on("close", (code) => {
          if (code !== 0 || output !== "bash-ok") process.exitCode = 2;
        });
      `;
      const args = workerSandboxArgs(stateDir, taskDir, [process.execPath, "--input-type=module", "-e", source]);
      execFileSync(args[0], args.slice(1), { stdio: "pipe", timeout: 10_000 });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  },
);

test("worker sandbox refuses a task directory outside orchestrator state", () => {
  assert.throws(() => workerSandboxArgs("/tmp/state", "/tmp/task", ["true"]), /dentro do estado/);
});

test(
  "worker sandbox runs ssh without failing on /etc/ssh/ssh_config.d ownership",
  { skip: process.platform !== "linux" },
  () => {
    const stateDir = mkdtempSync(join(tmpdir(), "orch-ssh-sandbox-"));
    const taskDir = join(stateDir, "tasks", "t-ssh");
    mkdirSync(taskDir, { recursive: true });
    try {
      const args = workerSandboxArgs(stateDir, taskDir, ["ssh", "-G", "github.com"]);
      const out = execFileSync(args[0], args.slice(1), { encoding: "utf8", stdio: "pipe", timeout: 10_000 });
      assert.match(out, /^hostname github\.com$/m);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  },
);
