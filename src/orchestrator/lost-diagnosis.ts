import type { DiagnosisSource, EvidenceLevel, LostDiagnosis, TaskRecord } from "../shared/contract.ts";
import type { PublishState } from "../shared/publish.ts";

// keep: fatos já coletados do disco e do git; a classificação é pura e nunca muda o status da tarefa.
export type ReportFact =
  | { state: "ausente" }
  | { state: "invalido"; detail: string }
  | { state: "valido"; status: "done" | "blocked" | "failed"; result: string };

export type WorktreeFact =
  | { state: "ausente" }
  | { state: "indisponivel"; detail: string }
  | {
      state: "encontrada";
      path: string;
      head: string | null;
      dirty: boolean;
      pushed: boolean;
      unpushed: number;
    };

export interface DiagnosisFacts {
  now: string;
  task: TaskRecord;
  report: ReportFact;
  publish: PublishState | null;
  publishError: string | null;
  worktree: WorktreeFact;
  session: string | null;
  pane: "ausente" | "trocou" | "processo_morto";
  prUrl: string | null;
}

const EXCERPT = 160;

function clip(text: string): string {
  return text.length > EXCERPT ? `${text.slice(0, EXCERPT - 1)}…` : text;
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

interface Acc {
  sources: DiagnosisSource[];
  evidence: string[];
  pending: string[];
}

// keep: worker headless não tem pane; o diagnóstico fala do processo, não do Herdr.
function paneTextOf(pane: DiagnosisFacts["pane"]): string {
  if (pane === "trocou") return "painel trocou de agente: nada lido";
  if (pane === "processo_morto") return "processo do worker não existe mais: nada lido";
  return "painel não existe mais: leitura do Herdr indisponível";
}

function stateSource(f: DiagnosisFacts, acc: Acc): void {
  const t = f.task;
  const branch = f.publish?.branch ?? t.branch ?? null;
  const last = t.result && t.result.trim() !== "" ? t.result : null;
  acc.sources.push({
    source: "estado",
    state: f.publishError ? "indisponivel" : "verificada",
    detail: `status ${t.status} desde ${t.updated_at}${branch ? `; branch ${branch}` : ""}${f.publishError ? `; publish-state ilegível: ${f.publishError}` : ""}`,
  });
  if (f.publishError) acc.pending.push("estado de publicação ilegível: commit ou PR pode existir sem constar aqui");
  if (last) acc.evidence.push(`último relato da tarefa: ${clip(last)}`);
}

function reportSource(f: DiagnosisFacts, acc: Acc): void {
  if (f.report.state === "valido") {
    acc.sources.push({
      source: "relatorio",
      state: "verificada",
      detail: `relatório ${f.report.status}: ${clip(f.report.result)}`,
    });
    acc.evidence.push(`relatório ${f.report.status} gravado pelo worker`);
  } else if (f.report.state === "invalido") {
    acc.sources.push({ source: "relatorio", state: "indisponivel", detail: `relatório ilegível: ${f.report.detail}` });
    acc.pending.push("relatório ilegível: o resultado não pode ser confirmado");
  } else {
    acc.sources.push({ source: "relatorio", state: "ausente", detail: "sem report.json" });
    acc.pending.push("relatório final ausente");
  }
}

function logsSource(f: DiagnosisFacts, acc: Acc, paneText: string): void {
  if (f.session) {
    acc.sources.push({ source: "logs", state: "verificada", detail: `sessão do worker em ${f.session}; ${paneText}` });
  } else {
    acc.sources.push({ source: "logs", state: "ausente", detail: `sem sessão gravada; ${paneText}` });
    acc.pending.push(`logs do worker indisponíveis (${paneText})`);
  }
}

function worktreeSource(f: DiagnosisFacts, acc: Acc): { sha: string; path: string } | null {
  if (f.worktree.state === "indisponivel") {
    acc.sources.push({ source: "worktree", state: "indisponivel", detail: f.worktree.detail });
    acc.pending.push(`worktree não verificada: ${f.worktree.detail}`);
    return null;
  }
  if (f.worktree.state !== "encontrada") {
    acc.sources.push({ source: "worktree", state: "ausente", detail: "nenhuma worktree arrendada para a tarefa" });
    return null;
  }
  const w = f.worktree;
  const base = f.publish?.base_sha ?? null;
  acc.sources.push({
    source: "worktree",
    state: "verificada",
    detail: `${w.path}; HEAD ${w.head ? short(w.head) : "desconhecido"}; alterações não commitadas: ${w.dirty ? "sim" : "não"}; commits não publicados: ${w.unpushed}`,
  });
  if (w.dirty) acc.evidence.push(`alterações não commitadas em ${w.path}`);
  // keep: commit não publicado vem do git (sem remoto que o contenha), não de publish-state.json; sem ele o diagnóstico cairia em none.
  if (w.head && w.unpushed > 0) {
    acc.evidence.push(`commit ${short(w.head)} criado na worktree, não publicado`);
    return { sha: w.head, path: w.path };
  }
  if (w.head && base && w.head !== base && w.pushed) {
    acc.evidence.push(`commit ${short(w.head)} criado na worktree, publicado`);
  }
  return null;
}

function prSource(f: DiagnosisFacts, acc: Acc): void {
  const prUrl = f.prUrl ?? f.publish?.pr_url ?? null;
  if (!prUrl) {
    acc.sources.push({ source: "pr", state: "ausente", detail: "nenhuma PR registrada" });
    return;
  }
  acc.sources.push({
    source: "pr",
    state: "verificada",
    detail: `${prUrl} registrada no estado (checks não consultados)`,
  });
  acc.evidence.push(`PR ${prUrl}`);
  acc.pending.push("checks da PR não consultados neste diagnóstico");
}

function levelOf(f: DiagnosisFacts, evidence: string[]): EvidenceLevel {
  if (f.report.state === "valido" && f.report.status === "done") return "verified";
  return evidence.length > 0 ? "partial" : "none";
}

function recoveryFor(level: EvidenceLevel, commitUnpushed: { sha: string; path: string } | null): string {
  if (level === "verified") {
    return "relatório done já gravado: a tarefa não foi marcada como concluída; a entrega passa pelos gates antes. Nada foi relançado.";
  }
  if (commitUnpushed) {
    return `inspecione a worktree ${commitUnpushed.path} e o commit ${short(commitUnpushed.sha)} antes de agir; publicar ou retomar (orch_relaunch) depende de autorização do usuário. Nada foi relançado.`;
  }
  if (level === "partial") {
    return "inspecione a worktree e os artefatos acima antes de decidir; retomar (orch_relaunch) depende de autorização do usuário. Nada foi relançado.";
  }
  return "inspecione a worktree antes de perguntar ao usuário se deseja retomar (orch_relaunch) ou encerrar (orch_close). Nada foi relançado.";
}

export function diagnoseLostTask(f: DiagnosisFacts): LostDiagnosis {
  const acc: Acc = { sources: [], evidence: [], pending: [] };
  stateSource(f, acc);
  reportSource(f, acc);
  logsSource(f, acc, paneTextOf(f.pane));
  const commitUnpushed = worktreeSource(f, acc);
  prSource(f, acc);
  const level = levelOf(f, acc.evidence);
  if (level === "none") {
    acc.pending.push("nenhuma fonte consultada trouxe evidência; isso não prova que a tarefa não avançou");
  }
  return {
    level,
    last_status: f.task.status,
    last_seen_at: f.task.updated_at,
    sources: acc.sources,
    evidence: acc.evidence,
    pending: acc.pending,
    recovery: recoveryFor(level, commitUnpushed),
    diagnosed_at: f.now,
  };
}

// keep: a ação segura vem antes das pendências; orch_status corta o erro em 300 caracteres e a ação não pode sair cortada.
export function lostSummary(d: LostDiagnosis): string {
  const ev = d.evidence.length > 0 ? d.evidence.join("; ") : "nenhuma evidência nas fontes consultadas";
  const pend = d.pending.length > 0 ? ` Pendências: ${d.pending.join("; ")}.` : "";
  return `Diagnóstico (${d.level}). Ação segura: ${d.recovery} Evidências: ${ev}.${pend}`;
}
