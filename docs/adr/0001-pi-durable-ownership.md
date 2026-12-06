# ADR 0001: Ownership, Single Source of Truth e Transição para Pi Durable

- **Status:** Aceito (Fase 2 — padrão `durable`, rollback imediato via `PI_ORCH_RUNTIME=legacy`)
- **Escopo:** Issues `#340`, `#341`, `#342` (PR `#329`)

## Contexto

O Orquestrador precisa sobreviver a crashes (`SIGKILL`), reinícios de sessão e turnos multi-ferramenta sem duplicar efeitos externos irreversíveis (`orch_send`, `orch_delegate`), sem acoplar o loop de supervisão à UI do Pi e sem quebrar o runtime atual em produção enquanto validamos a camada durável em `@earendil-works/pi-durable`.

## Decisões

### 1. Matriz de Ownership e Fonte Única de Verdade (SSOT)

| Domínio                                   | Fonte Única de Verdade                   | Localização                                                               | Observações                                                                                        |
| ----------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Tarefas, status, `pending_ask`, outbox    | `Orchestrator` / `Store` (`state.json`)  | `$PI_ORCH_STATE_DIR/state.json` (default `~/.pi/orchestrator/state.json`) | Atualização atômica com lock de escrita (`withStateLock`) e lock por tarefa (`.oplock` com `pid`). |
| Confirmação de recebimento no worker      | Worker hook (`recordPromptAck`)          | `<task_dir>/acks.json`                                                    | Escrita atômica idempotente em `before_agent_start` antes da inferência do worker.                 |
| Planos e `launch_key`                     | `PlanStore`                              | `$PI_ORCH_STATE_DIR/plans/*.json`                                         | `launch_key = "<plan_id>/<item_id>/<attempt>"` evita relançamento duplicado pós-crash.             |
| Sessão LLM durável e replay de tools      | `@earendil-works/pi-durable` (`Harness`) | `$PI_ORCH_DURABLE_STATE_DIR/<hash(sessionId)>/conversation.sqlite`        | Nunca armazenado em `~/.pi/agent`.                                                                 |
| Posse única do projeto (legacy ↔ durable) | `owner.json` (`src/shared/lock.ts`)      | `$PI_ORCH_STATE_DIR/owners/<scopeKey>/owner.json`                         | Contém `pid`, `started_at`, `proc_start_ticks` (Linux) e `runtime`.                                |

### 2. Supervisão Event-Driven Fora da `ExtensionAPI`

- `OrchestratorSupervisor` (`src/orchestrator/supervisor.ts`) vive fora da `ExtensionAPI` e não importa `@earendil-works/pi-coding-agent`.
- Acorda o modelo exclusivamente em eventos relevantes via webhook local (`startHook`) ou mudanças reais de estado em `sweep()`, mantendo `0` turnos LLM durante períodos ociosos.
- `catchUp()` na reabertura reconcilia estado e entrega avisos pendentes uma única vez.

### 3. Política de Replay e Reconciliação Fail-Closed

- Tools puras de leitura/consulta (`read`, `grep`, `find`, `ls`, `orch_status`, `orch_inbox`, `orch_logs`, `orch_history`, `orch_usage`, `orch_locate_project`) têm `replay: "safe"`.
- Toda mutação (`orch_send`, `orch_delegate`, `orch_cancel`, `orch_close`, `orch_relaunch`, `orch_plan`, `bash`, `edit`, `write`, desconhecidas) usa `replay: "unsafe"`.
- Em crash pós-intenção, `ToolTask.afterTool` aciona `createDurableReconciler()`:
  - `orch_send` consulta `<task_dir>/acks.json`; se confirmado, marca `outbox=acknowledged` e orienta o modelo a não reenviar; sem ack, marca `needs_reconciliation` e falha fechado.
  - `orch_delegate` consulta `launch_key` no `Store`; se a tarefa existe, reconcilia como `acknowledged`; caso contrário, falha fechado.

### 4. Lock Único Endurecido (`legacy` ↔ `durable`)

- `legacy` e `durable` compartilham exatamente o mesmo `owner.json` em `acquireOwnership(dir, runtime)`.
- Em Linux, `procStartTicks(pid)` lê o campo 22 (`starttime`) de `/proc/<pid>/stat`; divergência entre `proc_start_ticks` gravado e o processo vivo atual identifica reciclagem de PID e libera retomada segura.

### 5. Estado Persistente vs Descartável e Higiene do Workspace

- **Persistente:** `state.json`, `plans/*.json`, `tasks/<id>/acks.json`, `durable/<sessionHash>/conversation.sqlite`.
- **Descartável (nunca copiado nem versionado):** worktrees temporárias de testes, `~/.pi/agent` (jamais tocado por testes/scripts), logs transitórios e tokens locais.
- Pacotes Pi unificados na raiz em `1.7.0` (`@earendil-works/{pi-coding-agent,pi-durable,pi-ai,chord}`).

### 6. Rollout como Padrão e Rollback Imediato

- `PI_ORCH_RUNTIME=legacy|durable` seleciona o runtime em `bin/pi-factory` e `src/orchestrator/extension.ts`.
- O padrão autorizado é **`durable`**; definir `PI_ORCH_RUNTIME=legacy` executa rollback imediato.
- Valores diferentes de `legacy`/`durable` falham fechado antes de abrir o Pi.
- **Rollback:** basta encerrar a sessão `durable` (liberando `owner.json`) e reiniciar com `PI_ORCH_RUNTIME=legacy`; `state.json`, `plans/`, `outbox`, `pending_ask` e `acks.json` permanecem integralmente legíveis sem migração destrutiva.
