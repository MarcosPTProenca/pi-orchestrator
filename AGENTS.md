# Protocolos essenciais de execução

Estas regras essenciais são versionadas com o projeto. Skills e integrações pessoais podem complementar o fluxo, mas não substituem estes protocolos.

## Escopo e tickets

- Execute somente o escopo autorizado no ticket. Se faltar critério verificável ou houver ambiguidade que mude produto, arquitetura ou escopo, pare e peça decisão; não invente requisitos.
- Preserve autoridade limitada: ações consequentes, publicação fora do escopo e decisões reservadas ao usuário exigem aprovação explícita.
- Todo ticket deve ter critérios de aceite observáveis e verificações correspondentes. Um relato do agente não é prova de conclusão.
- Faça a menor mudança que satisfaça o ticket; não inclua refatorações ou dependências sem necessidade demonstrada.

## Testes primeiro (TDD — Test-Driven Development)

- Para cada comportamento novo ou alterado, escreva primeiro um teste focalizado e execute-o para observar RED (falha pelo comportamento ausente).
- Implemente a menor correção e execute o mesmo teste para observar GREEN (passagem). Repita RED → GREEN para cada fatia de comportamento.
- Falha apenas de setup não conta como RED. Não implemente primeiro para depois acrescentar testes.
- Priorize testes de ponta a ponta (E2E — end-to-end) pelos entry points reais; complemente com testes unitários. Se a infraestrutura impedir E2E, informe a limitação sem declarar o teste como aprovado.
- Testes devem ser determinísticos; não repita testes instáveis até passarem. Isole e corrija a causa.

## Verificação e entrega

- Execute as verificações aplicáveis do projeto: testes, typecheck, lint, formatação, quality gates e build. Registre comando e resultado; marque como não executado o que não rodar.
- Revise o diff completo, confirme que cada alteração serve ao ticket e que nenhuma validação ou gate foi enfraquecido.
- Compare a mudança com `VISION.md`: preserve entrega verificável, autoridade limitada, reprodutibilidade e simplicidade operacional. Não edite `VISION.md` sem aprovação explícita.
- Não declare conclusão enquanto critérios ou gates obrigatórios estiverem falhando. Identifique riscos e verificações pendentes com clareza.
