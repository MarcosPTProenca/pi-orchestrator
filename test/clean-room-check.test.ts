import { readJson } from "./fakes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");

test("clean-room check is exposed and runs setup, complete doctor, and essential tests", () => {
  const pkg = readJson<{
    scripts: Record<string, string>;
  }>(join(ROOT, "package.json"));
  const entry = pkg.scripts["check:clean-room"];
  assert.ok(entry, "package.json must expose check:clean-room");
  assert.ok(existsSync(join(ROOT, "scripts/clean-room-check.sh")));
  assert.match(entry, /clean-room-check\.sh/);

  const script = readFileSync(join(ROOT, "scripts/clean-room-check.sh"), "utf8");
  for (const command of ["npm run bootstrap", "npm run doctor:complete", "npm test"]) {
    assert.ok(script.includes(command), `clean-room check must run ${command}`);
  }
  assert.match(script, /\.pi\/agent/);
  assert.match(script, /mktemp/);
  assert.ok(script.includes('OLD_HOME="$HOME"'));
  assert.ok(script.includes('"$OLD_HOME/.local/bin/gh.real"'));
  assert.ok(script.includes('ln -s "$OLD_HOME/.local/bin/gh.real"'));
  assert.ok(script.includes('PATH="$GH_BIN:$PATH"'));
});
