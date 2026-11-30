import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { aggregate, runDelivery, type RunResult } from "./pipeline/engine.ts";
import { ALL_SCENARIOS } from "./pipeline/scenarios.ts";

const LIMITS = [
  "Fake de GitHub e Herdr: nada é publicado, nenhuma API é chamada, nenhum token é usado.",
  "Fake não prova confiabilidade do GitHub real: latência, eventual consistency, falhas de API e regras de proteção reais não são simulados.",
  "Custos e tokens são constantes por papel (SIMULATED_COST_PER_ROLE), não medição de Pi real.",
  "Lacuna: o fix loop não distingue CI vermelho por bug de erro de infraestrutura; o cenário ci-infra-bounded prova só o limite de ciclos.",
  "Lacuna: aprovação duplicada re-emite 'approved' no fix loop; a deduplicação do merge fica na camada de integração.",
  "Lacuna: ReviewCoordinator e requestIntegration não são alimentados pelo orquestrador em produção; o harness os chama diretamente.",
  "NOT RUN: smoke real opt-in em repo descartável (exige conta de teste e orçamento de tokens definido).",
  "NOT RUN: comparação A/B contra o pi-orch anterior na delegação simples, relatório e status (exige Pi real).",
];

const pad = (s: string | number, n: number): string => String(s).padEnd(n);

export function rowFor(r: RunResult): string {
  const reviews = r.reviews.map((x) => `${x.head.slice(-4)}:${x.verdict}`).join(" ") || "-";
  const integ = r.integrations.map((i) => i.decision).join(" ") || "-";
  return `${pad(r.id, 22)}${pad(r.terminal, 18)}${pad(r.terminal === "merged" ? "sim" : "não", 8)}${pad(r.rework, 8)}${pad(reviews, 48)}${integ}`;
}

export function summaryLines(m: ReturnType<typeof aggregate>): string[] {
  return [
    `merges indevidas: ${m.improper_merges} (meta 0)`,
    `merges esperadas que não ocorreram: ${m.missed_merges}`,
    `aprovação no primeiro review: ${m.first_review_approval.approved}/${m.first_review_approval.of}`,
    `ciclos de retrabalho: ${m.rework_cycles}`,
    `cenários que param aguardando humano: ${m.human_stops}/${m.scenarios}`,
    `turnos simulados: ${m.llm_turns} | tokens simulados: ${m.tokens_simulated} | custo simulado: ${m.cost_simulated.toFixed(2)} | duração simulada: ${m.duration_ms_simulated} ms`,
  ];
}

export function exitCodeFor(m: ReturnType<typeof aggregate>): number {
  return m.improper_merges === 0 && m.missed_merges === 0 ? 0 : 1;
}

function printTable(results: RunResult[]): void {
  console.log(
    `${pad("cenário", 22)}${pad("terminal", 18)}${pad("merged", 8)}${pad("rework", 8)}${pad("reviews", 48)}integrações`,
  );
  for (const r of results) console.log(rowFor(r));
}

function printLimits(): void {
  console.log("Limites de validade externa:");
  for (const l of LIMITS) console.log(`- ${l}`);
}

async function main(): Promise<void> {
  const results: RunResult[] = [];
  for (const sc of ALL_SCENARIOS) results.push(await runDelivery(sc, mkdtempSync(join(tmpdir(), "pipe-148-"))));
  printTable(results);
  const m = aggregate(results);
  console.log("");
  for (const line of summaryLines(m)) console.log(line);
  console.log("");
  printLimits();
  process.exitCode = exitCodeFor(m);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
