import type { WatchEvent } from "../shared/task.ts";
import { linksIn } from "./status.ts";

export function projectLabel(id: string | null | undefined): string {
  return id && id.trim() ? id.trim() : "projeto não identificado";
}

export function taskHeadline(
  t: { project_id: string; task_id: string; delegate_input?: unknown },
  prUrl: string,
  title: string,
): string {
  const objective = (t.delegate_input as { objective?: string } | null | undefined)?.objective ?? "";
  const short = objective.length > 100 ? `${objective.slice(0, 97)}...` : objective;
  const about = short ? ` Objetivo: "${short}".` : "";
  return `${title} (${projectLabel(t.project_id)}, tarefa ${t.task_id}): ${prUrl}.${about}`;
}

export function idleNoticeFor(
  idle: { task_id: string; project_id: string; status?: string; idle_reason?: string; backend?: string }[],
): string {
  // keep: worker headless não tem aba; lote só de headless fala em worker e não oferece orch_close (que fecha aba).
  const onlyHeadless = idle.length > 0 && idle.every((s) => s.backend === "headless");
  const items = idle
    .map((s) => {
      const details = [
        projectLabel(s.project_id),
        ...(s.status && s.status !== "done" ? [s.status] : []),
        ...(s.idle_reason ? [s.idle_reason] : []),
      ];
      return `${s.task_id} (${details.join(", ")})`;
    })
    .join(", ");
  if (onlyHeadless)
    return `Workers encerrados sem aba (${idle.length}): ${items}. Não acumule workers parados: se houver PR pronta dê orch_merge, se precisar corrigir/delegar use orch_send; se precisar manter, diga o motivo.`;
  return `Workers encerrados com aba aberta (${idle.length}): ${items}. Não acumule chats parados: se houver PR pronta dê orch_merge, se precisar corrigir/delegar use orch_send, ou feche com orch_close; se precisar manter, diga o motivo.`;
}

export type OrphanLease = { path: string; holder: string; project: string };

export function orphanReleaseNoticeFor(r: {
  released: OrphanLease[];
  kept: (OrphanLease & { note: string })[];
}): string {
  const item = (o: OrphanLease): string => `${projectLabel(o.project)}: ${o.path} (${o.holder})`;
  const parts: string[] = [];
  if (r.released.length > 0)
    parts.push(
      `Worktrees de tarefas terminais devolvidas automaticamente (${r.released.length}): ${r.released.map(item).join("; ")}.`,
    );
  if (r.kept.length > 0)
    parts.push(
      `Worktrees de tarefas terminais mantidas (${r.kept.length}): ${r.kept.map((o) => `${item(o)}: ${o.note}`).join("; ")}. Nada foi apagado.`,
    );
  return `Limpeza automática de worktrees. ${parts.join(" ")}`;
}

export function modelMessageFor(e: WatchEvent): string {
  const clip = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max)} [truncado; relatório completo no arquivo do worker]` : text;
  const lines = [`[evento de worker] tarefa ${e.task_id} (${projectLabel(e.project_id)}): ${e.status}`];
  if (e.result) lines.push(`Resumo do worker: ${clip(e.result, 1200)}`);
  if (e.question) lines.push(`Pergunta do worker: ${clip(e.question, 600)}`);
  if (e.artifacts.length) lines.push(`Artefatos: ${e.artifacts.join(", ")}`);
  if (e.error) lines.push(`Erro: ${clip(e.error, 400)}`);
  if (e.correction) lines.push(`Correção de aviso anterior: ${clip(e.correction, 400)}`);
  lines.push(
    "",
    "Responda ao usuário em até 5 linhas: o que aconteceu, o que ficou pronto e o que falta validar. Cite URLs de PR quando houver. Não cole o relatório do worker, e não narre o mecanismo.",
    "Ferramentas orch_* são suas — nunca peça ao usuário para rodar esses comandos; inspecione antes em modo somente leitura e pergunte em português simples citando o task_id. Nenhuma recuperação é executada sem o pedido dele.",
    "Se houver uma linha de verificação, ela vale mais que o relatório do worker: se disser NÃO VERIFICADA, não diga que a tarefa está concluída; diga o que falta.",
  );
  if (e.status === "blocked") {
    lines.push(
      "Se o bloqueio for leitura de contexto ao seu alcance (ex.: issue, PR ou arquivo), consulte em modo somente leitura e destrave com orch_send. Se depender de decisão humana, escale a pergunta ao usuário e NÃO envie 'aguarde' por orch_send (isso tira a tarefa de blocked).",
    );
  }
  return lines.join("\n");
}

// keep: pergunta operacional não é decisão do usuário; o orquestrador responde só com orientação que a spec, a visão ou o pedido sustentem (#256).
export function askMessageFor(e: WatchEvent): string {
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)} [truncado]` : text);
  const askId = e.ask_id ?? "(sem id)";
  const lines = [
    `[pergunta de worker] tarefa ${e.task_id} (${projectLabel(e.project_id)}) tem uma dúvida operacional; a tarefa segue em andamento.`,
    `Pergunta (ask_id ${askId}): ${clip(e.question ?? "", 600)}`,
  ];
  if (e.result) lines.push(`Contexto do worker: ${clip(e.result, 600)}`);
  if (e.hint) lines.push(`Aviso do diálogo: ${clip(e.hint, 400)}`);
  lines.push(
    "",
    "1. Responda você mesmo, sem subagent, só se a spec, o VISION.md ou o pedido do usuário sustentarem a orientação. Leia o que precisar, em modo somente leitura.",
    `2. Se sustentar: orch_send(task_id="${e.task_id}", ask_id="${askId}", text=<orientação>). Uma resposta por pergunta.`,
    "3. Se não sustentar ou não der para confirmar: não responda ao worker. Informe o usuário da pergunta e do task_id; a pergunta segue pendente até a decisão dele.",
    "4. Para decisão humana de tarefa blocked, use orch_send(task_id, text) sem ask_id.",
  );
  return lines.join("\n");
}

export function replanMessageFor(e: WatchEvent): string {
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)} [truncado]` : text);
  const id = e.replan_id ?? "(sem id)";
  return [
    `[replanejamento PLAN_REVIEW] tarefa ${e.task_id} (${projectLabel(e.project_id)}) pediu revisão (${id}); edição re-travada.`,
    `Condição: ${clip(e.question ?? "", 500)}`,
    ...(e.result ? [`Evidências e proposta:\n${clip(e.result, 900)}`] : []),
    "",
    "1. Avalie em modo SOMENTE LEITURA (sem editar código). Mudança de produto, arquitetura ou escopo exige escalação ao usuário.",
    `2. Se couber dentro do escopo aprovado: responda via orch_send(task_id="${e.task_id}", text=<orientação>) para liberar novo orch_submit_plan.`,
  ].join("\n");
}

export function formatEvent(e: WatchEvent): string {
  const ref = `[${e.task_id.slice(-6)}] ${projectLabel(e.project_id)}`;
  switch (e.status) {
    case "done": {
      const lines = [`${ref}: concluído. ${e.result ?? ""}`.trim()];
      if (e.artifacts.length) lines.push(`Arquivos: ${e.artifacts.join(", ")}`);
      return lines.join("\n");
    }
    case "blocked":
      return `${ref} precisa de uma decisão: ${e.question ?? "(pergunta não informada)"}`;
    case "failed":
      return `${ref}: não concluiu. ${e.error ?? ""}`.trim();
    case "timeout":
      return `${ref}: o prazo que você definiu foi atingido e o worker segue rodando. Quer que eu cancele?`;
    case "lost":
      return `${ref}: perdi o acompanhamento (${e.error ?? "motivo desconhecido"}).`;
    default:
      return `${ref}: ${e.status}`;
  }
}

const INBOX_RESULT_MAX = 300;
export const INBOX_MAX_ITEMS = 40;

export function compactEvent(ev: WatchEvent) {
  const r = ev.result;
  const long = r !== null && r.length > INBOX_RESULT_MAX;
  return {
    ...ev,
    result: r !== null && long ? `${r.slice(0, INBOX_RESULT_MAX - 1)}…` : r,
    result_truncated: long,
    links: linksIn(r),
  };
}

export function asText(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], details: value };
}

export function formatBrasilia(iso: string | null): string | null {
  if (!iso) return null;
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    dateStyle: "short",
    timeStyle: "medium",
  }).format(new Date(iso));
}
