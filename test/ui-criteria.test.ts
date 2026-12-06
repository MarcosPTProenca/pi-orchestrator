import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { buildIntake } from "../src/shared/intake.ts";
import { isUiPath, mentionedUiPaths } from "../src/shared/ui-files.ts";

function project(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "ui-criteria-")), "proj");
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

const UI_MARK = "PRODUCT.md";

test("#229 tarefa direct-pr que cita arquivo de interface recebe critérios de interface", () => {
  const pack = buildIntake({
    project_path: project(),
    role: "ajustar-botao",
    request: "Ajuste o estilo em src/components/Button.tsx para o estado de erro.",
    objective: "Botão de erro legível.",
    mode: "direct-pr",
    branch: "feat/x",
  });
  assert.ok(
    pack.acceptance.some((c) => c.includes(UI_MARK)),
    pack.acceptance.join(" | "),
  );
  assert.ok(pack.acceptance.some((c) => /1280x900/.test(c)));
  assert.ok(pack.acceptance.some((c) => /vazio|carregando|erro/i.test(c)));
});

test("#229 tarefa sem arquivo de interface não recebe critérios de interface", () => {
  const pack = buildIntake({
    project_path: project(),
    role: "ajustar-api",
    request: "Corrija o handler em server/api/users.ts.",
    objective: "Retorno correto.",
    mode: "direct-pr",
    branch: "feat/y",
  });
  assert.ok(!pack.acceptance.some((c) => c.includes(UI_MARK)), pack.acceptance.join(" | "));
});

test("#229 modo report e design não ganham critérios de interface", () => {
  for (const mode of ["report", "design"] as const) {
    const pack = buildIntake({
      project_path: project(),
      role: "pesquisa",
      request: "Analise src/components/Button.tsx.",
      objective: "Resumo.",
      mode,
    });
    assert.ok(!pack.acceptance.some((c) => c.includes(UI_MARK)), mode);
  }
});

test("#229 definição de arquivo de interface: mesma regra do hook (UI sim, backend/teste não)", () => {
  assert.equal(isUiPath("src/App.tsx"), true);
  assert.equal(isUiPath("styles/main.css"), true);
  assert.equal(isUiPath("src/components/Card.ts"), true);
  assert.equal(isUiPath("server/api/users.ts"), false);
  assert.equal(isUiPath("src/components/Card.test.tsx"), false);
  assert.equal(isUiPath("docs/guia.html"), false);
  assert.equal(isUiPath("src/lib/parse.ts"), false);
});

test("#229 caminhos citados no texto são extraídos e filtrados", () => {
  assert.deepEqual(mentionedUiPaths("Veja src/App.tsx e server/api.ts, depois styles/a.css."), [
    "src/App.tsx",
    "styles/a.css",
  ]);
  assert.deepEqual(mentionedUiPaths("sem caminho aqui"), []);
});

test("#229 URL de página não conta como arquivo de interface citado no pedido", () => {
  assert.deepEqual(mentionedUiPaths("Confira https://example.com/app/index.html e depois."), []);
  assert.deepEqual(mentionedUiPaths("Veja src/App.tsx e https://example.com/a/b.css"), ["src/App.tsx"]);
});

const hookUiGate = join(homedir(), ".pi", "agent", "extensions", "pr-review-hook", "ui-gate.ts");
test(
  "#229 isUiPath do repositório coincide com o hook global ui-gate.ts",
  { skip: !existsSync(hookUiGate) && "hook global ui-gate.ts ausente" },
  async () => {
    const hook = (await import(pathToFileURL(hookUiGate).href)) as { isUiPath: (path: string) => boolean };
    const cases = [
      "frontend/src/pages/Dashboards.tsx",
      "src/App.vue",
      "site/index.html",
      "frontend/src/styles/tokens.css",
      "frontend/src/components/Estados.ts",
      "src\\components\\Button.tsx",
      "backend/app/routes.py",
      "backend/templates/page.html",
      "server/api/users.ts",
      "infra/web/page.html",
      "docs/guia.md",
      "docs/demo.html",
      "frontend/src/pages/Dashboards.test.tsx",
      "src/components/Card.spec.js",
      "scripts/deploy.js",
      "tools/build.ts",
      ".github/workflows/ci.yml",
    ];
    for (const path of cases) {
      assert.equal(isUiPath(path), hook.isUiPath(path), `divergência em ${path}`);
    }
  },
);
