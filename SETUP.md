# Setup da Pi Factory

A instalação é local ao repositório. O bootstrap não lê nem escreve em `~/.pi/agent`, settings globais ou `~/.pi/orchestrator`.

## Pré-requisitos

| Requisito                                    | Perfil            | Como conferir                                         |
| -------------------------------------------- | ----------------- | ----------------------------------------------------- |
| Node.js 22.18 ou mais                        | minimal, complete | `node -v`                                             |
| git                                          | minimal, complete | `git --version`                                       |
| Pi 1.5.2                                     | minimal, complete | `pi --version`                                        |
| Herdr 0.9.x (dentro de um pane)              | minimal, complete | `herdr --version`                                     |
| treehouse                                    | minimal, complete | `treehouse --version`                                 |
| GitHub CLI (`gh`) autenticado na conta certa | complete          | `gh --version` e autenticação previamente configurada |
| Hook de review versionado no repositório     | complete          | `src/pr-review/hook.ts`                               |

O perfil **minimal** é suficiente para tarefas `report`. O perfil **complete** cobre tarefas `direct-pr` e `design`. Oracle (`pi-subagents`) e skills pessoais são opcionais: a instalação de `~/.pi/agent` não é requisito para bootstrap nem para `doctor:complete`.

## Instalação

```bash
git clone <repo> && cd pi-orchestrator
npm run bootstrap        # npm ci e core.hooksPath no escopo local
npm run doctor           # perfil minimal
npm run doctor:complete  # requisitos do perfil complete
npm test && npm run quality
```

Depois, dentro de um pane do Herdr, use `bin/pi-factory` (ou `bin/pi-orch`).

## Protocolos essenciais

Os protocolos essenciais de ticket, TDD (Test-Driven Development — desenvolvimento guiado por testes) RED/GREEN e validação estão versionados em [`AGENTS.md`](AGENTS.md). Skills pessoais podem complementar esses protocolos, mas não os substituem.

## Integrações pessoais opcionais

`pi-subagents` pode habilitar Oracle e pesquisa. Se configurado nas settings pessoais do Pi, use `npm:pi-subagents@0.88.0`; o doctor não altera settings. Skills pessoais como `implement` e `tdd` também podem ser instaladas a partir de fontes confiáveis. A origem das skills Matt Pocock não foi verificada, e o repositório não as copia nem redistribui.

## Doctor

`npm run doctor` e `npm run doctor:complete` são somente leitura. `[ready]` atende ao requisito, `[missing]` bloqueia o perfil e mostra `corrija:`, e `[optional]` não bloqueia. Variáveis de ambiente são mostradas apenas como definidas ou ausentes; seus valores nunca são impressos. O doctor sai com código 1 se houver requisitos obrigatórios faltando.

## Bootstrap

`npm run bootstrap` é idempotente. Só grava `node_modules/.pi-factory-lock.sha256` após `npm ci` bem-sucedido; instalação interrompida será refeita na próxima execução. O bootstrap não faz commit, push, abre PR nem merge.

## Compatibilidade e rollback

Os launchers `bin/pi-factory` e `bin/pi-orch` não mudaram; `pi-orch` é alias de `pi-factory`. O bootstrap não lê nem altera `~/.pi/orchestrator` ou `~/.pi/agent`.

Para remover as dependências locais, apague `node_modules/`. Para desfazer o hook local, execute `git config --local --unset core.hooksPath`. A mudança do repositório pode ser revertida pelo commit/PR; o setup não instala componentes globais que precisem de limpeza.

## WSL

O doctor identifica WSL2 pelo kernel `microsoft-standard-WSL2`. Herdr precisa estar instalado no Linux/WSL para o launcher funcionar.
