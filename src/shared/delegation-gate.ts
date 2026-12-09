import { resolve, sep } from "node:path";
import type { DelegateInput } from "./task.ts";

// keep: gate determinístico do contrato de issue (#240). Confere forma do contrato e cues explícitos; ambiguidade semântica além disso não é pega aqui.
// shortcut: cues de seleção são lista fixa de palavras, sem análise semântica, e a troca de escopo recusa qualquer issue citada; subir para revisão independente (oracle) se um pedido ambíguo passar ou se orientação legítima que cita dependência for bloqueada.
export const GITHUB_ISSUE_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)$/i;
export const PLANE_PROJECT_ISSUE_URL = /^https:\/\/([^/]+)\/([^/]+)\/projects\/([^/]+)\/issues\/([^/]+)$/i;
export const PLANE_BROWSE_ISSUE_URL = /^https:\/\/([^/]+)\/([^/]+)\/browse\/([A-Z][A-Z0-9]*-\d+)$/i;
function issueIdentity(source: string | null | undefined): string | null {
  const value = (source ?? "").trim();
  const github = GITHUB_ISSUE_URL.exec(value);
  if (github) return github[3];
  const project = PLANE_PROJECT_ISSUE_URL.exec(value);
  if (project) return project[4];
  const browse = PLANE_BROWSE_ISSUE_URL.exec(value);
  return browse ? browse[3].toUpperCase() : null;
}
function issueRefs(text: string): Set<string> {
  const clean = text.replace(NOT_ISSUE, " ");
  const refs = new Set<string>();
  for (const m of clean.matchAll(/\/issues\/([^/\s?#]+)/g)) refs.add(m[1]);
  for (const m of clean.matchAll(/#(\d+)\b/g)) refs.add(m[1]);
  for (const m of clean.matchAll(/\b([A-Z][A-Z0-9]*-\d+)\b/gi)) refs.add(m[1].toUpperCase());
  return refs;
}
const ISSUE_WORD = /\bissues?\b/i;
const SELECTION =
  /\b(quais|qual|identific\w*|escolh\w*|selecion\w*|sele[cç]\w*|todas (as|os)|todos os|as issues|das issues|nas issues|issues? (visuais|pendentes|abertas|restantes))\b/i;
const IMPLEMENT_CUE =
  /\b(implement\w*|resolv\w*|corrij\w*|public\w*|abr\w*|faç\w*|trabalh\w*|inclu\w*|reatribu\w*|passe a)\b/i;
// keep: "PR #46", URLs de pull (com âncora/aba) e fragmentos #issuecomment- não são issue; sem isso fix/review de PR falha como troca de escopo.
const NOT_ISSUE =
  /\bPRs?\s*#?\d+\b|https?:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+(?:[/?#][^\s)>]*)?|#(?:issuecomment|pullrequestreview|discussion_r)-\d+\b/gi;

// keep: direct-pr concede commit, push e PR (GRANTS/acceptance); restrição do usuário que proíbe isso é conflito explícito, recusado antes do lançamento (#244).
// keep: "não abra outro PR", "não feche PR", "não faça merge do PR" e "não force-push na base" são restrições legítimas de orch_fix_red_prs (prs.ts), não proibição de publicar; PR sem verbo de abrir não conta se fechar/merge/mesclar/outro vier entre a negação e o PR; abrir/criar PR continua recusado mesmo depois de merge ou fechar, desde que sem "outro" (#244, #253).
// shortcut: detecção por palavras-chave com negação próxima; uma restrição que cita commit sem proibir publicação pode ser recusada por engano. Subir para parser semântico se isso aparecer.
const PUBLICATION_PROHIBITION =
  /\b(n(ã|a)o|nem|sem|proibid\w*)\b(?:[^.;\n]{0,40}?\b(commit|(?<!force[- ])push|publi(c|qu))\w*\b|(?:(?!\b(?:fech|merg|mescl|outr[oa]s?)\w*\b)[^.;\n]){0,40}?\b(PRs?|pull requests?)\b|[^.;\n]{0,40}?\b(abr|cri)\w*\b(?:(?!\boutr[oa]s?\b)[^.;\n]){0,20}?\b(PRs?|pull requests?)\b)/i;

export function publicationConflict(input: Pick<DelegateInput, "mode" | "constraints">): string | null {
  if (input.mode !== "direct-pr" && input.mode !== "direct-push") return null;
  const blocking = (input.constraints ?? []).filter((c) => {
    const match = PUBLICATION_PROHIBITION.exec(c)?.[0];
    if (!match) return false;
    return input.mode === "direct-pr" || /\b(commit|(?<!force[- ])push|publi(c|qu))\w*\b/i.test(match);
  });
  if (blocking.length === 0) return null;
  const required = input.mode === "direct-pr" ? "commit, push ou PR" : "commit ou push";
  return `delegação recusada antes do lançamento: a restrição "${blocking.join('", "')}" proíbe ${required}, mas o modo ${input.mode} exige publicação. Para manter a restrição, delegue em modo report (pesquisa, sem publicação); para publicar, remova a restrição. Nada foi lançado.`;
}

// keep: #385, publicar (direct-pr/direct-push) sobre config global do usuário ou clone de terceiro sai de qualquer plano; recusa antes do lançamento. Modo report continua livre.
// shortcut: lista fixa de caminhos (home, ~/.pi, ~/.agents, ~/.pi/agent/git); um repositório legítimo fora dessas raízes passa sem checagem de origem.
export function protectedCheckoutRefusal(
  input: Pick<DelegateInput, "mode" | "project_path">,
  home: string,
): string | null {
  if (input.mode !== "direct-pr" && input.mode !== "direct-push") return null;
  const target = resolve(input.project_path);
  const inside = (root: string) => target === root || target.startsWith(root + sep);
  if (target === resolve(home)) {
    return `delegação recusada antes do lançamento: project_path é o home do usuário (${target}), que contém config global; modo ${input.mode} não publica aí sem plano aprovado. Nada foi lançado.`;
  }
  if (inside(resolve(home, ".pi")) || inside(resolve(home, ".agents"))) {
    const thirdParty = inside(resolve(home, ".pi", "agent", "git"));
    return thirdParty
      ? `delegação recusada antes do lançamento: ${target} é clone de dependência de terceiros (read-only para workers). Nada foi lançado.`
      : `delegação recusada antes do lançamento: ${target} é config global do usuário; modo ${input.mode} não publica aí sem plano aprovado. Nada foi lançado.`;
  }
  return null;
}

export function issueNumberOf(source: string | null | undefined): number | string | null {
  const id = issueIdentity(source);
  return id === null ? null : /^\d+$/.test(id) ? Number(id) : id;
}

function repoOfIssue(source: string): string | null {
  const m = GITHUB_ISSUE_URL.exec(source.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export function repoFromRemote(url: string): string | null {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export function isIssueWork(input: Pick<DelegateInput, "mode" | "source" | "request" | "objective">): boolean {
  if (input.mode !== "direct-pr" && input.mode !== "direct-push") return false;
  const text = `${input.request}\n${input.objective ?? ""}`;
  const source = input.source?.trim() ?? "";
  if (source === "") return false;
  const isPullRequest = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/i.test(source);
  return !isPullRequest || ISSUE_WORD.test(text);
}

// keep: #388, citar outra issue só como contexto, em frase sem verbo de implementação, não é troca de escopo; a mesma regra de issueSendScope vale na delegação.
// shortcut: a separação é por frase (pontuação final seguida de espaço, ponto e vírgula, quebra de linha; o ponto dentro de URL não separa); uma dependência escrita na mesma frase de um verbo de implementação continua recusada mesmo sendo só contexto.
function refsInImplementSentences(text: string): Set<string> {
  const refs = new Set<string>();
  for (const sentence of text.split(/[.;!?]+(?=\s|$)|\n+/)) {
    if (IMPLEMENT_CUE.test(sentence)) for (const ref of issueRefs(sentence)) refs.add(ref);
  }
  return refs;
}

export function checkIssueDelegation(input: DelegateInput, originRepo: string | null): string | null {
  if (!isIssueWork(input)) return null;
  const problems: string[] = [];
  const own = issueIdentity(input.source);
  const source = input.source?.trim() ?? "";
  if (own === null) {
    problems.push(
      source === ""
        ? "source ausente: informe a URL canônica da issue no GitHub (/issues/<n>) ou Plane (/projects/<id>/issues/<id> ou /browse/<KEY>-<N>)"
        : `source (${source}) não é URL canônica de issue do GitHub ou Plane: use GitHub (/issues/<n>) ou Plane (/projects/<id>/issues/<id> ou /browse/<KEY>-<N>)`,
    );
  } else {
    const others = [...refsInImplementSentences(`${input.request}\n${input.objective ?? ""}`)].filter((n) => n !== own);
    if (others.length > 0)
      problems.push(
        `o pedido cita outra issue (#${others.join(", #")}); um worker executa uma issue só: delegue cada uma separadamente`,
      );
    const srcRepo = repoOfIssue(source);
    if (originRepo && srcRepo && srcRepo !== originRepo)
      problems.push(`source é do repositório ${srcRepo}, mas o origin do projeto é ${originRepo}`);
  }
  if (SELECTION.test(`${input.request}\n${input.objective ?? ""}`))
    problems.push(
      "pedido de seleção não resolvido (trabalho de escolher issues, não de uma issue): escolha a issue antes e delegue a específica",
    );
  if (!input.acceptance || input.acceptance.length === 0)
    problems.push("critérios de aceite ausentes: informe acceptance com critérios verificáveis da issue");
  if (problems.length === 0) return null;
  return `delegação de implementação por issue recusada antes do lançamento: ${problems.join("; ")}.`;
}

// keep: #395, afirmar ao worker que o operador autorizou publicação sem citar a mensagem original transmite uma permissão que não existiu; a recusa não envia nada.
// shortcut: lista fixa de padrões em português; uma afirmação parafraseada fora dela passa, e uma citação que não tenha número nem data pode ser recusada por engano. Subir para revisão independente (oracle) se um desses casos aparecer.
const AUTHORIZATION_CLAIMS = [
  /\bautoriza[çc][ãa]o operacional\b/i,
  /\b(?:já|antes)\b[^.;\n]{0,60}\b(?:respondid\w*|autoriz\w*|aprovad\w*)\b[^.;\n]{0,60}\b(?:sim|commit|push|PR|pull request|merge)\b/i,
  /\b(?:operador|usu[aá]rio|Marcos)\b[^.;\n]{0,40}\b(?:autorizou|aprovou|respondeu\s+['"“]?sim)\b[^.;\n]{0,80}\b(?:commit|push|PR|pull request|merge|publica\w*)\b/i,
  /\bsem\s+pedir\s+(?:nova\s+)?confirma[çc][ãa]o\b[^.;\n]{0,80}\b(?:commit|push|PR|pull request|merge|publica\w*)\b|\b(?:commit|push|PR|pull request|merge|publica\w*)\b[^.;\n]{0,80}\bsem\s+pedir\s+(?:nova\s+)?confirma[çc][ãa]o\b/i,
];
const ORIGINAL_MESSAGE_CITED = /\b(?:mensagem|msg)\b[^.;\n]{0,40}\d/i;

export function operatorAuthorizationClaim(text: string): string | null {
  if (!AUTHORIZATION_CLAIMS.some((re) => re.test(text))) return null;
  if (ORIGINAL_MESSAGE_CITED.test(text)) return null;
  return "envio recusado: o texto afirma autorização do operador sem citar a mensagem original (id ou data). Autorização só vale se vier do operador; confirme com ele e reenvie citando a mensagem. Nada foi enviado.";
}

export function issueSendScope(
  task: { source: string | null | undefined; mode: string | null | undefined },
  text: string,
): string | null {
  const own = issueIdentity(task.source);
  if (own === null) return null;
  const others = [...issueRefs(text)].filter((n) => n !== own);
  if (others.length === 0) return null;
  // keep: pesquisa pode comparar com outra issue; só a menção acompanhada de ação de implementação é troca de escopo.
  if (task.mode !== "direct-pr" && task.mode !== "direct-push" && !IMPLEMENT_CUE.test(text)) return null;
  return `troca de escopo recusada: a tarefa é da issue #${own} e o texto cita #${others.join(", #")}. Outra issue exige nova delegação com orch_delegate; nada foi enviado.`;
}
