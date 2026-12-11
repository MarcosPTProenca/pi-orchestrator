import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";
import { HerdrCli } from "../shared/herdr.ts";
import { availableModels, resolveModel } from "../shared/models.ts";
import { MODES, type Orchestrator } from "./orchestrator.ts";
import type { DelegateInput } from "../shared/task.ts";
import { fixInputFor, listRedPrs } from "../shared/prs.ts";
import { textOf } from "../shared/text-value.ts";
import { asPromise } from "../shared/promise.ts";
import { FixQueue } from "./queue.ts";
import { locateProject } from "./locate.ts";
import {
  ITEM_STATUSES,
  requireIssueSources,
  type ItemInput,
  type ItemStatus,
  type PlanAction,
  type PlanDelegate,
  type PlanStore,
} from "./plans.ts";
import { planItemsFromTickets } from "./ticket-plan.ts";
import type { TicketDraft } from "../shared/ticket-gate.ts";
import { EVENT_POLICY, emitEvent, type EventSink } from "../policy/event-policy.ts";
import { capError } from "../policy/cap.ts";
import { dirtyOriginNotice } from "../shared/origin-dirty.ts";
import { summarizeUsage } from "./usage-report.ts";
import { buildStatus, compactStatus, oldHoursFrom } from "./status.ts";
import { tailLog } from "../shared/logs.ts";
import { closeBlocker, idleReport, prIdleMsFrom } from "./idle.ts";
import type { OrchMergeInput } from "./merge.ts";
import type { orchestratorUsage } from "../shared/usage.ts";
import { asText, compactEvent, formatBrasilia, INBOX_MAX_ITEMS, projectLabel } from "./messages.ts";
import { readVision } from "../shared/intake.ts";
import { missingVisionNotice } from "./scope.ts";
import { MAX_AUTO_RELAUNCH } from "../policy/failure.ts";

export interface OrchestratorToolContext {
  orch: Orchestrator;
  // keep: cliente Herdr do núcleo, usado para ler abas em idle; ausente em teste sem Herdr.
  herdr?: HerdrCli;
  planStore: PlanStore;
  eventSink: EventSink;
  dryRun: boolean;
  maxActive: number;
  queue: { fix?: FixQueue<DelegateInput> };
  assertWritable: () => void;
  chooseModel: (requested: string | undefined) => Promise<{ model: string | undefined; reason: string }>;
  startTask: (input: DelegateInput) => Promise<string>;
  launchReady: (planId: string) => Promise<void>;
  scopeVerdict: (taskId: string, raw: string) => Promise<string>;
  mergePr?: (params: OrchMergeInput) => Promise<Record<string, unknown>>;
  usage: () => ReturnType<typeof orchestratorUsage> | null;
}

const DELEGATE_ITEM = {
  type: "object",
  properties: {
    project_path: { type: "string", description: "Raiz absoluta do repositório git (checkout principal, com .git)." },
    role: { type: "string", description: "Papel curto, ex.: fix-pr, investigate." },
    request: {
      type: "string",
      description:
        "O trabalho específico que o worker deve executar, formulado por você: o que fazer e sobre qual issue, PR ou arquivo. Não copie pedidos de coordenação do usuário (lançar outros workers, fechar abas ou ociosos): eles ficam com você. Quantidade, modelo, projeto e modo ficam nos campos próprios; restrições do usuário vão em constraints.",
    },
    objective: { type: "string", description: "Como saber que terminou: critério verificável." },
    mode: {
      type: "string",
      enum: [...MODES],
      description:
        "report: só relatório, sem push nem PR. direct-pr: implementa, dá push e abre/atualiza o PR. direct-push: implementa e publica branch/commit sem abrir PR. design: fluxo de especificação e issues.",
    },
    constraints: {
      type: "array",
      items: { type: "string" },
      description: "Restrições do usuário, copiadas. Ex.: não tocar em outros arquivos.",
    },
    source: { type: "string", description: "URL canônica de PR ou issue do GitHub ou Plane, quando houver." },
    branch: { type: "string", description: "Branch de trabalho. Omitida: o worker descobre a da PR citada." },
    acceptance: {
      type: "array",
      items: { type: "string" },
      description:
        "Critérios de aceite verificáveis, copiados da fonte. Com critérios, a delegação grava ticket.json e o worker só publica dentro das ações do modo. Sem critérios, a tarefa segue sem ticket (legado).",
    },
    spec: {
      type: "string",
      description: "Especificação de construção, só quando o pedido precisa de passos próprios.",
    },
    allowed_tools: {
      type: "array",
      items: { type: "string" },
      description:
        "Ferramentas liberadas além da política do modo, só quando o trabalho precisa de um sistema externo (ex.: mcp__plane__* para ler o tracker). Padrão: nenhuma. Ficam registradas na tarefa.",
    },
    model: {
      type: "string",
      description:
        "Modelo exato, ex.: claude-bridge/claude-haiku-5-5. Pedido explícito: se indisponível ou sem cota, a chamada falha. Omitido: escolha automática pela cota (haiku 5.5, luna 6, kiro/auto por último).",
    },
    tracker: {
      type: "string",
      enum: ["github", "plane", "none"],
      description: "Onde ficam as issues deste projeto, descoberto pelo contexto (GitHub issues ou Plane).",
    },
    timeout_minutes: {
      type: "number",
      description: "Prazo explícito pedido pelo usuário, em minutos. Omitir = sem prazo.",
    },
    dialogue_budget: {
      type: "integer",
      minimum: 1,
      maximum: 10,
      description:
        "Perguntas operacionais que o worker pode fazer antes de o diálogo autônomo bloquear a tarefa. Omitir = PI_ORCH_DIALOGUE_BUDGET ou 3.",
    },
  },
  required: ["project_path", "role", "request", "objective", "mode"],
  additionalProperties: false,
};

function toolOrchDelegate(ctx: OrchestratorToolContext) {
  const { orch, dryRun, maxActive, assertWritable, chooseModel } = ctx;
  return {
    name: "orch_delegate",
    label: "orch delegate",
    description:
      "Lança um ou mais workers Pi a partir de tasks. Cada item exige project_path, role, request, objective e mode; request é a tarefa concreta, objective é o resultado verificável. source e acceptance devem vir da issue quando disponíveis; direct-pr e direct-push sem acceptance seguem no fluxo legado sem ticket. A chamada inteira é validada antes de lançar qualquer worker. O orquestrador arrenda worktree antes do lançamento.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: DELEGATE_ITEM,
          description:
            "Um item por worker, com o trabalho formulado por você. Pedidos de coordenação do usuário (lançar outros workers, fechar abas ou ociosos) ficam com você.",
        },
      },
      required: ["tasks"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { tasks: Array<Record<string, unknown>> }) {
      assertWritable();
      const inputs = params.tasks as unknown as DelegateInput[];
      const choices = [];
      for (const input of inputs) {
        const choice = await chooseModel(input.model);
        input.model = choice.model;
        choices.push(choice.reason);
      }
      const full = capError(orch.activeCount(), inputs.length, maxActive);
      if (full) throw new Error(full);
      orch.checkBatch(inputs);
      const started = [];
      const notices: string[] = [];
      for (const input of inputs) {
        const vn = missingVisionNotice(input.project_path, readVision(input.project_path));
        if (vn) notices.push(vn);
        const task = await orch.delegate(input);
        started.push({
          task_id: task.task_id,
          role: task.role,
          status: task.status,
          model: task.model,
          model_reason: choices[inputs.indexOf(input)],
          mode: input.mode,
          project: task.project_path,
          brief: task.brief_path,
        });
      }
      return asText({
        started_count: started.length,
        dry_run: dryRun,
        started,
        ...(notices.length ? { notices } : {}),
      });
    },
  };
}

function toolOrchFixRedPrs(ctx: OrchestratorToolContext) {
  const { orch, eventSink, maxActive, queue, assertWritable, startTask } = ctx;
  return {
    name: "orch_fix_red_prs",
    label: "orch fix red prs",
    description:
      "Lista as PRs abertas com checks vermelhos de um repositório e lança um worker por PR (modo direct-pr), no máximo `concurrency` em paralelo. Avança a fila sozinho quando um worker termina. Use para pedidos de resolver PRs vermelhas.",
    parameters: {
      type: "object",
      properties: {
        repo_path: {
          type: "string",
          description: "Raiz absoluta do checkout do repositório (com .git e remote origin).",
        },
        model: { type: "string", description: "Modelo exato dos workers. Se indisponível, nada é lançado." },
        concurrency: { type: "number", description: "Workers em paralelo, 1 a 4. Padrão 2." },
      },
      required: ["repo_path"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { repo_path: string; model?: string; concurrency?: number }) {
      assertWritable();
      resolveModel(params.model, availableModels());
      const remote = execFileSync("git", ["remote", "get-url", "origin"], {
        cwd: params.repo_path,
        encoding: "utf8",
      }).trim();
      const prs = await listRedPrs(params.repo_path, remote);
      if (prs.length === 0) return asText({ red_prs: 0, message: "nenhuma PR aberta com check vermelho" });
      const concurrency = Math.min(Math.max(params.concurrency ?? 2, 1), 4);
      if (!queue.fix) {
        queue.fix = new FixQueue<DelegateInput>(concurrency, startTask, {
          canStart: () => orch.activeCount() < maxActive,
          onFailed: (f) => {
            emitEvent(eventSink, EVENT_POLICY["queue-failed"], {
              customType: "orch-event",
              content: `Fila de PRs (${projectLabel(basename(f.item.project_path))}): não consegui iniciar a correção de ${f.item.role} após ${f.attempts} tentativas. Erro: ${f.error.slice(0, 300)}`,
              display: true,
            });
          },
        });
      } else if (params.concurrency !== undefined) {
        await queue.fix.setConcurrency(concurrency);
      }
      const inputs = prs.map((pr) => fixInputFor(pr, params.repo_path, params.model));
      const fresh = inputs.filter((input) => !orch.activeConflict(input));
      const skipped = inputs.length - fresh.length;
      const failedMark = queue.fix.failedCount;
      await queue.fix.enqueue(fresh);
      return asText({
        red_prs: prs.map((pr) => ({ number: pr.number, title: pr.title, branch: pr.headRefName, failing: pr.failing })),
        skipped_already_active: skipped,
        running_task_ids: queue.fix.runningIds,
        queued: queue.fix.pendingCount,
        max_active_workers: maxActive,
        active_workers_now: orch.activeCount(),
        failed_to_start: queue.fix.failedSince(failedMark).map((f) => ({ pr: f.item.role, error: f.error })),
      });
    },
  };
}

function toolOrchLocateProject() {
  return {
    name: "orch_locate_project",
    label: "orch locate project",
    description:
      "Procura repositórios git em ~/github pelo nome ou pelo conteúdo de README, AGENTS, CLAUDE e package.json. Devolve candidatos com caminho, remote e termos encontrados. Use antes de pedir ao usuário o caminho de um projeto.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Nome ou termos do projeto, ex.: ensalamento, job oferta." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    execute(_id: string, params: { query: string }) {
      return asPromise(() => {
        const root = process.env.PI_ORCH_PROJECTS_ROOT ?? join(process.env.HOME ?? "", "github");
        const candidates = locateProject(params.query, root);
        return asText({ query: params.query, root, candidates });
      });
    },
  };
}

function toolOrchStatus(ctx: OrchestratorToolContext) {
  const { orch } = ctx;
  return {
    name: "orch_status",
    label: "orch status",
    description:
      "Resumo compacto por projeto: contagem por estado, todas as bloqueadas (decisão humana, primeiro) e até 50 ativas por projeto (omitted_open informa quantas ativas ficaram de fora), até 10 terminais recentes por projeto e todas as terminais de atenção (falha, prazo, perda ou verificação não aprovada); omitted_terminal informa quantas terminais recentes ficaram de fora. Resultado truncado a 120 caracteres; error traz o motivo (até 300); links traz as URLs do texto completo; para o texto completo, de uma tarefa, use task_id; detail=true devolve todas as linhas completas. Canceladas e terminais antigas (mais de 24 h) ficam de fora; all=true inclui todas. Não consome avisos do orch_inbox.",
    parameters: {
      type: "object",
      properties: {
        all: { type: "boolean", description: "Incluir canceladas e terminais antigas." },
        project_id: { type: "string", description: "Restringe a um projeto." },
        task_id: { type: "string", description: "Uma tarefa, com resultado completo e todos os campos." },
        idle: { type: "boolean", description: "Lista candidatas a fechar e motivos das demais, sem fechar nada." },
        detail: { type: "boolean", description: "Linhas completas (sem compactar) de todas as tarefas filtradas." },
        usage: {
          type: "boolean",
          description: "Inclui o uso de tokens e turnos da sessão do orquestrador (origem do turno indisponível).",
        },
      },
      additionalProperties: false,
    },
    async execute(
      _id: string,
      params: {
        all?: boolean;
        project_id?: string;
        task_id?: string;
        idle?: boolean;
        detail?: boolean;
        usage?: boolean;
      },
    ) {
      if (params.idle === true) {
        const herdr = ctx.herdr ?? new HerdrCli();
        const live = { tabIds: await herdr.tabIds(), panes: await herdr.panes() };
        return asText(
          idleReport(orch.owned(), live, {
            now: Date.now(),
            prIdleAfterMs: prIdleMsFrom(process.env.PI_ORCH_PR_IDLE_MIN),
          }),
        );
      }
      const detail = params.detail === true || params.task_id !== undefined;
      const groups = buildStatus(orch.list(), Date.now(), {
        all: params.all === true || params.task_id !== undefined,
        oldHours: oldHoursFrom(process.env.PI_ORCH_OLD_HOURS),
        projectId: params.project_id,
        taskId: params.task_id,
        fullResult: detail,
      });
      const view = detail ? groups : compactStatus(groups);
      const projects = view.map((g) => ({
        ...g,
        tasks: g.tasks.map((r) => ({ ...r, deadline_at: formatBrasilia(r.deadline_at) })),
      }));
      return Promise.resolve(asText(params.usage === true ? { projects, orquestrador: ctx.usage() } : projects));
    },
  };
}

function toolOrchInbox(ctx: OrchestratorToolContext) {
  const { orch, assertWritable } = ctx;
  return {
    name: "orch_inbox",
    label: "orch inbox",
    description:
      "Mostra decisões abertas (bloqueadas) e tarefas concluídas, falhas ou expiradas ainda não avisadas: até 40 itens, decisões primeiro. `omitted` conta os que ficaram para a próxima leitura (só os exibidos são marcados como entregues). Por padrão cada aviso terminal aparece uma vez (consume=true). consume=false é leitura pura: não coleta relatórios prontos nem marca avisos como entregues; mostra só o estado já gravado. Resultado truncado a 300 caracteres; links traz as URLs do texto completo; texto completo em orch_status com task_id.",
    parameters: {
      type: "object",
      properties: {
        consume: { type: "boolean", description: "Marcar avisos terminais como entregues. Padrão true." },
        resolve_notice: {
          type: "string",
          description: "Id de um aviso do orquestrador (ex.: turno sem resposta) a dar por resolvido.",
        },
      },
      additionalProperties: false,
    },
    async execute(_id: string, params: { consume?: boolean; resolve_notice?: string }) {
      assertWritable();
      if (params.resolve_notice !== undefined) orch.resolveNotice(params.resolve_notice);
      const page = await orch.inboxPage({ consume: params.consume !== false, limit: INBOX_MAX_ITEMS });
      return asText({ items: page.items.map((ev) => compactEvent(ev)), omitted: page.omitted });
    },
  };
}

function toolOrchLogs(ctx: OrchestratorToolContext) {
  const { orch } = ctx;
  return {
    name: "orch_logs",
    label: "orch logs",
    description:
      "Mostra as últimas linhas do terminal de um worker (padrão 40, máximo 200), para acompanhar sem abrir a tab. Só lê se o painel ainda for da tarefa. Não consome LLM e não altera o estado.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        lines: { type: "number", description: "Linhas, de 1 a 200. Padrão 40." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { task_id: string; lines?: number }) {
      const tail = tailLog(await orch.logs(params.task_id, params.lines));
      return asText({ task_id: params.task_id, ...tail });
    },
  };
}

function toolOrchHistory(ctx: OrchestratorToolContext) {
  const { orch } = ctx;
  return {
    name: "orch_history",
    label: "orch history",
    description:
      "Mostra a cronologia de uma tarefa: pergunta do worker, entrega ao orquestrador, mensagens e respostas enviadas, relatórios, com remetente, destinatário, status e ID correlacionado. Compacta por padrão (20 itens, texto até 160 caracteres); use offset/next_offset para próxima página e detail=true para o texto completo (até 1200 caracteres por item). Só lê: não consome aviso nem altera estado.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        offset: { type: "number", description: "Item inicial, a partir de 0." },
        limit: { type: "number", description: "Itens por página, de 1 a 50. Padrão 20." },
        detail: { type: "boolean", description: "Traz o texto completo de cada item." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
    execute(_id: string, params: { task_id: string; offset?: number; limit?: number; detail?: boolean }) {
      return Promise.resolve(asText({ task_id: params.task_id, ...orch.history(params.task_id, params) }));
    },
  };
}

function toolOrchSend(ctx: OrchestratorToolContext) {
  const { orch, maxActive, assertWritable } = ctx;
  return {
    name: "orch_send",
    label: "orch send",
    description:
      "Envia text (instrução concreta restante) a task_id existente em estado running, blocked ou done; ask_id é obrigatório para responder a uma pergunta operacional pendente. Uma tarefa done pode ser reaberta no painel original se ainda pertencer a ela. A entrega ocorre após o turno atual; não interrompe o worker. Não use para delegar coordenação do usuário.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        text: { type: "string" },
        ask_id: {
          type: "string",
          description:
            "ID da pergunta operacional do aviso. Obrigatório quando há pergunta pendente do worker; a resposta sai do orquestrador, e repetir a mesma resposta é recusada.",
        },
        action_id: {
          type: "string",
          description: "Chave opcional de idempotência para correlacionar ack durável no worker.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Caminhos locais de imagens (png, jpg, gif, webp) para o worker ver. São copiados para a pasta da tarefa; o worker abre cada uma com a ferramenta read.",
        },
      },
      required: ["task_id", "text"],
      additionalProperties: false,
    },
    async execute(
      _id: string,
      params: { task_id: string; text: string; ask_id?: string; action_id?: string; images?: string[] },
    ) {
      assertWritable();
      if (orch.get(params.task_id).status === "done") {
        const full = capError(orch.activeCount(), 1, maxActive);
        if (full) throw new Error(full);
      }
      const task = await orch.send(params.task_id, params.text, params.ask_id, params.action_id, {
        images: params.images,
      });
      return asText({ task_id: task.task_id, status: task.status, delivered_after: "turno atual do worker" });
    },
  };
}

function toolOrchRelaunch(ctx: OrchestratorToolContext) {
  const { orch, assertWritable } = ctx;
  return {
    name: "orch_relaunch",
    label: "orch relaunch",
    description:
      "Relança uma tarefa que falhou, como tarefa nova ligada à anterior. Falha por cota exige um modelo diferente do que esgotou; outras falhas mantêm o modelo. Nunca roda sozinho: só quando o usuário pede. O novo worker recebe o relatório completo da anterior e, se a sessão dela ainda estiver em disco, uma cópia (fork) da conversa. A tarefa anterior e a sua worktree não mudam.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        model: { type: "string", description: "Modelo exato do relançamento. Obrigatório após falha por cota." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { task_id: string; model?: string }) {
      assertWritable();
      const task = await orch.relaunch(params.task_id, params.model);
      return asText({
        task_id: task.task_id,
        relaunched_from: task.relaunched_from ?? null,
        status: task.status,
        model: task.model,
      });
    },
  };
}

function toolOrchPlan(ctx: OrchestratorToolContext) {
  return {
    name: "orch_plan",
    label: "orch plan",
    description:
      "Gerencia planos. action='create' cria rascunho por UMA de duas rotas exclusivas: (A) issues do GitHub/Plane ou tarefas diretas: envie APENAS { action: 'create', id, title, items } (sem spec, tickets, target nem plan); (B) spec formal com status=approved: envie APENAS { action: 'create', id, title, spec, tickets, target } (sem items nem plan). Demais ações: show (lista/mostra id), approve (lança prontos), pause/cancel (id), update (exige plan e item). Use só os parâmetros da ação escolhida.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "show", "approve", "pause", "cancel", "update"] },
        id: { type: "string", description: "Slug único do plano em create/show/approve/pause/cancel." },
        plan: { type: "string", description: "Apenas para action='update': ID do plano (em create, use 'id')." },
        item: { type: "string", description: "Apenas para action='update': ID do item no plano." },
        status: { type: "string", enum: [...ITEM_STATUSES] },
        task_id: { type: "string" },
        pr: { type: "string" },
        auto_merge: { type: "boolean" },
        max_risk: { type: "string", enum: ["L0", "L1", "L2", "L3"] },
        operations: {
          type: "object",
          properties: {
            publish: { type: "boolean" },
            integrate: { type: "boolean" },
            integration_platforms: { type: "array", items: { type: "string", enum: ["github_pr", "direct_push"] } },
            items: { type: "array", items: { type: "string" } },
            close_ticket_on_verified_delivery: { type: "boolean" },
            cleanup_workers: { type: "boolean" },
            recovery_budget: { type: "integer", minimum: 0, maximum: MAX_AUTO_RELAUNCH },
          },
          additionalProperties: false,
        },
        title: { type: "string", description: "Título legível do plano (obrigatório em create)." },
        spec: {
          type: "string",
          description: "Apenas para rota B (spec formal aprovada, sem items): markdown da spec com status=approved.",
        },
        tickets: {
          type: "array",
          description: "Apenas para rota B (com spec e target, sem items): rascunhos de tickets da spec.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              source: { type: "string", description: "URL canônica da issue publicada no GitHub ou Plane." },
              parent_fingerprint: { type: "string" },
              what: { type: "string" },
              requirements: { type: "array", items: { type: "string" } },
              scenarios: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    given: { type: "string" },
                    when: { type: "string" },
                    then: { type: "string" },
                  },
                  required: ["id", "given", "when", "then"],
                  additionalProperties: false,
                },
              },
              context: { type: "string" },
              test_seams: { type: "array", items: { type: "string" } },
              non_goals: { type: "array", items: { type: "string" } },
              blocked_by: { type: "array", items: { type: "string" } },
              validation: { type: "array", items: { type: "string" } },
              dod: { type: "array", items: { type: "string" } },
            },
            required: [
              "id",
              "title",
              "parent_fingerprint",
              "what",
              "requirements",
              "scenarios",
              "context",
              "test_seams",
              "non_goals",
              "blocked_by",
              "validation",
              "dod",
            ],
            additionalProperties: false,
          },
        },
        target: {
          type: "object",
          description: "Apenas para rota B (com spec e tickets, sem items): destino padrão dos workers.",
          properties: {
            project_path: { type: "string" },
            mode: { type: "string", enum: ["report", "direct-pr", "direct-push", "design"] },
            role: { type: "string" },
            model: { type: "string" },
          },
          required: ["project_path", "mode"],
          additionalProperties: false,
        },
        items: {
          type: "array",
          description:
            "Rota A recomendada para issues GitHub/Plane ou tarefas diretas (NÃO combine com spec/tickets/target).",
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  title: { type: "string" },
                  depends_on: { type: "array", items: { type: "string" } },
                  delegate: {
                    type: "object",
                    properties: {
                      project_path: { type: "string" },
                      role: { type: "string" },
                      request: { type: "string" },
                      objective: { type: "string" },
                      mode: { type: "string", enum: ["report", "direct-pr", "direct-push", "design"] },
                      model: { type: "string" },
                      source: {
                        type: "string",
                        description:
                          "URL canônica da issue de origem no GitHub ou Plane (opcional quando a spec estiver completa em texto).",
                      },
                      branch: { type: "string" },
                      acceptance: {
                        type: "array",
                        items: { type: "string" },
                        description:
                          "Critérios de aceite verificáveis. Obrigatórios quando houver source em direct-pr e direct-push.",
                      },
                    },
                    required: ["project_path", "request", "objective", "mode"],
                    additionalProperties: false,
                  },
                },
                required: ["title"],
                additionalProperties: false,
              },
            ],
          },
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(
      _id: string,
      raw: Record<string, unknown>,
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      toolCtx?: { ui: { confirm: (title: string, message: string) => Promise<boolean> } },
    ) {
      return executeOrchPlan(ctx, raw, toolCtx);
    },
  };
}

function toolOrchScopeVerdict(ctx: OrchestratorToolContext) {
  const { assertWritable } = ctx;
  return {
    name: "orch_scope_verdict",
    label: "orch scope verdict",
    description:
      "Registra o seu parecer (orquestrador) sobre a revisão de escopo de um item cujo worker reportou done. raw é o JSON: verdict (aligned, out_of_scope, unverified) e reason. Parecer fora do escopo bloqueia o item.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        raw: { type: "string", description: "JSON do subagent, sem alterações" },
      },
      required: ["task_id", "raw"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { task_id: string; raw: string }) {
      assertWritable();
      return asText(await ctx.scopeVerdict(params.task_id, params.raw));
    },
  };
}

function toolOrchClose(ctx: OrchestratorToolContext) {
  const { orch, assertWritable } = ctx;
  return {
    name: "orch_close",
    label: "orch close",
    description:
      "Fecha a tab ou libera a worktree de tarefa terminal. action release usa as mesmas checagens seguras; padrão close.",
    parameters: {
      type: "object",
      properties: { task_id: { type: "string" }, action: { type: "string", enum: ["close", "release"] } },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_id: string, params: Record<string, unknown>) {
      assertWritable();
      const taskId = textOf(params.task_id);
      if (params.action === "release") {
        const task = orch.release(taskId);
        return asText({ task_id: task.task_id, status: task.status, worktree_note: task.worktree_note ?? null });
      }
      const current = orch.list().find((x) => x.task_id === taskId);
      const blocked = current ? closeBlocker(current) : null;
      if (blocked) throw new Error(blocked);
      const outcome = await orch.closeOutcome(taskId);
      return asText({
        task_id: outcome.task.task_id,
        status: outcome.task.status,
        tab_closed: outcome.closed,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      });
    },
  };
}

function toolOrchUsage(ctx: OrchestratorToolContext) {
  const { orch } = ctx;
  return {
    name: "orch_usage",
    label: "orch usage",
    description:
      "Mostra o uso de tokens e custo das tarefas desta sessão: totais, taxa de acerto de cache (denominador: entrada + leitura de cache + escrita de cache), custo informado pelo provedor separado do estimado, e totais por modelo. Somente leitura.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute() {
      return Promise.resolve(asText(summarizeUsage(orch.owned().map((t) => ({ model: t.model, usage: t.usage })))));
    },
  };
}

function toolOrchCancel(ctx: OrchestratorToolContext) {
  const { orch, queue, assertWritable } = ctx;
  return {
    name: "orch_cancel",
    label: "orch cancel",
    description: "Cancela uma tarefa ativa fechando somente a tab que o orquestrador criou. Não apaga relatórios.",
    parameters: {
      type: "object",
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { task_id: string }) {
      assertWritable();
      const task = await orch.cancel(params.task_id);
      void queue.fix?.settle(params.task_id).then(() => queue.fix?.pump());
      return asText({ task_id: task.task_id, status: task.status });
    },
  };
}

function mergeInputFrom(params: Record<string, unknown>): OrchMergeInput {
  return {
    ...(typeof params.task_id === "string" ? { task_id: params.task_id } : {}),
    ...(typeof params.pr_url === "string" ? { pr_url: params.pr_url } : {}),
    ...(typeof params.project_path === "string" ? { project_path: params.project_path } : {}),
    ...(typeof params.method === "string" ? { method: params.method as OrchMergeInput["method"] } : {}),
    ...(typeof params.close_worker === "boolean" ? { close_worker: params.close_worker } : {}),
  };
}

function toolOrchMerge(ctx: OrchestratorToolContext) {
  const { assertWritable } = ctx;
  return {
    name: "orch_merge",
    label: "orch merge",
    description:
      "Faz merge de PR aberta no GitHub pelo orquestrador após validar OPEN, MERGEABLE, sem conflito, checks verdes e --match-head-commit (nunca usa --admin). Fecha o worker por padrão após o merge (close_worker=false mantém o painel aberto).",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Tarefa associada à PR (opcional se informar pr_url)." },
        pr_url: { type: "string", description: "URL da PR no GitHub (opcional se task_id já tiver PR)." },
        project_path: { type: "string", description: "Caminho do repo local (opcional)." },
        method: { type: "string", enum: ["squash", "merge", "rebase"], description: "Padrão squash." },
        close_worker: { type: "boolean", description: "Fecha a tab do worker após o merge (padrão true)." },
      },
      additionalProperties: false,
    },
    async execute(_id: string, params: Record<string, unknown>) {
      assertWritable();
      if (!ctx.mergePr) throw new Error("orch_merge indisponível neste contexto");
      return asText(await ctx.mergePr(mergeInputFrom(params)));
    },
  };
}

export function registerOrchestratorTools(pi: ExtensionAPI, ctx: OrchestratorToolContext): void {
  pi.registerTool(toolOrchDelegate(ctx));
  pi.registerTool(toolOrchFixRedPrs(ctx));
  pi.registerTool(toolOrchLocateProject());
  pi.registerTool(toolOrchStatus(ctx));
  pi.registerTool(toolOrchInbox(ctx));
  pi.registerTool(toolOrchLogs(ctx));
  pi.registerTool(toolOrchHistory(ctx));
  pi.registerTool(toolOrchSend(ctx));
  pi.registerTool(toolOrchRelaunch(ctx));
  pi.registerTool(toolOrchPlan(ctx));
  pi.registerTool(toolOrchScopeVerdict(ctx));
  pi.registerTool(toolOrchClose(ctx));
  pi.registerTool(toolOrchMerge(ctx));
  pi.registerTool(toolOrchUsage(ctx));
  pi.registerTool(toolOrchCancel(ctx));
}

type PlanApprovalUi = { ui: { confirm: (title: string, message: string) => Promise<boolean> } };

function assertIntegrationGrant(
  autoMerge: boolean | undefined,
  maxRisk: string | undefined,
  operations: Record<string, unknown>,
): void {
  const requested = operations.integrate !== false && (autoMerge === true || operations.integrate === true);
  if (!requested) return;
  if (maxRisk === undefined) throw new Error("max_risk obrigatório para autorização de integração");
  if (!Array.isArray(operations.integration_platforms) || operations.integration_platforms.length === 0)
    throw new Error("integration_platforms obrigatório para autorização de integração");
}

async function authorizationForApproval(
  planStore: PlanStore,
  id: string,
  autoMerge: boolean | undefined,
  maxRisk: string | undefined,
  operations: Record<string, unknown> | undefined,
  toolCtx: PlanApprovalUi | undefined,
): Promise<import("./plans.ts").PlanAuthorizationGrant> {
  const approvedBy = process.env.PI_ORCH_APPROVER_ID?.trim();
  if (!approvedBy) throw new Error("PI_ORCH_APPROVER_ID ausente; aprovação humana bloqueada");
  const current = planStore.show(id);
  const operationRecord = operations ?? {};
  assertIntegrationGrant(autoMerge, maxRisk, operationRecord);
  if (!toolCtx) throw new Error("confirmação humana indisponível; aprovação bloqueada");
  const cleanupWorkers = operationRecord.cleanup_workers !== false;
  const recoveryBudget =
    typeof operationRecord.recovery_budget === "number" ? operationRecord.recovery_budget : MAX_AUTO_RELAUNCH;
  const confirmed = await toolCtx.ui.confirm(
    "Confirmar aprovação do plano",
    JSON.stringify({
      id,
      title: current.title,
      items: current.items.map((item) => ({ id: item.id, title: item.title })),
      auto_merge: autoMerge === true,
      max_risk: maxRisk ?? null,
      operations: {
        ...operationRecord,
        cleanup_workers: cleanupWorkers,
        recovery_budget: recoveryBudget,
      },
    }),
  );
  if (!confirmed) throw new Error("aprovação cancelada pelo usuário");
  return {
    policy_version: 1,
    approved_by: approvedBy,
    approved_at: new Date().toISOString(),
    item_ids: current.items.map((item) => item.id),
    close_ticket_on_verified_delivery: operationRecord.close_ticket_on_verified_delivery === true,
    cleanup_workers: cleanupWorkers,
    recovery_budget: recoveryBudget,
    integration_platforms: Array.isArray(operationRecord.integration_platforms)
      ? (operationRecord.integration_platforms as ("github_pr" | "direct_push")[])
      : [],
  };
}

async function executePlanAction(
  ctx: OrchestratorToolContext,
  raw: Record<string, unknown>,
  action: PlanAction,
  id: string,
  toolCtx?: PlanApprovalUi,
) {
  const { planStore, launchReady } = ctx;
  const operations =
    typeof raw.operations === "object" && raw.operations !== null
      ? (raw.operations as Record<string, unknown>)
      : undefined;
  const autoMerge = typeof raw.auto_merge === "boolean" ? raw.auto_merge : undefined;
  const maxRisk = typeof raw.max_risk === "string" ? raw.max_risk : undefined;
  const authorization =
    action === "approve"
      ? await authorizationForApproval(planStore, id, autoMerge, maxRisk, operations, toolCtx)
      : undefined;
  const plan = planStore.act(
    id,
    action,
    action === "approve" ? autoMerge : undefined,
    action === "approve" ? maxRisk : undefined,
    action === "approve" && typeof raw.operations === "object" && raw.operations !== null ? raw.operations : undefined,
    authorization,
  );
  const dirty =
    action === "approve"
      ? dirtyOriginNotice(
          plan.items.map((item) => item.delegate?.project_path).filter((p): p is string => typeof p === "string"),
        )
      : null;
  return (action === "approve" ? launchReady(id) : Promise.resolve()).then(() =>
    asText({ id: plan.id, state: planStore.show(id).state, ...(dirty ? { notices: [dirty] } : {}) }),
  );
}

function executePlanUpdate(ctx: OrchestratorToolContext, raw: Record<string, unknown>) {
  const { planStore } = ctx;
  if (typeof raw.plan !== "string" || typeof raw.item !== "string") throw new Error("update exige plan e item");
  const fields: { status?: ItemStatus; task_id?: string; pr?: string } = {};
  if (raw.status !== undefined) fields.status = textOf(raw.status) as ItemStatus;
  if (raw.task_id !== undefined) fields.task_id = textOf(raw.task_id);
  if (raw.pr !== undefined) fields.pr = textOf(raw.pr);
  return asText(planStore.update(raw.plan, raw.item, fields));
}

async function executeOrchPlan(ctx: OrchestratorToolContext, raw: Record<string, unknown>, toolCtx?: PlanApprovalUi) {
  ctx.assertWritable();
  const action = textOf(raw.action);
  const id = textOf(raw.id);
  if (action === "show") return asText(id ? ctx.planStore.show(id) : { plans: ctx.planStore.list() });
  if (action === "approve" || action === "pause" || action === "cancel") {
    if (!id) throw new Error(`${action} exige id`);
    return executePlanAction(ctx, raw, action, id, toolCtx);
  }
  if (action === "update") return executePlanUpdate(ctx, raw);
  return createOrchPlan(ctx, raw);
}
function createOrchPlan(ctx: OrchestratorToolContext, raw: Record<string, unknown>) {
  const { planStore } = ctx;
  if (typeof raw.id !== "string" || typeof raw.title !== "string") {
    throw new Error("create exige id e title (não use 'plan' em create)");
  }
  const specKeys = (["spec", "tickets", "target"] as const).filter((k) => raw[k] !== undefined);
  let items: (string | ItemInput)[];
  if (specKeys.length > 0) {
    if (raw.items !== undefined) {
      throw new Error(
        `items e spec/tickets/target são mutuamente exclusivos (remova ${specKeys.join(", ")} para criar o plano com items)`,
      );
    }
    if (
      typeof raw.spec !== "string" ||
      !Array.isArray(raw.tickets) ||
      typeof raw.target !== "object" ||
      raw.target === null
    ) {
      throw new Error(
        "plano vinculado a spec exige spec, tickets e target (para issues diretas sem spec formal aprovada, remova spec/tickets/target e envie apenas items)",
      );
    }
    items = planItemsFromTickets(
      raw.spec,
      raw.tickets as TicketDraft[],
      raw.target as Pick<PlanDelegate, "project_path" | "mode" | "role" | "model">,
    );
  } else {
    if (!Array.isArray(raw.items)) {
      throw new Error(
        "forneça items ou o trio spec/tickets/target (para issues/tarefas diretas envie { action: 'create', id, title, items })",
      );
    }
    items = raw.items as (string | ItemInput)[];
  }
  requireIssueSources(items);
  const plan = planStore.create(String(raw.id ?? ""), String(raw.title ?? ""), items);
  const delegated = plan.items.filter((i) => i.delegate !== null).length;
  return asText({ id: plan.id, items: plan.items.length, lancaveis: delegated });
}
