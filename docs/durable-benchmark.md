# Benchmark Comparativo: Legacy vs Pi Durable (#342)

Gerado por `npm run bench:durable` ([scripts/bench-durable.ts](../scripts/bench-durable.ts)).
Cada métrica explicita se foi medida via `[real]`, `[simulado]` (provider faux/harness isolado) ou `NOT RUN`.

| Cenário                                             | Classificação | Resultado medido                                      | Notas                                                                                                                                                       |
| --------------------------------------------------- | ------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supervisão ociosa (40 ciclos sweep+idle)            | `[simulado]`  | `llmWakeups=0`, total `1.22ms`, event-loop p95 `0ms`  | `OrchestratorSupervisor` fora da `ExtensionAPI`, 0 turnos LLM em idle                                                                                       |
| Despertar por webhook HTTP (`postToHook`)           | `[simulado]`  | 1ª chamada `9.45ms`, mediana aquecida `11.11ms`       | Wakeup direto via HTTP local sem aguardar timer de sweep                                                                                                    |
| Turno Durable SQLite (3 tool calls paralelas)       | `[simulado]`  | Abertura `73.3ms`, turno completo `127.2ms`           | `openDurableHost` + `fauxProvider` + `node:sqlite`                                                                                                          |
| Reconciliação fail-closed de outbox + `acks.json`   | `[simulado]`  | `5.93ms`                                              | `Orchestrator.reconcile()` resolvendo `in_flight` via `acks.json`                                                                                           |
| Registro nativo via Pi CLI 1.7.0 (`--list-models`)  | `[real]`      | Carregou `pi-orch-durable/orchestrator` em `1579.3ms` | `--agent-dir` isolado em temp dir; `~/.pi/agent` não tocado                                                                                                 |
| E2E completo com Herdr pane + chamada paga LLM real | `NOT RUN`     | —                                                     | Exige pane ativo do Herdr (`HERDR_ENV=1`) e chamada externa autenticada a provider pago; coberto em ambiente isolado por testes `[simulado]` + E2E git real |
