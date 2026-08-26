# CLAUDE.md — cabinet-erp-api

Orientação para o agente neste repositório. Ler antes de qualquer tarefa.
Este repo = **backend do Cabinet**. O **front (`cabinet-erp-web`) é o dono do contrato**.
Memória compartilhada = `doutorferr0/projetos-claude` → `projetosClaude/vertz-erp`.

## Estilo de comunicação
PT-BR. Comprimir prosa, nunca substância. Cortar filler/cordialidade/preâmbulo. Preservar
raciocínio de decisão, trade-offs, causalidade. Não inventar dado — falta = "sem dado".
Revisão começa por problemas. Responder só o perguntado.

## REGRA DA FASE — O CONTRATO VEM DE FORA (inegociável)
`contracts/openapi-v1.json` é **cópia** da `main` do `cabinet-erp-web`. Aqui ele é LEI, não
rascunho.

- **Mudança de contrato entra por PR no `cabinet-erp-web`**, nunca editando o arquivo daqui.
  Depois: `pnpm sync:contract` + `pnpm codegen`, commitando os dois no mesmo PR.
- **A guarda é o CI:** o job `qualidade` roda `pnpm check:contract` (cópia divergente
  reprova) e refaz o codegen conferindo `git diff --exit-code src/api/contrato.ts`.
- **Rota que não está no contrato não existe.** Precisa de caminho novo → propor no front.
- **O contrato DECLARA a sessão** desde 17/08/2026: `securityScheme` `sessaoCabinet`
  (`apiKey`+`cookie`), exigência por herança do topo, e 401/403 declarados por `$ref` a
  `components/responses` na quase totalidade das operações (medido em 25/08/2026, `e961bad`:
  401 em 168 das 171, 403 em 164 — o número sobe a cada `sync:contract`, então vale a ordem de
  grandeza, não o dígito). **Os `securityHandlers` do glue continuam DESLIGADOS de propósito:**
  eles só sabem responder 401, e a borda daqui faz mais — `mustChangePassword` (403), empresa
  ativa e vínculo. Ligar os dois deixaria duas autoridades decidindo a mesma coisa, e a mais
  fraca ganharia por rodar primeiro.
- `src/api/contrato.ts` é GERADO. Nunca editar à mão.

## Stack (FECHADA pelo user 2026-08-17 — não trocar sem confirmação)
Node 24 LTS · pnpm · TS `strict` · **Fastify v5** · `fastify-openapi-glue` +
`openapi-typescript` · **Drizzle** + driver `pg` · **migrations SQL cruas** ·
`@fastify/cookie` + `@fastify/session` + `argon2` · **Vitest + `@testcontainers/postgresql`**
· Biome. Depois: pg-boss (filas), Playwright (PDF).

**PROIBIDO:** Prisma (RLS não-nativa) · NestJS · **JWT** (auth é cookie/session, ADR-010) ·
rota fora do contrato · float para dinheiro.

**Ainda não instalado** (entra no passo em que for usado): **Drizzle**. As consultas de hoje são
SQL parametrizado por `pg` — Drizzle entra quando houver escrita de domínio com montagem
dinâmica. Instalar dependência "só pra testar" é como o escopo vaza.

`pnpm` com `minimumReleaseAge: 10080` (7 dias) — obrigatório, pós-supply-chain. Sem exceção.

## A GARANTIA DE ISOLAMENTO — o que não pode ser afrouxado
Tudo o mais neste repo é negociável; isto não é. Vazamento entre clientes = risco terminal.

**São DOIS níveis, e eles não se protegem do mesmo jeito.** Confundi-los é o erro caro:

| | nível 1 — ORGANIZAÇÃO (o cliente) | nível 2 — EMPRESA (o CNPJ do grupo) |
|---|---|---|
| separados por | **a conexão**: um banco cada | **RLS**: política por `tenant_id` |
| quem recusa | o Postgres (`CONNECT` por papel) + o roteador | o Postgres (política) |
| errar no código | **VAZA** — não há política embaixo | não vaza: a política filtra |
| ponto único | `src/core/tenancy/roteador.ts` | `src/core/tenancy/contexto.ts` |

O nível 1 virou banco dedicado em 2026-08-26 (decisão de 17/18-08). Antes era uma linha
`organizations` num banco compartilhado, e o comentário da `0003` já registrava a dívida.

1. **Toda tabela nova com `tenant_id` nasce com o pacote completo:** PK composta
   `(tenant_id, id)` · FK **composta** para as outras tabelas por empresa · `ENABLE` +
   `FORCE ROW LEVEL SECURITY` · **4 políticas** (sel `USING` · ins `WITH CHECK` · upd
   `USING`+`WITH CHECK` · del `USING`) · `GRANT` DML ao papel `cabinet_app` · índice com
   `tenant_id` na frente · entrada em `src/core/tenancy/tabelas.ts` · caso próprio na
   bateria. Sem exceção, sem "depois eu ajusto".
   O teste `toda tabela com tenant_id tem RLS habilitado, forçado e 4 políticas` **descobre**
   a lista no catálogo do Postgres — tabela esquecida reprova ali, não em revisão.
2. **Três identidades, nunca uma.** superusuário só em `scripts/preparar-banco.sql` ·
   `cabinet_owner` (NÃO superusuário) aplica migração · `cabinet_runtime` (membro de
   `cabinet_app`, `NOBYPASSRLS`, dono de nada) serve request. **Quatro URLs** em `.env` —
   o par (migração, runtime) vezes o par (controle, produto).
   A aplicação servindo request com a URL de migração passa em todo teste de comportamento e
   não protege nada — é a armadilha nº1 documentada.
2b. **NÍVEL 1: papel de Postgres POR ORGANIZAÇÃO, e o registry não guarda senha.** O usuário
   da organização A não tem `CONNECT` no banco da B — destino trocado vira erro de conexão, e
   não leitura alheia. `org_databases` guarda host/porta/base/usuário e o **NOME** da variável
   de ambiente com a senha; um `SELECT` de rotina no registry não pode ser vazamento de
   credencial. E o roteador CONFERE, ao abrir o pool, que o banco diz ser da organização que
   ele pediu — a trava que pega o registry apontando para o lugar errado com o usuário certo.
   **Quem escreve o registry é o provisionamento**, nunca o servidor: o papel de runtime tem
   `SELECT` e mais nada sobre ele. Provado em `tests/isolamento-de-organizacao.test.ts`, com
   dois bancos de verdade, e travado em `tests/arquitetura.test.ts`.
2c. **A CREDENCIAL mora no controle, a FICHA no produto, e o `id` é o mesmo.** `credentials`
   (e-mail, hash, organização) decide quem entra e para qual banco ir — o login não escolhe
   organização, então o e-mail é único na INSTALAÇÃO inteira. `employees` perdeu
   `password_hash`, `must_change_password` e a unicidade do e-mail na `0088`. Criar pessoa
   escreve nos dois lados no mesmo pedido: ficha primeiro, credencial depois, as duas antes do
   commit — ver `src/core/auth/credencial.ts`.
3. **`set_config('app.current_tenant', $1, true)` só em `src/core/tenancy/contexto.ts`.**
   Ponto ÚNICO, dentro de transação, com **parâmetro ligado**. `SET LOCAL` não aceita bind e
   viraria interpolação de string. Emitir o GUC em qualquer outro arquivo é defeito.
4. **Declarar não é autorizar.** O RLS confia no GUC; o GUC não pode confiar no cliente. A
   borda (`src/core/http/borda.ts`) confere, nesta ordem, antes de qualquer query de negócio:
   sem sessão → **401** (no `onRequest`, antes da validação de schema) · `mustChangePassword`
   em rota de domínio → **403** · sem empresa ativa → **lista vazia** na LEITURA DE LISTA e
   **409** na escrita e no detalhe por id · empresa sem vínculo → **403** · **papel do vínculo
   que não alcança a ESCRITA → 403** (`urn:cabinet:erro:papel-insuficiente`).
   **O papel sai da MESMA consulta do vínculo** (`papelNoVinculo`, `SELECT role` no lugar do
   `SELECT 1`), dentro da transação já recortada: é o único lugar onde ele é confiável. Vindo do
   cookie ou do corpo, seria afirmação do cliente sobre o próprio poder — a sessão guarda id,
   nunca poder. **A matriz está em `src/core/http/classificacao.ts`**, por FAMÍLIA de caminho, e
   caminho de domínio sem linha cai em `owner`: fecha, não abre. Papel é POR EMPRESA — a mesma
   pessoa é `viewer` numa e `admin` em outra. **Leitura não é filtrada por papel:** quem tem
   vínculo lê tudo da empresa em que tem vínculo, e é para isso que `viewer` existe.
   **A borda NÃO é o último degrau: existem permissões por CORPO** (`PERMISSOES_FINAS`, as
   exceções que o legado guardava em `SisPermissaoEspecial`). Desconto acima do teto e valor
   diferente do de tabela são o MESMO caminho e o MESMO método — muda o corpo —, então quem as
   confere é o handler, com o `req.poder` que a borda deixou pronto, e a recusa é **403** com a
   URN que já existe (`papel-insuficiente`), nunca 400. Ordem: 400 do corpo primeiro, 403 da
   exceção depois — mandar "peça autorização" a quem digitou errado faz a pessoa pedir o que não
   resolve. Elas ficam FORA da matriz de `classificacao.ts` de propósito (linha ali fecharia a
   família inteira para quem não as tem) e, em troca, `tests/permissoes-especiais.test.ts` cobra
   cenário HTTP para CADA uma — entrada sem cenário reprova, nomeando. Exceção usada DECLARA rastro
   `override` por `auditar(req, …)`, e quem grava é o ponto único da auditoria — junto com a
   linha da própria escrita, que some se o handler declarar só as exceções.
   **Leitura de LISTA sem empresa é `{rows:[],total:0}`, não erro** — semântica do contrato, e
   a única parte desta ordem que diverge do escopo original (que previa 400 sempre). Motivo:
   aqui a empresa vem da SESSÃO, não de um cabeçalho, então "sem empresa" não é erro do
   cliente — é o operador recém-criado, ainda sem vínculo. Detalhe por id e escrita são
   **409**, o código que o contrato reserva para "este recurso exige empresa".
   **O discriminador de erro viaja em `type` (URN), nunca num campo extra.** O serializador do
   Fastify apaga **em silêncio** o que não está no `ProblemDetails` — um `code` sairia do
   handler e não chegaria ao cliente. As duas extensões que PASSAM são as declaradas no
   contrato: `fields[]` (400 de validação) e `existingPartnerId` (409 de documento repetido).
   Ver `src/core/http/problema.ts`.
5. **A bateria tem de saber ficar VERMELHA, e QUANTO vermelho.** `pnpm test:prova-negativa`
   desliga o RLS em dois modos (`rls-off`, `sem-force`) e exige reprovação nos dois. É job
   próprio no CI. Teste de isolamento que passa contra banco sabotado não mede nada — e script
   que só exige "saiu diferente de zero" também não: **uma** asserção quebrada bastava. Por isso
   o piso por modo mora em `MODOS`, em `scripts/prova-negativa.mjs`, medido e conferido por
   IGUALDADE. Cobertura caiu, reprova; cobertura subiu, reprova pedindo o número novo no MESMO
   commit. **O número não é repetido aqui de propósito:** este arquivo não roda, então uma cópia
   dele envelhece calada — a da memória (10 e 17) sobreviveu a cinco migrações valendo 22 e 31, e
   a que estava NESTA linha (22 e 31, de 40 casos) envelheceu de novo na primeira tabela por
   empresa que entrou depois. Quem quer o piso de hoje abre `MODOS`; quem o muda, muda lá.
   **O protocolo de re-medição é `docs/prova-negativa-piso.md`** — leitura obrigatória de quem
   cria tabela por empresa ou rebaseia branch que já mexeu no piso. Em uma linha: o piso é
   MEDIDO, nunca calculado, e caso que a sabotagem não derruba (FK composta, índice único,
   append-only por `GRANT`) não sobe piso nenhum.

**Migração aplicada é passado.** O migrador guarda sha256; editar arquivo já aplicado é erro
explícito. Correção se faz com arquivo NOVO.

## PROCEDÊNCIA — de onde a tabela veio (verificado no CI)

"Modelar a partir de OFBiz/Saleor/Medusa/InvenTree" é decisão gravada na memória (core
@regras/@decisoes). Aqui ela é mecânica, não intenção: **todo `CREATE TABLE` nasce com três
linhas de comentário IMEDIATAMENTE acima** (linha em branco no meio corta o bloco):

```sql
-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — Party/PartyRole (Apache-2.0)
-- tomado: um cadastro, N papéis — o mesmo CNPJ é cliente e fornecedor ao mesmo tempo
-- divergido: papel como flag em vez de linha em PartyRole — três papéis fixos do contrato
CREATE TABLE partners (
```

- Sem origem externa: `fonte: propria — <motivo>`, e os outros dois aceitam `nenhum`.
- **Fonte externa citada TEM de estar no `NOTICE`** da raiz. Apache-2.0 e BSD-3 exigem
  atribuição: procedência aqui é obrigação de licença, não capricho de documentação.
- Guarda: `pnpm check:procedencia`, no job `qualidade`. Não julga o texto — exige que exista.
  **E a guarda é guardada:** `tests/procedencia.test.ts` exercita os quatro modos de reprovar
  (sem cabeçalho · cabeçalho incompleto · fonte fora do `NOTICE` · bloco cortado por linha em
  branco) contra migrations de mentira. Guarda de PRESENÇA falha em silêncio — se a expressão
  parar de casar `CREATE TABLE`, ela não acha tabela nenhuma e sai verde para sempre.
- **Caminhos verificados em 2026-08-17** (os de toda documentação antiga mudaram de lugar):
  OFBiz → `applications/datamodel/entitydef/{party,product,order,accounting}-entitymodel.xml`
  (`applications/party/entitydef/` **dá 404**) · Saleor → `saleor/warehouse/models.py`,
  `reservations.py`, `availability.py` · Medusa → `packages/modules/pricing/src/models/` ·
  InvenTree → `src/backend/InvenTree/stock/models.py`.
- **Cada fonte deixa marca; sem a marca, ela não foi lida:** papel é linha e não coluna
  (OFBiz) · `allocation` separado de `stock` (Saleor) · preço com vigência em linha própria
  (Medusa) · localização em árvore (InvenTree).
- `divergido:` é onde a dívida fica visível — ex.: `product_tenant` declara que preço com
  vigência ainda não existe. Não apagar essas notas; elas são o inventário do que falta.

## Convenções de dado
- **Dinheiro:** centavos, `bigint`. Float é veto.
- **Quantidade:** `numeric(18,3)`. **Datas:** `timestamptz`. **CNPJ:** `varchar(14)`, sem
  máscara, alfanumérico (regra da Receita desde 31/07/2026).
- **Nome de coluna em inglês** — é o nome que a whitelist de `sortBy` do contrato aceita.
- Semânticas inegociáveis do contrato: sessão server-side por cookie · `mustChangePassword`
  bloqueia domínio com **403**, nunca 401 · empresa ativa vazia = **lista vazia**, não erro ·
  listagem `{rows,total}`, page 1-based, teto 100, `sortBy` fora da whitelist → **400** ·
  problem+json · PUT substitui o registro INTEIRO.

## Comandos
```
pnpm install
pnpm setup:dev          # db:up + provision:dev + db:runtime + seed:dev — os QUATRO, nesta ordem
pnpm provision:dev      # migra CONTROLE e produto, e registra a organização em org_databases
pnpm dev                # servidor em :3000
pnpm db:up / db:down    # postgres:17 em localhost:5433 (dev; os testes sobem o próprio)
pnpm migrate            # N+1 bancos: migrations-controle/ + migrations/ de CADA organização
pnpm db:runtime         # cria os DOIS papéis de LOGIN (produto e controle) das próprias URLs
pnpm check              # biome check --write
pnpm check:ci           # biome ci (é o que o CI roda — --write não aplica fix "unsafe")
pnpm check-types        # tsc -b --force
pnpm test               # vitest run (Testcontainers — Docker obrigatório)
pnpm test:prova-negativa
pnpm sync:contract / check:contract / codegen
```

Node 24 executa TypeScript direto, apagando os tipos. Preço: **import relativo precisa da
extensão `.ts`**, e sintaxe não-apagável (enum, namespace, parameter property) está proibida
(`erasableSyntaxOnly`).

**Armadilha medida:** `pnpm migrate` sozinho deixa o banco de dev sem papel de LOGIN (a
migração cria `cabinet_app`, que é NOLOGIN). O servidor sobe, responde `/health`, e devolve
500 na primeira consulta com `password authentication failed`. Use `pnpm setup:dev`.

**Ovo-e-galinha do primeiro dia:** `pnpm migrate` migra o controle e os bancos das
organizações REGISTRADAS — antes do primeiro registro não há nenhuma, e o banco de produto
ficaria para trás em silêncio. `pnpm provision:dev` quebra isso uma vez; do segundo dia em
diante `pnpm migrate` basta.

**Armadilha medida (2026-08-26):** a `0003` insere a organização com id FIXO em todo banco
migrado. Com um banco por organização, todos responderiam o MESMO uuid quando o roteador
perguntasse de quem são — e a conferência de destino viraria decoração. A identidade passa a
ser dada no provisionamento (`adotarOrganizacao`, em `src/core/db/provisionar.ts`), não pela
migração. O sintoma foi colisão de PK no controle ao registrar a segunda organização.

**Rota nova = handler novo no mapa de `src/core/http/servidor.ts`.** O glue registra TODA
operação do contrato; a que não tem handler responde **501**. Não existe passo de "declarar a
rota" — existe passo de implementá-la.

**Mutação NÃO escreve `audit_log` à mão.** O `INSERT` mora em
`src/core/auditoria/registro.ts` e é emitido pela borda, no `onSend`, DENTRO da transação do
request — mutação e rastro são uma escrita só. Conexão à parte deixaria rastro fantasma no
ROLLBACK; depois do COMMIT perderia o rastro na queda. **Rastro que não entra derruba o pedido
(500) e desfaz a mutação:** auditoria que pode ser pulada quando dá erro é registro de dias
bons. Toda mutação de domínio que commita grava, sem o handler pedir — o `row_id` de uma
criação sai do `id` da RESPOSTA (`preSerialization`), a tabela sai de `ENTIDADES`
(`src/core/auditoria/entidades.ts`) e o verbo, do método. O handler só chama `auditar(req, …)`
quando o padrão MENTE: `POST /quotes/{id}/cancel` derivaria `create`. **Caminho de mutação novo
tem de ter linha em `ENTIDADES`, e caminho com trecho fixo depois do parâmetro
(`/{id}/cancel`) precisa da linha PRÓPRIA** — herdar do pai em silêncio é indistinguível de
esquecer, e foi assim que a conversão passou verde gravando na tabela errada.
`tests/auditoria.test.ts` varre o contrato e reprova as duas coisas. O `payload` carrega
operação/método/caminho/status e IDENTIFICADORES, nunca conteúdo de campo: a tabela é
append-only por `GRANT`, então o que entra ali não sai — nem por pedido de exclusão.
**Handler que declara rastro EXTRA tem de declarar também o da própria escrita:** o derivado só
entra quando a lista está vazia (`req.rastros ?? [{}]`), então declarar só o extra faz a linha
`create`/`update` sumir — e a escrita excepcional fica com MENOS rastro que a comum. Medido nas
permissões especiais da venda, onde o rastro extra é o `override`.

**Listagem nova COMPÕE `src/core/listagem/`, não reimplementa.** Página, teto, `sortBy`, `q` e
`filters` são regra de FRONTEIRA, e fronteira em duas cópias vira duas fronteiras: o dia em que
`filters` recusar num recurso e for ignorado no outro, o defeito aparece como lista larga demais
numa tela só. O recurso declara a whitelist COM O TIPO de cada campo (`MapaDeCampos`) — o
contrato não carrega tipo, e sem ele `eq` num booleano viraria comparação de texto.

**Três coisas são 400 na listagem, e nenhuma pode virar silêncio:** campo fora da whitelist ·
operador fora do vocabulário · `pageSize` acima de 100. Aparar em silêncio faz quem pediu 500 e
recebeu 100 concluir que só existem 100 registros.

**`unaccent` é criada no passo de superusuário** (`scripts/preparar-banco.sql`), não em
migração: extensão é objeto do BANCO e o papel de migração é dono do SCHEMA. Função usada em
índice leva `SET search_path` e nome qualificado — índice cujo significado dependa do caminho de
busca de quem consulta responde diferente por sessão.

## FECHAMENTO — obrigatório antes de encerrar QUALQUER sessão
1. `pnpm check` → zero erros. 2. `pnpm check-types` → zero erros. 3. `pnpm test` → verde.
4. Mexeu em tabela por empresa? `pnpm test:prova-negativa` → os dois modos vermelhos.
   Mexeu na borda ou no ponto único? `tests/arquitetura.test.ts` tem de continuar verde.
   **Caminho novo no contrato? DUAS baterias cobram, e as duas varrem o `openapi-v1.json`:**
   `tests/papeis.test.ts` exige a linha na matriz de `classificacao.ts`, e
   `tests/cobertura-do-contrato.test.ts` exige handler no mapa de `servidor.ts` — sem ela, a
   operação nova responde 501 em silêncio. Reprovam ali, não em revisão.
   **Migração nova? `tests/migracoes.test.ts` reprova número REPETIDO** (buraco é reserva, e
   continua legítimo). Reservar o número no comentário da issue, junto com o ticket: zona
   disjunta protege arquivo, não protege `NNNN` — duas `0026` já viveram na mesma `main`.
   **Migração nova também move o SCHEMA GERADO: `pnpm db:pull` + `pnpm check:schema`, e
   `src/core/db/schema.gerado.ts` vai no MESMO commit da migração** — par igual ao de
   `contracts/` + `contrato.ts`. O job `schema-tipado` refaz o pull contra um Postgres limpo e
   reprova por divergência: os quatro passos acima ficam VERDES e o CI vermelho assim mesmo
   (`api#84`). Os dois comandos sobem o próprio container e ignoram `DATABASE_URL` — pull
   apontado para o banco de dev grava a ordem daquela máquina, não a das migrações.
5. Mexeu no contrato? Foi por PR no front — `pnpm sync:contract` + `pnpm codegen`, os dois
commitados juntos. 6. Commit Conventional ≤50 char, foco no "porquê", **`git add` por
CAMINHO, nunca `git add -A`**. 7. Push → CI verde (`gh run watch`). CI vermelho = sessão não
terminou. 8. **CI verde = mergear a própria PR**, não deixar na fila: `gh pr merge --squash
--delete-branch`. O merge é seu porque o CI é a guarda — PR verde parada não protege nada,
só atrasa quem vem depois (11 PRs verdes empilhadas em 18/08). **Vermelho não mergeia, e
`--admin` para forçar é proibido.** GitHub recusou por divergência (`main` andou)? Rebase na
`main`, push, esperar o CI de novo, repetir — **uma vez**. Recusou de novo, ou deu conflito
que não é seu: parar e registrar blocker. Merge é serial: se outro agente entrou na sua
frente, quem rebase é você. 9. Registrar progresso em `next-task.md` da memória (protocolo
abaixo).

## MEMÓRIA — protocolo (repo projetos-claude)

**Leitura, início de sessão:** `project-core.md`, `current-state.md`, `next-task.md` em
`projetosClaude/vertz-erp` via `gh api graphql`. Guardar o `oid` do head.

**Escrita, fim de sessão:** este trilho escreve **só `next-task.md`**. O trilho visual
escreve só `topicos/frente-visual.md`. **PROIBIDO** escrever em `project-core.md`,
`current-state.md` ou outros tópicos — achou algo que pertence a eles, anota em
`next-task.md` numa seção `## Para o hub`.

Head divergente → reler head, reaplicar, retry 1x. Empacou → registrar o erro **literal** em
`## Blockers` e parar. Nunca fingir sucesso.

## REGRA DE OURO — N agentes no mesmo repo, zonas DISJUNTAS
Worktree + branch própria por agente · zona de arquivos **disjunta**, declarada no prompt ·
dono único de `package.json`/lockfile · merge **serial** na `main`. Sair da zona ou precisar
de dependência fora do dono → **parar e registrar blocker**, não improvisar.
A árvore pode ter trabalho de outro agente: `git status` sujo não é motivo para limpar, é
motivo para não tocar no que não é seu. Daí `git add` por caminho.

## Referência
`github.com/tiagofg/vitra-backend`, branch `feat/cabinet-minimo-parceiros-estoque-orcamento`
— FastAPI, público, RLS de qualidade. **Portar SQL e conceitos; não portar o código Python.**
`notas-bakeoff.md` de lá documenta as armadilhas já pagas uma vez.
