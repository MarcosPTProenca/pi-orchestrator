import { readJson } from "./fakes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeDone, type VerifyEnv } from "../src/orchestrator/verify.ts";

const PR = "https://github.com/o/r/pull/7";
type EvidenceFixture = {
  commands: { command: string; exit_code: number }[];
  tdd: { applicable: boolean; seams: unknown[] };
};
function withTicket<T>(fn: (taskDir: string) => Promise<T>): Promise<T> {
  const taskDir = mkdtempSync(join(tmpdir(), "verify-evidence-"));
  writeFileSync(
    join(taskDir, "ticket.json"),
    JSON.stringify({ task_id: "t-1", attempt_id: "a-1", validation: { commands: ["npm test", "npm run lint"] } }),
  );
  return fn(taskDir).finally(() => rmSync(taskDir, { recursive: true, force: true }));
}

function withEvidence<T>(fn: (taskDir: string) => Promise<T>): Promise<T> {
  return withTicket(async (taskDir) => {
    writeFileSync(
      join(taskDir, "execution-evidence.json"),
      JSON.stringify({
        schema_version: 1,
        task_id: "t-1",
        attempt_id: "a-1",
        complete: true,
        commands: [
          { command: "npm test", exit_code: 0 },
          { command: "npm run lint", exit_code: 0 },
        ],
        tdd: { applicable: false, seams: [] },
      }),
    );
    return fn(taskDir);
  });
}
const ok = { prCheck: () => Promise.resolve({ ok: true, line: "Verificação da PR #7: VERIFICADA." }) };
const bad = {
  prCheck: () => Promise.resolve({ ok: false, line: "Verificação da PR #7: NÃO VERIFICADA. checks falhando." }),
};
function env(over: Partial<VerifyEnv> = {}): VerifyEnv {
  return {
    prCheck: ok.prCheck,
    pathExists: () => true,
    ...over,
  };
}
function trackingRemote(taskDir: string): { env: VerifyEnv; wasConsulted: () => boolean } {
  let consulted = false;
  return {
    env: {
      ...env({
        remoteBranchCheck: () => {
          consulted = true;
          return Promise.resolve({ ok: true, line: "branch verificada" });
        },
      }),
      taskDir,
    },
    wasConsulted: () => consulted,
  };
}

function writePublishState(taskDir: string): void {
  writeFileSync(
    join(taskDir, "publish-state.json"),
    JSON.stringify({ branch: "feat/x", pushed_sha: "abc123", pr_url: null }),
  );
}

test("status diferente de done não é conferido", async () => {
  const v = await judgeDone("direct-pr", "failed", [], env());
  assert.equal(v.verdict, "not_applicable");
});

test("direct-push aprova branch/commit remotos com execution-evidence sem URL de PR", async () => {
  await withEvidence(async (taskDir) => {
    writePublishState(taskDir);
    const v = await judgeDone("direct-push", "done", [], {
      ...env({
        remoteBranchCheck: (branch: string, sha: string) =>
          Promise.resolve({ ok: branch === "feat/x" && sha === "abc123", line: "branch verificada" }),
      }),
      taskDir,
    });
    assert.equal(v.verdict, "approved");
  });
});

test("#292 direct-push é reprovado quando a branch remota não aponta para o commit publicado", async () => {
  await withEvidence(async (taskDir) => {
    writePublishState(taskDir);
    const v = await judgeDone("direct-push", "done", [], {
      ...env({
        remoteBranchCheck: () => Promise.resolve({ ok: false, line: "branch remota aponta para outro commit" }),
      }),
      taskDir,
    });
    assert.equal(v.verdict, "rejected");
  });
});

test("direct-push com branch HEAD é reprovado e não consulta o remoto", async () => {
  await withEvidence(async (taskDir) => {
    writeFileSync(
      join(taskDir, "publish-state.json"),
      JSON.stringify({ branch: "HEAD", pushed_sha: "abc123", pr_url: null }),
    );
    const remote = trackingRemote(taskDir);
    const v = await judgeDone("direct-push", "done", [], remote.env);
    assert.equal(v.verdict, "rejected");
    assert.match(v.reason, /branch inválida/);
    assert.equal(remote.wasConsulted(), false);
  });
});

test("#292 direct-push sem commit publicado registrado é reprovado sem consultar o remoto", async () => {
  await withEvidence(async (taskDir) => {
    writeFileSync(
      join(taskDir, "publish-state.json"),
      JSON.stringify({ branch: null, pushed_sha: null, pr_url: null }),
    );
    const remote = trackingRemote(taskDir);
    const v = await judgeDone("direct-push", "done", [], remote.env);
    assert.equal(v.verdict, "rejected");
    assert.equal(remote.wasConsulted(), false);
  });
});

test("direct-pr done sem URL de PR é reprovado", async () => {
  const v = await judgeDone("direct-pr", "done", [], env());
  assert.equal(v.verdict, "rejected");
  assert.match(v.reason, /sem PR/);
});

test("direct-pr com evidência válida e PR verificada é aprovado", async () => {
  await withEvidence(async (taskDir) => {
    const v = await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir });
    assert.equal(v.verdict, "approved");
  });
});
test("direct-pr com ticket.json e sem evidência de execução é reprovado", async () => {
  await withTicket(async (taskDir) => {
    const v = await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir });
    assert.equal(v.verdict, "rejected");
    assert.match(v.reason, /execution-evidence/);
  });
});
test("direct-pr sem ticket.json preserva o gate legado de PR", async () => {
  assert.equal((await judgeDone("direct-pr", "done", [PR], env(ok))).verdict, "approved");
});
test("direct-pr aceita TDD red→green declarado no plano", async () => {
  await withEvidence(async (taskDir) => {
    writeFileSync(join(taskDir, "implementation-plan.json"), JSON.stringify({ test_seams: [{ name: "S1" }] }));
    const file = join(taskDir, "execution-evidence.json");
    const evidence = readJson<EvidenceFixture>(file);
    evidence.commands.unshift({ command: "node --test slice.test.ts", exit_code: 1 });
    evidence.commands.splice(1, 0, { command: "node --test slice.test.ts", exit_code: 0 });
    evidence.tdd = {
      applicable: true,
      seams: [
        {
          seam: "S1",
          red: { command_index: 0, command: "node --test slice.test.ts", exit_code: 1 },
          green: { command_index: 1, command: "node --test slice.test.ts", exit_code: 0 },
        },
      ],
    };
    writeFileSync(file, JSON.stringify(evidence));
    const v = await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir });
    assert.equal(v.verdict, "approved");
  });
});
test("direct-pr rejeita validações sem exit 0 e TDD incompleto", async () => {
  await withEvidence(async (taskDir) => {
    const file = join(taskDir, "execution-evidence.json");
    const evidence = readJson<EvidenceFixture>(file);
    evidence.commands[0].exit_code = 1;
    evidence.tdd = { applicable: true, seams: [] };
    writeFileSync(file, JSON.stringify(evidence));
    writeFileSync(join(taskDir, "implementation-plan.json"), JSON.stringify({ test_seams: [{ name: "S1" }] }));
    const v = await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir });
    assert.equal(v.verdict, "rejected");
    assert.match(v.reason, /npm test/);
    assert.match(v.reason, /TDD/);
  });
});
test("direct-pr com PR verificada é aprovado; com PR não verificada é reprovado", async () => {
  await withEvidence(async (taskDir) => {
    assert.equal((await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir })).verdict, "approved");
  });
  await withEvidence(async (taskDir) => {
    const v = await judgeDone("direct-pr", "done", [PR], { ...env(bad), taskDir });
    assert.equal(v.verdict, "rejected");
    assert.match(v.reason, /NÃO VERIFICADA/);
  });
});

test("falha ao consultar a PR vira não verificada, nunca aprovada", async () => {
  await withEvidence(async (taskDir) => {
    const v = await judgeDone("direct-pr", "done", [PR], {
      ...env({
        prCheck: () => Promise.reject(new Error("gh fora")),
      }),
      taskDir,
    });
    assert.equal(v.verdict, "unverified");
    assert.notEqual(v.verdict, "approved");
  });
});

test("modo local-only removido não recebe aprovação determinística", async () => {
  assert.equal((await judgeDone("local-only", "done", ["3b4ac36"], env())).verdict, "not_applicable");
});

test("report: artefato de caminho que não existe reprova; sem artefato não se aplica", async () => {
  assert.equal(
    (await judgeDone("report", "done", ["/tmp/nao-existe.md"], env({ pathExists: () => false }))).verdict,
    "rejected",
  );
  assert.equal((await judgeDone("report", "done", ["/tmp/ok.md"], env())).verdict, "approved");
  assert.equal((await judgeDone("report", "done", [], env())).verdict, "not_applicable");
});

test("report resolve artefato relativo contra a raiz da worktree", async () => {
  const artifactRoot = mkdtempSync(join(tmpdir(), "verify-report-root-"));
  try {
    mkdirSync(join(artifactRoot, "out"), { recursive: true });
    writeFileSync(join(artifactRoot, "out", "real-e2e.txt"), "ok");
    const verifyEnv = Object.assign(env({ pathExists: existsSync }), { artifactRoot });

    const result = await judgeDone("report", "done", ["out/real-e2e.txt"], verifyEnv);

    assert.equal(result.verdict, "approved");
    assert.equal(result.reason, "artefatos existem");
  } finally {
    rmSync(artifactRoot, { recursive: true, force: true });
  }
});

test("report reprova artefato relativo fora da worktree", async () => {
  const artifactRoot = mkdtempSync(join(tmpdir(), "verify-report-root-"));
  try {
    const verifyEnv = Object.assign(env({ pathExists: () => true }), { artifactRoot });

    const result = await judgeDone("report", "done", ["../fora.txt"], verifyEnv);

    assert.equal(result.verdict, "rejected");
    assert.match(result.reason, /fora da worktree/);
  } finally {
    rmSync(artifactRoot, { recursive: true, force: true });
  }
});

test("report marca artefato relativo como não verificado sem raiz conhecida", async () => {
  const result = await judgeDone("report", "done", ["out/real-e2e.txt"], env({ pathExists: () => true }));

  assert.equal(result.verdict, "unverified");
  assert.match(result.reason, /raiz da worktree/);
});

test("design não tem verificação determinística", async () => {
  assert.equal((await judgeDone("design", "done", [], env())).verdict, "not_applicable");
});

test("#343 direct-push sem ticket.json consulta worktreeHead e aprova branch já enviada sem exigir PR", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-nopub-"));
  try {
    const okPush = await judgeDone("direct-push", "done", [], {
      ...env({
        worktreeHead: () => ({ branch: "feat/azure", sha: "deadbeef" }),
        remoteBranchCheck: (branch, sha) =>
          Promise.resolve({ ok: branch === "feat/azure" && sha === "deadbeef", line: "branch verificada" }),
      }),
      taskDir: dir,
    });
    assert.equal(okPush.verdict, "approved");

    const badPush = await judgeDone("direct-push", "done", [], {
      ...env({
        worktreeHead: () => ({ branch: "feat/azure", sha: "deadbeef" }),
        remoteBranchCheck: () => Promise.resolve({ ok: false, line: "não enviada ao remoto" }),
      }),
      taskDir: dir,
    });
    assert.equal(badPush.verdict, "rejected");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#343 report ignora URLs externas em artifacts sem falso bloqueio", async () => {
  const onlyUrl = await judgeDone(
    "report",
    "done",
    ["https://dev.azure.com/org/proj/_workitems/edit/123"],
    env({ pathExists: () => false }),
  );
  assert.equal(onlyUrl.verdict, "not_applicable");

  const mixed = await judgeDone(
    "report",
    "done",
    ["https://plane.example.com/p/1", "/tmp/report.md"],
    env({ pathExists: () => true }),
  );
  assert.equal(mixed.verdict, "approved");
});

test("validação aceita wrapper rtk e composição simples com && em exit 0", async () => {
  for (const commands of [
    [
      { command: "rtk npm test", exit_code: 0 },
      { command: "rtk npm run lint", exit_code: 0 },
    ],
    [
      { command: "cd /repo && rtk npm test", exit_code: 0 },
      { command: "npm run lint && echo ok", exit_code: 0 },
    ],
  ]) {
    await withEvidence(async (taskDir) => {
      const file = join(taskDir, "execution-evidence.json");
      const evidence = readJson<EvidenceFixture>(file);
      evidence.commands = commands;
      writeFileSync(file, JSON.stringify(evidence));
      assert.equal((await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir })).verdict, "approved");
    });
  }
});

test("validação recusa mascaramento com ;, ||, echo, prefixo diferente ou wrapper com exit != 0", async () => {
  for (const badCmd of ["npm test; true", "npm test || true", "echo npm test", "npm test-backend"]) {
    await withEvidence(async (taskDir) => {
      const file = join(taskDir, "execution-evidence.json");
      const evidence = readJson<EvidenceFixture>(file);
      evidence.commands[0] = { command: badCmd, exit_code: 0 };
      writeFileSync(file, JSON.stringify(evidence));
      assert.equal((await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir })).verdict, "rejected", badCmd);
    });
  }
  await withEvidence(async (taskDir) => {
    const file = join(taskDir, "execution-evidence.json");
    const evidence = readJson<EvidenceFixture>(file);
    evidence.commands[0] = { command: "rtk npm test", exit_code: 1 };
    writeFileSync(file, JSON.stringify(evidence));
    assert.equal((await judgeDone("direct-pr", "done", [PR], { ...env(ok), taskDir })).verdict, "rejected");
  });
});
