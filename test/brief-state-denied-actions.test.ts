import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildIntake, renderBrief, MODES, type Mode } from "../src/shared/intake.ts";

// keep: #386, o brief de worker proíbe escrita no estado do orquestrador e repetição de ação recusada; o guard bloqueia, mas a regra explícita evita a tentativa.
function project(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "brief-state-denied-")), "proj");
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

function briefFor(mode: Mode): string {
  return renderBrief(
    "t-x",
    buildIntake({ project_path: project(), role: "a", request: "x", objective: "y", mode }),
    "/r.json",
  );
}

test("brief proíbe gravar diretamente no estado do orquestrador, em todos os modos (#386)", () => {
  for (const mode of MODES) {
    const brief = briefFor(mode);
    assert.match(brief, /Não grave nem edite nada em \S+ \(state\.json/, `modo ${mode}`);
    assert.match(brief, /o relatório sai só por orch_report/, `modo ${mode}`);
  }
});

test("brief diz que ação recusada não se repete e que toda tentativa recusada vai ao relatório (#386)", () => {
  for (const mode of MODES) {
    const brief = briefFor(mode);
    assert.match(
      brief,
      /Ação recusada pelo ticket ou pelo guard é bloqueio definitivo: não repita o mesmo comando/,
      `modo ${mode}`,
    );
    assert.match(brief, /relate todas as tentativas recusadas no relatório/, `modo ${mode}`);
  }
});

test("brief cita o diretório de estado resolvido, não um caminho fixo (#386)", () => {
  const previous = process.env.PI_ORCH_STATE_DIR;
  process.env.PI_ORCH_STATE_DIR = "/srv/orch-state-custom";
  try {
    const brief = briefFor("direct-pr");
    assert.match(brief, /Não grave nem edite nada em \/srv\/orch-state-custom/);
    assert.doesNotMatch(brief, /~\/\.pi\/orchestrator/);
  } finally {
    if (previous === undefined) delete process.env.PI_ORCH_STATE_DIR;
    else process.env.PI_ORCH_STATE_DIR = previous;
  }
});
