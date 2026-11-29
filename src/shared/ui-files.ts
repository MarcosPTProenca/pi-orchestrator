// keep: #229, fonte única no repositório de "arquivo de interface". Cópia fiel das regras do gate de crítica de design do hook global (~/.pi/agent/extensions/pr-review-hook/ui-gate.ts), sem checagem de disco. O hook global continua sendo cópia externa ao repositório.

const UI_EXT = /\.(tsx|jsx|vue|svelte|astro|html|css|scss|sass|less)$/i;
const SCRIPT_EXT = /\.(ts|js|mjs|cjs)$/i;
const UI_DIR = /(^|\/)(frontend|web|client|ui|site|pages|components|styles|views)(\/|$)/i;
// keep: #229 fora da interface ficam backend, infra, scripts, docs e testes, mesmo com extensão de UI.
const NOT_UI =
  /(^|\/)(backend|server|api|infra|scripts|docs?|tests?|__tests__|e2e)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/i;

export function isUiPath(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  if (NOT_UI.test(p)) return false;
  if (UI_EXT.test(p)) return true;
  return SCRIPT_EXT.test(p) && UI_DIR.test(p);
}

// keep: #229, "://" antes do trecho marca URL, não caminho de arquivo; sem isso uma página citada vira interface.
const PATH_TOKEN = /[\w.@-]+(?:\/[\w.@-]+)+\.[A-Za-z]+\b/g;

// keep: o caminho citado no pedido é o único sinal disponível antes da edição; a tarefa é lançada antes de tocar arquivos.
export function mentionedUiPaths(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(PATH_TOKEN)) {
    if (m.index !== undefined && text.slice(0, m.index).endsWith("://")) continue;
    if (isUiPath(m[0])) found.add(m[0]);
  }
  return [...found];
}
