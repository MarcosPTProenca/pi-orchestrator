# ADR 0002: Pi Factory Always-On, Proatividade Firstmate e Web UI Minimalista

- **Status:** Aceito na F0 (decisões D1–D10 pendentes de aprovação individual nas fases F1–F5)
- **Data:** 2026-12-06
- **Repositório alvo:** `/home/marcos_pinho/github/pi-orchestrator`
- **Revisão independente:** Achados arquiteturais do Oracle (`B1–B5`, `I1–I7`, `M1–M3`) já incorporados abaixo.

---

## 1. Contexto e motivação

Hoje o runtime `pi-durable` roda acoplado à sessão TUI do Pi dentro de uma pane do Herdr (`bin/pi-factory` -> `exec pi -e src/index.ts -e src/durable-ext.ts`). Isso gera quatro limitações estruturais:

1. **Não é _always-on_:** fechar ou reiniciar a aba encerra o processo do supervisor e mata o acompanhamento ativo; reabrir sem `--continue` cria outro SQLite isolado.
2. **Passividade percebida:** os watchers em memória (`PrActionWatch`, `StallWatch`, `IdleWatch`, `NoticeClaims`) se perdem a cada restart, não há _turn-end backstop_ impedindo o orquestrador de parar mudo quando resta ação óbvia, e a recuperação automática recusa estados `lost`/`timeout`.
3. **Acoplamento ao Herdr:** `isPrWatched()`, `idle.ts`, `merge.ts` e `ExtensionRuntime` dependem de `tab_id`/`pane_id`/`terminal_id` e chamadas diretas a `HerdrCli`, causando panes órfãs, falhas silenciosas e ausência de streaming estruturado do turno dos workers.
4. **Limitação visual e multimodal no terminal (WSL2):** falta suporte fluido a envio/visualização de imagens no chat/workers e faltam Cards de decisão/entrega (AskUser estruturado, Antes/Depois, faixa de fatos de PR e preview interativo de frontend) inspirados no `infinitary-apps`.

A decisão é evoluir o próprio `pi-orchestrator` (após atualização aprovada do `VISION.md`) para uma arquitetura com **daemon headless (`pi-factoryd`)**, **proatividade durável estilo Firstmate** e **interface web local minimalista estilo Orca + Cards do Infinitary**.

---

## 2. Glossário de Domínio (Vocabulário Canônico)

| Termo canônico      | Papel e fronteira                                                                                                                                                                                                      | Fonte de verdade                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Orquestrador**    | Interface principal por projeto com o usuário; investiga, planeja, delega, acompanha e age via `pi-factoryd`. Roda 1 `Conversation` isolada por projeto dentro de um único `Harness`.                                  | `$PI_ORCH_STATE_DIR/daemon/conversation.sqlite` + `SYSTEM_PROMPT` / `tools.ts` |
| **Worker**          | Agente executor isolado em worktree (`treehouse`) + sandbox (`bwrap`), operando em `pi --mode rpc` via `WorkerBackend` (ou `HerdrWorkerBackend` opcional). Comunica apenas com o Orquestrador.                         | `<task_dir>/` (`ticket.json`, `acks.json`, `worker.sock`, log JSONL)           |
| **Task**            | Unidade de execução delegada com `task_id`, `mode`, `status`, `branch`, `source`, `artifacts` e `verification`.                                                                                                        | `$PI_ORCH_STATE_DIR/state.json` (`Store`)                                      |
| **Plan / PlanItem** | DAG de entrega com escopo autorizado, `launch_key`, dependências, `max_risk` e orçamento de recuperação (`recovery_budget`).                                                                                           | `$PI_ORCH_STATE_DIR/plans/*.json` (`PlanStore`)                                |
| **Wake**            | Evento durável unificado gerado por classificadores determinísticos, webhooks ou hooks; alimenta o turno do Orquestrador sem polling LLM ocioso. Substitui filas e caches em memória.                                  | `$PI_ORCH_STATE_DIR/daemon/wakes.json` (`WakeQueue`)                           |
| **Card**            | Artefato único de interface emitido por `emit_card` (tipos inferidos: `Decision`, `Merge`, `Note`, `Attention`), com `lifecycle_id` e `offer_id` imutáveis, perguntas estruturadas, imagens ou HTML preview sandboxed. | `$PI_ORCH_STATE_DIR/daemon/cards/*.json` (`CardStore`)                         |
| **MediaAttachment** | Arquivo de imagem enviado no chat/steer ou capturado como evidência (Antes/Depois), salvo em disco privado e pré-validado/redimensionado antes de tocar o provedor LLM.                                                | `$PI_ORCH_STATE_DIR/daemon/media/<sha256>.<ext>` (`MediaStore`)                |

**Colisões resolvidas:**

- Mantemos `Orquestrador`, `Worker`, `Task` e `Plan` já consolidados no `pi-orchestrator`, **sem renomear** para `First Mate` / `Crewmate` em código/UI.
- Adotamos `Wake` e `Card` como primitivos novos de proatividade e interface.
- `Notice`, `WatchEvent` e caches soltos em memória (`NoticeBatcher`, `PrActionWatch`, `StallWatch`, `IdleWatch`) convergem gradualmente para a `WakeQueue` durável.

---

## 3. Decisões Arquiteturais e Incorporação da Auditoria Oracle

### D1–D3 (`[você disse]`) — Norte do Produto

- **D1:** Evoluir o `pi-orchestrator` atualizando explicitamente o `VISION.md` (com aprovação explícita) para remover a restrição contra frontend web dedicado e tornar o Herdr um backend opcional.
- **D2:** Replicar o modelo de proatividade do `firstmate`: classificadores zero-token (detecção de processo/PID, eventos JSONL/worktree antes de declarar `wedge`, PR/CI/review/conflito, fold de decisões abertas), fila durável de `Wakes` e trava de fim de turno (_turn-end backstop_).
- **D3:** Construir interface web local minimalista (estética limpa de terminal estilo Orca) com suporte completo a imagens e `Card`s de decisão/AskUser/entrega inspirados no `infinitary-apps`.

### B1 + M1 (D9) — Hardening do Sandbox `bwrap` e Isolamento de Segredos

- Guardar segredos do daemon (token HTTP, assinatura/sessão) e estado privado (`conversation.sqlite`, `cards/`, `media/`, `wakes.json`) sob diretório exclusivo `$PI_ORCH_STATE_DIR/daemon/` (ou `$XDG_RUNTIME_DIR/pi-factoryd/`).
- Em `src/shared/worker-sandbox.ts` (`workerSandboxArgs`), mascarar o diretório do daemon com `--tmpfs` (idêntico à correção de `SSH_CONFIG_DROPIN_DIR`) e isolar processos com `--unshare-pid --proc /proc`. Nunca passar tokens do daemon via env herdável ou `argv`.
- **M1:** No modo daemon, o `ReviewDispatcher` roda exclusivamente no `pi-factoryd`; remover `--bind <reviews> <reviews>` gravável do worker em `workerSandboxArgs`, eliminando a superfície de adulteração de vereditos documentada em `src/shared/review-verdict.ts`.

### B2 (D6) — Execução Pura sobre `Harness` no Daemon

- O daemon `pi-factoryd` roda `@earendil-works/pi-durable@1.7.0` (`Harness`) diretamente sem wrapper de TUI do Pi, exigindo:
  1. Portar as 15 tools `orch_*` + `emit_card` + `orchestratorToolGate` + `oracleCallGate` para `ToolRegistration` / `ToolTask` (`beforeTool`/`afterTool`).
  2. Prover ferramentas nativas de inspeção (`grep`, `find`, `ls` ao lado de `read`/`bash` de `createCodingTools`), runner de `subagent` (`oracle-ro`, `researcher`, `log-researcher`) e bridge MCP/skills configurada.
  3. Substituir `toolCtx.ui.confirm` de `authorizationForApproval` (`orch_plan approve`) por `ToolPark` do `Harness`, resolvido quando o humano aprova o Card de Plano na Web UI.
  4. Promover `@earendil-works/pi-coding-agent` (ou extrair `ModelRuntime`) de `devDependencies` para `dependencies` no `package.json`.

### B3 (D4) — `HeadlessWorkerBackend` sobre `pi --mode rpc`

- **Descartado:** `pi --mode json`, pois `print-mode.js` é _single-shot_ e chama `disposeRuntime()` ao fim do primeiro turno (incompatível com `orch_ask`, `orch_request_replan` e fixes de CI/review).
- **Adotado:** `pi --mode rpc` nativo da versão `1.7.0`, com stream JSONL estruturado no `stdout` e comandos `prompt`, `steer`, `follow_up`, `abort`, `get_state` via `stdin` (suportando `images?: ImageContent[]` nativamente sem montar `MediaStore` dentro do `bwrap`).
- Para sobreviver a restarts do `pi-factoryd` sem disparar `onInputEnd` no worker, cada worker nasce sob um shim fino ligado a `<task_dir>/worker.sock` (já `--bind` RW no `bwrap`), complementado por retomada via `--session <SESSION_POINTER>`.
- Testes devem comprovar que `steer`/`follow_up` via RPC disparam `recordPromptAck` em `worker-ext.ts` mantendo `src/durable/reconcile.ts` funcional.

### B4 (D5) — 1 Daemon Global, 1 `Harness`, 1 `Conversation` por Projeto e Locks

- 1 processo daemon (`pi-factoryd` via `systemd --user`) e 1 instância `Harness` compartilhada, porém com **1 `Conversation` ownerless por projeto** (`harness.createConversation({ ownership: { kind: "ownerless" }, agent: { cwd: projectPath } })`).
- Isso elimina bloqueio de fila (`LiveRun` único por conversa) e contaminação de `CompactionTask` entre repositórios distintos, enquanto a Web UI oferece visão unificada e Deck agregado de todos os projetos.
- Estender `src/shared/lock.ts` (`owner.json`) para `runtime: "legacy" | "durable" | "daemon"`, permitindo corte gradual seguro projeto a projeto.
- Eliminar acoplamentos a `process.cwd()` em `oracle-guard.ts`, `merge.ts` e `extension.ts`.
- Adicionar lock e arquivo `.tmp` único por PID/hex em `PlanStore.write` (`plans.ts`) e `FixLoopStore.save` (`fix-loop.ts`).

### B5 — Pipeline Seguro de Imagens

- O daemon salva uploads em `$PI_ORCH_STATE_DIR/daemon/media/`, valida tipo/tamanho e chama obrigatoriamente `fitImage()` + `createNodePhotonImages()` (`@earendil-works/pi-durable/images/node`) **antes** de `conversation.submit()` — garantindo compatibilidade com `afterTool` e impedindo que imagem corrompida/gigante poison-lock o transcript inteiro.
- Verificar `model.input.includes("image")` antes de anexar `ImageContent` (removendo a trava fixa de `input: ["text"]` do bridge legado quando usando `Harness` direto).
- Evitar crescimento irreversível do `conversation.sqlite`: referenciar `media_id` nos metadados e controlar retenção/injeção em `GenerationTask.beforeRequest` / `ContextEdit`.

### I1–I7 + M2/M3 — Acoplamentos Herdr, Proatividade, Qualidade e Segurança Web

- **I1 (Limpeza Herdr):** Substituir `pane_id`/`tab_id`/`terminal_id` por `WorkerHandle` (`backend: "headless" | "herdr"`, `pid`, `proc_start_ticks`); corrigir `isPrWatched()` (hoje exige `!!t.tab_id`), remover `new HerdrCli()` hardcoded de `extension.ts` e `tools.ts`, tornar `herdr` opcional em `setup/dependencies.json` e adicionar checagem de `bwrap` no `doctor`.
- **I2 (Autoridade e Recovery):** Manter teto `L1` como padrão de `auto_merge` (`L2` exige opt-in explícito em `VISION.md` + ajuste coordenado em `risk-merge-gate.ts` / `merge-policy.ts`). Auto-recovery consulta obrigatoriamente `diagnoseLostTask` / `inspectLease` / `readPublishState` antes de retomar ou relançar, persistindo `recovery_budget` em disco.
- **I3 (Supervisão unificada):** Unificar `NoticeBatcher`, `pendingNotices`, `delivery_pending` e caches de memória na `WakeQueue` durável usando `lifecycle_id` como chave canônica de dedup; detectar _wedge_ combinando stream JSONL RPC + árvore `/proc/<pid>/task/*/children` + `mtime` filtrado (ignorando `.git`, `node_modules`, `target`); aplicar _turn-end backstop_ em `GenerationTask.onYield` limitado a no máximo 1–2 nudges por episódio.
- **I4 (Antes/Depois):** O contrato vive em `src/shared/delivery-docs.ts` + `src/shared/intake.ts` (não `ui-files.ts`), evoluindo para `before: MediaRef | { not_applicable: string }` (para telas novas) e isentando/regras próprias para `web/` neste repo.
- **I5 (Quality & Clean-Room):** `web/` entra como npm workspace ligado ao `package-lock.json` raiz; ajustar `eslint.config.mjs`, `knip.json`, `.prettierignore`, `tsconfig` mantendo `quality/targets.json` em **0/6** (zero comentários fora de `// keep:`/`// shortcut:`, zero clones, zero dead code, zero regressão cognitiva) e `check:clean-room` sem tocar `$HOME/.pi/agent`; atualizar `test/module-boundaries.test.ts` incluindo `daemon/`.
- **I6 (Cards & Preview HTML):** Faixa `SettleFacts` (checks, risco, review, `head_sha`, `ui_gate`, Antes/Depois) montada exclusivamente pelo `pi-factoryd`; clique de merge revalida `head_sha` com `--match-head-commit`; `emit_card` idempotente por `lifecycle_id`/`offer_id` reconciliado no replay; preview HTML em `<iframe sandbox="allow-scripts">` sem `allow-same-origin`, com CSP travado (`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none';`), validação de `event.source` + nonce por render, limite de payload e montagem sob demanda.
- **M2/M3 (SSE e Restart):** Expor eventos ao vivo via `Conversation.watch()` / `LiveDoc` do `pi-durable`; prever fluxo de rebuild de `web/dist` + restart controlado do `pi-factoryd` preservando workers `pi --mode rpc` em voo via `worker.sock`.
