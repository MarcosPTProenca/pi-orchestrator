import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkIssueDelegation,
  issueNumberOf,
  issueSendScope,
  publicationConflict,
  repoFromRemote,
} from "../src/shared/delegation-gate.ts";
import type { DelegateInput } from "../src/shared/task.ts";
import { fixInputFor, type RedPr } from "../src/shared/prs.ts";

const REPO = "https://github.com/exemplo/herdr";

function implementation(overrides: Partial<DelegateInput> = {}): DelegateInput {
  return {
    project_path: "/tmp/proj",
    role: "impl-224",
    request: "Implemente a issue #224: painel de tarefas conforme o layout aprovado.",
    objective: "Critérios da issue #224 atendidos e PR aberto.",
    mode: "direct-pr",
    source: `${REPO}/issues/224`,
    acceptance: ["Painel exibe o status de cada tarefa", "npm test verde"],
    ...overrides,
  };
}

test("delegação de implementação válida passa o gate", () => {
  assert.equal(checkIssueDelegation(implementation(), "exemplo/herdr"), null);
});

test("sources Plane canônicas passam e mantêm isolamento de escopo", () => {
  const projectIssue = "https://plane.example/acme/projects/project-id/issues/issue-id";
  const browseIssue = "https://plane.example/acme/browse/ACME-224";
  assert.equal(issueNumberOf(projectIssue), "issue-id");
  assert.equal(issueNumberOf(browseIssue), "ACME-224");
  assert.equal(
    checkIssueDelegation(
      implementation({
        source: projectIssue,
        request: "Implemente a melhoria solicitada.",
        objective: "Melhoria concluída.",
      }),
      "exemplo/herdr",
    ),
    null,
  );
  assert.match(
    issueSendScope({ source: projectIssue, mode: "direct-pr" }, "Implemente a issue-id e ACME-225 também.") ?? "",
    /troca de escopo recusada/,
  );
  assert.equal(issueSendScope({ source: browseIssue, mode: "direct-pr" }, "Ajuste a ACME-224."), null);
});

test("delegação sem origin configurado não compara identidade do repositório", () => {
  assert.equal(checkIssueDelegation(implementation(), null), null);
});

test("pesquisa (report) com várias issues citadas continua legítima", () => {
  const research = implementation({
    mode: "report",
    request: "Investigar as issues #224, #225 e #226 e reportar dependências entre elas.",
    source: undefined,
    acceptance: undefined,
  });
  assert.equal(checkIssueDelegation(research, "exemplo/herdr"), null);
});

test("design continua fora do gate de implementação", () => {
  const design = implementation({ mode: "design", request: "Planejar as issues visuais.", acceptance: undefined });
  assert.equal(checkIssueDelegation(design, "exemplo/herdr"), null);
});

test("direct-pr sem source permite menção contextual a issue", () => {
  const task = implementation({
    request: 'Atualize AGENTS.md mencionando a palavra "issue" no contexto das instruções.',
    objective: "Documentação atualizada.",
    source: undefined,
  });
  assert.equal(checkIssueDelegation(task, "exemplo/herdr"), null);
});

test("source malformada continua entrando no gate mesmo sem menção a issue", () => {
  const task = implementation({
    request: "Implemente a alteração solicitada.",
    objective: "Alteração concluída.",
    source: `${REPO}/issues/not-a-number`,
  });
  assert.match(checkIssueDelegation(task, "exemplo/herdr") ?? "", /não é URL canônica/);
});

test("#331 sem source, a spec em texto é o escopo em direct-pr e direct-push", () => {
  const noLink = implementation({ request: "Resolva as issues listadas na spec em texto.", source: undefined });
  assert.equal(checkIssueDelegation(noLink, "exemplo/herdr"), null);
  assert.equal(checkIssueDelegation({ ...noLink, mode: "direct-push", acceptance: undefined }, "exemplo/herdr"), null);
});

test("pedido 'identifique quais issues' com fonte #224 é recusado como seleção", () => {
  const msg = checkIssueDelegation(
    implementation({ request: "Identifique quais issues visuais implementar." }),
    "exemplo/herdr",
  );
  assert.match(msg ?? "", /seleção não resolvido/);
});

test("pedido que cita outra issue além da fonte é recusado", () => {
  const msg = checkIssueDelegation(
    implementation({ request: "Implemente a #224 e também a issue #229." }),
    "exemplo/herdr",
  );
  assert.match(msg ?? "", /cita outra issue \(#229\)/);
});

test("critérios de aceite ausentes na implementação por issue são recusados", () => {
  const msg = checkIssueDelegation(implementation({ acceptance: [] }), "exemplo/herdr");
  assert.match(msg ?? "", /critérios de aceite ausentes/);
});

test("fonte que não é URL canônica de issue é recusada", () => {
  const msg = checkIssueDelegation(implementation({ source: `${REPO}/pull/224` }), "exemplo/herdr");
  assert.match(msg ?? "", /não é URL canônica de issue do GitHub ou Plane/);
});

test("fonte de outro repositório diverge do origin do projeto", () => {
  const msg = checkIssueDelegation(
    implementation({ source: "https://github.com/outro/repo/issues/224" }),
    "exemplo/herdr",
  );
  assert.match(msg ?? "", /origin do projeto é exemplo\/herdr/);
});

test("fix de PR (fonte pull, pedido cita PR) não é tratado como issue", () => {
  const fixPr: DelegateInput = {
    project_path: "/tmp/proj",
    role: "fix-pr-46",
    request: "Corrigir os checks vermelhos da PR #46.\nFonte: https://github.com/exemplo/herdr/pull/46",
    objective: "Checks da PR #46 verdes.",
    mode: "direct-pr",
    source: `${REPO}/pull/46`,
  };
  assert.equal(checkIssueDelegation(fixPr, "exemplo/herdr"), null);
});

test("issueSendScope recusa orientação que cita outra issue numa tarefa de implementação", () => {
  const msg = issueSendScope({ source: `${REPO}/issues/224`, mode: "direct-pr" }, "Passe a trabalhar na #225 também.");
  assert.match(msg ?? "", /troca de escopo recusada/);
  assert.match(msg ?? "", /#225/);
});

test("issueSendScope aceita orientação sobre a própria issue", () => {
  const msg = issueSendScope(
    { source: `${REPO}/issues/224`, mode: "direct-pr" },
    "Ajuste o contraste do painel da #224.",
  );
  assert.equal(msg, null);
});

test("issueSendScope aceita mensagem sem referência de issue", () => {
  assert.equal(issueSendScope({ source: `${REPO}/issues/224`, mode: "direct-pr" }, "Rode npm test de novo."), null);
});

test("issueSendScope não confunde número de PR com issue", () => {
  assert.equal(
    issueSendScope({ source: `${REPO}/issues/224`, mode: "direct-pr" }, "Confira o check da PR #230."),
    null,
  );
  assert.equal(
    issueSendScope(
      { source: `${REPO}/issues/224`, mode: "direct-pr" },
      `Veja ${REPO}/pull/230#issuecomment-7465858184 e #pullrequestreview-123.`,
    ),
    null,
  );
  assert.match(
    issueSendScope({ source: `${REPO}/issues/224`, mode: "direct-pr" }, "Passe para ACME-225 agora.") ?? "",
    /troca de escopo recusada/,
  );
});

test("pesquisa pode investigar outra issue por send", () => {
  const msg = issueSendScope(
    { source: `${REPO}/issues/224`, mode: "report" },
    "Compare com a #225 e reporte a diferença.",
  );
  assert.equal(msg, null);
});

test("pesquisa não pode ser redirecionada para implementar outra issue", () => {
  const msg = issueSendScope({ source: `${REPO}/issues/224`, mode: "report" }, "Implemente a #225 agora.");
  assert.match(msg ?? "", /troca de escopo recusada/);
});

test("tarefa sem fonte de issue não sofre o gate de envio", () => {
  assert.equal(issueSendScope({ source: null, mode: "direct-pr" }, "Implemente a issue #229."), null);
});

test("issueNumberOf aceita URL canônica GitHub e Plane e recusa formatos inválidos", () => {
  assert.equal(issueNumberOf(`${REPO}/issues/224`), 224);
  assert.equal(issueNumberOf("https://plane.example/acme/projects/p1/issues/i1"), "i1");
  assert.equal(issueNumberOf("https://plane.example/acme/browse/ACME-224"), "ACME-224");
  assert.equal(issueNumberOf(`${REPO}/pull/224`), null);
  assert.equal(issueNumberOf(`${REPO}/issues/224/comments`), null);
  assert.equal(issueNumberOf(null), null);
});

test("repoFromRemote lê dono/repo de URL https e ssh", () => {
  assert.equal(repoFromRemote("https://github.com/Exemplo/Herdr.git"), "exemplo/herdr");
  assert.equal(repoFromRemote("git@github.com:exemplo/herdr.git"), "exemplo/herdr");
  assert.equal(repoFromRemote("/caminho/local"), null);
});

const PROIBE_PUBLICAR = "Não faça commit, push ou abra PR sem pedido explícito.";

test("direct-pr com restrição que proíbe commit/push/PR é recusado antes do lançamento (t-33ccf6d1)", () => {
  const msg = publicationConflict(implementation({ constraints: [PROIBE_PUBLICAR] }));
  assert.ok(msg, "deve recusar");
  assert.match(msg, /recusada antes do lançamento/);
  assert.match(msg, /direct-pr/);
  assert.match(msg, /restrição/);
  assert.match(msg, /modo report/);
  assert.ok(msg.includes(PROIBE_PUBLICAR), "a restrição do usuário aparece no erro, sem ser removida");
});

test("direct-push permite proibir PR, mas recusa proibir commit ou push", () => {
  assert.equal(publicationConflict(implementation({ mode: "direct-push", constraints: ["Não abra PR."] })), null);
  assert.match(
    String(publicationConflict(implementation({ mode: "direct-push", constraints: ["Não faça commit."] }))),
    /proíbe commit ou push/,
  );
  assert.match(
    String(publicationConflict(implementation({ mode: "direct-push", constraints: ["Não faça push."] }))),
    /proíbe commit ou push/,
  );
});

test("direct-pr sem restrição de publicação passa o gate de publicação", () => {
  assert.equal(publicationConflict(implementation({ constraints: ["Não tocar em outros arquivos."] })), null);
  assert.equal(publicationConflict(implementation({ constraints: undefined })), null);
});

test("pesquisa (report) com proibição de publicação é coerente e passa", () => {
  const research = implementation({ mode: "report", constraints: [PROIBE_PUBLICAR], acceptance: undefined });
  assert.equal(publicationConflict(research), null);
});

test("design com proibição de publicação continua fora do gate de publicação", () => {
  const design = implementation({ mode: "design", constraints: [PROIBE_PUBLICAR], acceptance: undefined });
  assert.equal(publicationConflict(design), null);
});

const RED_PR: RedPr = {
  number: 137,
  title: "feat: rota",
  headRefName: "fm/al-issue-63-q1",
  baseRefName: "master",
  url: "https://github.com/exemplo/herdr/pull/137",
  failing: ["quality"],
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
};

test("fix de PR vermelha (orch_fix_red_prs) passa o gate de publicação (#244)", () => {
  assert.equal(publicationConflict(fixInputFor(RED_PR, "/repo")), null);
});

test("fix de PR vermelha com conflito de merge passa o gate (#244)", () => {
  const dirty = fixInputFor({ ...RED_PR, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, "/repo");
  assert.equal(publicationConflict(dirty), null);
});

test("restrições de src/shared/prs.ts não viram proibição de publicação (#244)", () => {
  for (const constraint of [
    "Push somente na branch fm/al-issue-63-q1; não abra outro PR.",
    "Não feche PR e não faça merge.",
    "A PR tem conflito com a base master: não force-push na base.",
    "Não atualize baselines, não desabilite testes nem lint para passar.",
  ]) {
    assert.equal(publicationConflict(implementation({ constraints: [constraint] })), null, constraint);
  }
});

test("proibição real de abrir PR ou publicar continua recusada (#244)", () => {
  for (const constraint of [
    "Não abra PR nem faça push.",
    "Sem abrir PR sem pedido explícito.",
    "Não crie PR.",
    "Não publique a branch.",
  ]) {
    assert.ok(publicationConflict(implementation({ constraints: [constraint] })), constraint);
  }
});

test("proibição de PR sem verbo de abrir continua recusada (review de #251, #244)", () => {
  for (const constraint of [
    "Sem PR.",
    "Não faça PR.",
    "Não suba PR.",
    "Não envie pull request.",
    "Não gere PR.",
    "Não abra nova PR.",
  ]) {
    assert.ok(publicationConflict(implementation({ constraints: [constraint] })), constraint);
  }
});

test("exceções de fechar, merge e outro PR continuam passando (review de #251, #244)", () => {
  for (const constraint of [
    "Não abra outro PR.",
    "Não feche PR e não faça merge.",
    "Não faça merge do PR.",
    "Não mescle o PR.",
    "Não feche o PR existente.",
    "não force-push na base",
  ]) {
    assert.equal(publicationConflict(implementation({ constraints: [constraint] })), null, constraint);
  }
});

test("proibição de abrir PR após merge ou fechar na mesma cláusula continua recusada (review de #253, #244)", () => {
  for (const constraint of [
    "Não faça merge ou abra PR.",
    "Não feche a issue ou abra PR.",
    "Não mescle a branch ou crie pull request.",
  ]) {
    assert.ok(publicationConflict(implementation({ constraints: [constraint] })), constraint);
  }
});

test("não faça force push na base é exceção legítima, com ou sem espaço (review de #253, #244)", () => {
  for (const constraint of ["não faça force push na base", "não force-push na base"]) {
    assert.equal(publicationConflict(implementation({ constraints: [constraint] })), null, constraint);
  }
});

test("#388: issue que cita outra só como contexto, em frase sem verbo de implementação, é aceita", () => {
  const msg = checkIssueDelegation(
    implementation({ request: "Implemente a #224. Contexto: o comportamento descrito na #229 é a base." }),
    "exemplo/herdr",
  );
  assert.equal(msg, null);
});

test("#388: citação de outra issue na mesma frase de um verbo de implementação continua recusada", () => {
  const msg = checkIssueDelegation(
    implementation({ request: "Implemente a #224 com a correção da #229." }),
    "exemplo/herdr",
  );
  assert.match(msg ?? "", /cita outra issue \(#229\)/);
});

test("#388: URL de outra issue na frase de um verbo de implementação continua recusada (o ponto do domínio não separa frases)", () => {
  const msg = checkIssueDelegation(
    implementation({
      request: "Implemente a #224 e também https://github.com/exemplo/herdr/issues/229 no mesmo worker.",
    }),
    "exemplo/herdr",
  );
  assert.match(msg ?? "", /cita outra issue \(#229\)/);
});
