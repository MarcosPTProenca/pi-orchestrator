import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bin = join(import.meta.dirname, "..", "bin");

const stubDir = (() => {
  const dir = mkdtempSync(join(tmpdir(), "pi-factory-stub-"));
  writeFileSync(
    join(dir, "pi"),
    '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\nprintf "APPROVER=%s\\n" "${PI_ORCH_APPROVER_ID:-}" >&2\nprintf "EXTRA=%s\\n" "$PI_SUBAGENT_EXTRA_AGENT_DIRS" >&2\n',
  );
  chmodSync(join(dir, "pi"), 0o755);
  return dir;
})();

function launch(
  name: string,
  args: string[],
  herdr: boolean,
  extraAgentDirs?: string,
  envPatch: Record<string, string | undefined> = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${stubDir}:${process.env.PATH}`, PI_ORCH_NO_SYNC: "1" };
  if (extraAgentDirs !== undefined) env.PI_SUBAGENT_EXTRA_AGENT_DIRS = extraAgentDirs;
  delete env.HERDR_ENV;
  delete env.HERDR_PANE_ID;
  for (const [k, v] of Object.entries(envPatch)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  if (herdr) {
    env.HERDR_ENV = "1";
    env.HERDR_PANE_ID = "p1";
  }
  return spawnSync("bash", [join(bin, name), ...args], { encoding: "utf8", env });
}

test("pi-orch e pi-factory passam os mesmos argumentos ao pi", () => {
  const args = ["--foo", "valor com espaço"];
  const factory = launch("pi-factory", args, true);
  const legacy = launch("pi-orch", args, true);
  assert.equal(factory.status, 0, factory.stderr);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.stdout, factory.stdout);
  assert.match(factory.stdout, /src\/index\.ts/);
  assert.equal(factory.stdout.trimEnd().split("\n").at(-1), "valor com espaço");
  assert.ok(factory.stderr.includes(`EXTRA=${resolve(bin, "..", ".pi", "agents")}`));
});

test("fora do Herdr, os dois launchers recusam com a mesma mensagem e status", () => {
  const factory = launch("pi-factory", [], false);
  const legacy = launch("pi-orch", [], false);
  assert.equal(factory.status, 1);
  assert.equal(legacy.status, factory.status);
  assert.equal(legacy.stderr, factory.stderr);
  assert.match(factory.stderr, /pi-factory: rode dentro de um pane do Herdr/);
});

test("launcher preserva diretórios extras e não duplica o diretório empacotado", () => {
  const packaged = resolve(bin, "..", ".pi", "agents");
  const existing = launch("pi-factory", [], true, `/existing${process.platform === "win32" ? ";" : ":"}${packaged}`);
  assert.equal(existing.status, 0, existing.stderr);
  assert.ok(existing.stderr.includes(`EXTRA=/existing:${packaged}`));
  const duplicate = launch("pi-factory", [], true, packaged);
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.equal(duplicate.stderr.trim().split("EXTRA=").at(-1), packaged);
});

test("pi-orch é só um alias que executa pi-factory", () => {
  const wrapper = readFileSync(join(bin, "pi-orch"), "utf8");
  assert.match(wrapper, /exec bash "\$HERE\/pi-factory" "\$@"/);
  assert.doesNotMatch(wrapper, /pi -e|PI_ORCH_/);
});

test("#308 launcher define PI_ORCH_APPROVER_ID padrão a partir do usuário e preserva override explícito", () => {
  const fromUser = launch("pi-factory", [], true, undefined, { PI_ORCH_APPROVER_ID: undefined, USER: "marcos" });
  assert.equal(fromUser.status, 0, fromUser.stderr);
  assert.match(fromUser.stderr, /^APPROVER=marcos$/m);

  const fromBlank = launch("pi-factory", [], true, undefined, { PI_ORCH_APPROVER_ID: "   ", USER: "marcos" });
  assert.equal(fromBlank.status, 0, fromBlank.stderr);
  assert.match(fromBlank.stderr, /^APPROVER=marcos$/m);

  const custom = launch("pi-orch", [], true, undefined, {
    PI_ORCH_APPROVER_ID: "aprovador-custom",
    USER: "marcos",
  });
  assert.equal(custom.status, 0, custom.stderr);
  assert.match(custom.stderr, /^APPROVER=aprovador-custom$/m);

  const fallbackId = launch("pi-factory", [], true, undefined, { PI_ORCH_APPROVER_ID: undefined, USER: "" });
  assert.equal(fallbackId.status, 0, fallbackId.stderr);
  assert.match(fallbackId.stderr, /^APPROVER=\S+$/m);
});
