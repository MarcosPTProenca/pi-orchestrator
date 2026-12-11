// keep: #382, o número de testes passados é lido da saída do próprio comando; sem número legível o gate não consegue provar a contagem.
// shortcut: reconhece só o resumo do pytest ("N passed") e do node --test ("# pass N"); outros runners caem em "não verificável" e reprovam quando há linha de base. Subir quando um runner novo entrar no ticket.
export interface CountedCommand {
  command: string;
  exit_code: number | null;
  excerpt: string;
}

const PYTEST = /(\d+) passed\b/g;
const NODE_TEST = /^# pass (\d+)$/gm;

export function countPassedTests(text: string): number | null {
  const pytest = [...text.matchAll(PYTEST)].map((m) => Number(m[1]));
  if (pytest.length > 0) return pytest[pytest.length - 1] ?? null;
  const node = [...text.matchAll(NODE_TEST)].map((m) => Number(m[1]));
  if (node.length > 0) return node[node.length - 1] ?? null;
  return null;
}

export function testCountProblems(baseline: number | null, commands: readonly CountedCommand[]): string[] {
  if (baseline === null) return [];
  const passing = commands.filter((c) => c.exit_code === 0);
  const last = passing[passing.length - 1];
  const count = last ? countPassedTests(last.excerpt) : null;
  if (count === null)
    return [
      `contagem de testes não verificável (linha de base ${baseline}); a saída do último teste aprovado não traz o número`,
    ];
  if (count < baseline)
    return [`testes passando (${count}) abaixo da linha de base ${baseline}; a entrega pode ter excluído testes`];
  return [];
}
