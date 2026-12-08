import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeHarness } from "./fakes.ts";

// keep: #385, orch_delegate publicava (direct-push) sobre o home do usuário e sobre clone de terceiros em ~/.pi/agent/git, sem plano nem autorização; caminhos reais não precisam existir porque a recusa ocorre antes de qualquer lease.
const base = {
  role: "update-global-agent-rules",
  request: "Edite o AGENTS.md global",
  objective: "AGENTS.md global atualizado",
  mode: "direct-push" as const,
};

test("#385: direct-push sobre o home do usuário é recusado antes do lançamento", async () => {
  const h = makeHarness();
  await assert.rejects(h.orch.delegate({ ...base, project_path: homedir() }), /config global/);
  assert.equal(h.herdr.opsOf("createWorkspace").length, 0, "nada foi lançado");
});

test("#385: direct-push sobre clone de terceiros em ~/.pi/agent/git é recusado", async () => {
  const h = makeHarness();
  const third = join(homedir(), ".pi", "agent", "git", "github.com", "DietrichGebert", "ponytail");
  await assert.rejects(
    h.orch.delegate({ ...base, role: "fix-global-skill-routing", project_path: third }),
    /terceiros/,
  );
  assert.equal(h.herdr.opsOf("createWorkspace").length, 0, "nada foi lançado");
});

test("#385: direct-push sobre config global ~/.agents é recusado", async () => {
  const h = makeHarness();
  await assert.rejects(
    h.orch.delegate({ ...base, project_path: join(homedir(), ".agents", "skills") }),
    /config global/,
  );
});

test("#385: direct-push em repositório de projeto comum continua permitido", async () => {
  const h = makeHarness();
  const t = await h.orch.delegate({ ...base, project_path: h.project });
  assert.equal(t.status, "running");
});
