# AGENTS.md — cabinet-erp-api (protocolo do agente)

Este arquivo é **só o protocolo de abertura**. As regras do projeto — contrato, stack,
proibições, isolamento, comandos, FECHAMENTO e escrita na memória — vivem no `CLAUDE.md`
deste repo. Ler o `CLAUDE.md` logo depois da ABERTURA. Não copiar nada dele para cá: duas
fontes do mesmo protocolo divergem, e isso já custou caro duas vezes neste projeto.

## ABERTURA — memória e tasks vêm antes de qualquer resposta
Antes de responder qualquer coisa (pergunta, diagnóstico ou código), executar a leitura e só
então falar. Resposta dada sem os três arquivos abertos é resposta de memória vaga.

1. **Ler os 3 arquivos num request só** — `project-core.md`, `current-state.md`,
   `next-task.md`, via `gh api graphql` com 3 aliases no
   `repository(owner:"doutorferr0", name:"projetos-claude")`, path
   `projetosClaude/vertz-erp/`. Pronto = os 3 textos na mão **e os 3 `oid` anotados**.
2. **Conferir o título** `# vertz-erp — ...` em cada arquivo. Leitura GraphQL já devolveu
   conteúdo de outro projeto; título errado = refazer via REST
   (`gh api repos/doutorferr0/projetos-claude/contents/projetosClaude/vertz-erp/<arquivo>`).
3. **Não responder só pelo `next-task.md`** — o fato que decide a divergência já esteve no
   `current-state`. Pronto = conseguir citar foco atual, estado exato e próxima ação.
4. **Tasks:** abrir `next-task.md` (@proxima-acao, @blockers) e `current-state.md`
   (@pendencias) e montar a TodoList da sessão a partir deles. Nenhuma task "lembrada" — ou
   está num dos três arquivos, ou no pedido do user.
5. **Falhou?** (`gh` sem auth, rede, path 404) → abrir a resposta com o erro **literal** e
   perguntar se segue sem memória. Nunca fingir leitura.
