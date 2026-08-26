# cabinet-erp-api

Backend do **Cabinet ERP**. Fastify + TypeScript sobre Postgres.

O contrato HTTP **não nasce aqui** — nasce no [`cabinet-erp-web`](https://github.com/doutorferr0/cabinet-erp-web),
e este repositório é quem tem de implementar o que está escrito lá.
`contracts/openapi-v1.json` é cópia conferida no CI; mudança de contrato entra por PR **no front**.

## Estado

**A fundação.** Os passos abaixo continuam valendo, e é sobre eles que todo módulo novo entra:

| Passo | O que é | Situação |
|---|---|---|
| 0 | Repo, scaffold, CI | feito |
| 1 | Contrato copiado do front + `sync`/`check` + tipos | feito |
| 2 | Migração de RLS: chave composta, `FORCE`, papel de runtime, 4 políticas | feito |
| 3 | Bateria de isolamento — verde **e provada vermelha** | feito |
| 4 | Contexto de empresa em ponto único + borda 401/400/403 + teste de arquitetura | feito |
| 5 | `/auth/*` (cookie + argon2) e `GET /api/products` servindo o contrato | feito |
| B | `/api/partners` inteiro — dois níveis, três papéis, hierarquia, filtro estruturado | feito |
| C | `security` declarado no contrato (PR #206 do front) | feito |
| D | Produto vira **mestre da organização** — resolve a divergência com `@arquitetura` | feito |

O servidor é montado **a partir do contrato** (`fastify-openapi-glue`): toda operação de
`contracts/openapi-v1.json` vira rota, e as que ainda não têm handler respondem **501** — não
404. O front distingue "não existe" de "ainda não chegamos nela".

**O que o backend serve hoje** — medido em 2026-08-25, com o contrato em `8f679d52186a`:

| | |
|---|---|
| Operações declaradas no contrato | **205**, em 149 caminhos |
| Com handler no mapa de `servidor.ts` | **164** |
| Respondendo **501** | **41** |

| Área | serve | 501 |
|---|---|---|
| Sessão e saúde — `/auth`, `/health` | 8 | 3 |
| Cadastro da organização — produto, variante, lookup, parceiro, pessoa, serviço, papel, permissão | 39 | 2 |
| Preço — perfil de custo, tabela, índice, prazo e política de parcelamento | 15 | — |
| Venda — CRM, orçamento, pedido, comissão | 44 | — |
| Compras — requisição, ordem, compra, **recebimento** | 14 | 6 |
| Estoque e logística — depósito, reserva técnica, fila de separação, entrega | 13 | — |
| Obra e produção — obra, projeto, atividade, tarefa, pendência | 15 | 1 |
| Impressão — ajuste de impresso, timbre, **layout e impressão de etiqueta** | 5 | 5 |
| Relatório e painel | 12 | — |
| **Financeiro e tesouraria** — título, parcela, baixa, caixa, banco, modo de pagamento | — | 14 |
| **Suporte de plataforma** — concessão de acesso e sua auditoria | — | 5 |
| **Multiempresa** — CRUD da empresa | — | 4 |

As 41 em 501 são dívida **nomeada**, não esquecimento: a lista mora em `AINDA_SEM_HANDLER`,
dentro de `tests/cobertura-do-contrato.test.ts` — 6 de recebimento de mercadoria
(`/api/goods-receipts`), 5 de etiqueta (`/api/label-layouts`, `/api/labels`), 14 de financeiro e
tesouraria, 5 de concessão de suporte, 4 de multiempresa (`/api/tenants`), 3 portas de credencial
em `/auth` (convite, esqueci-a-senha, definir senha), os vínculos do colaborador e o reagendar do
gantt — todas herdadas pelo `sync:contract` de trilhos que o front publicou antes de o api chegar
neles. O contrato é cópia
e não se escolhe aos pedaços: sincronizá-lo traz a família inteira. A lista encolhe e nunca
cresce em silêncio — nome que não existe no contrato reprova (lixo de renomeação), e nome já
implementado reprova pedindo que saia dali.

**Este quadro envelhece; a guarda, não.** Ele é foto de um dia, e o contrato vem de fora. Quem
mantém o número honesto é `tests/cobertura-do-contrato.test.ts`, que **descobre** a lista no
`contracts/openapi-v1.json` e faz duas medições — o mapa de handlers contra os `operationId`, e
uma sonda que bate cada operação de verdade. Refazer a medição é rodar ela:

```bash
pnpm test tests/cobertura-do-contrato.test.ts
```

### DOIS níveis: cadastro no grupo, vínculo na empresa

**Produto e parceiro têm a MESMA forma**, e o contrato é quem manda: nem
`ProductWriteRequest` nem os campos de cadastro de `PartnerWriteRequest` têm campo de empresa,
enquanto `VariantWriteRequest` leva `priceCents`/`minStock` e `PartnerWriteRequest` leva
`code`/`paymentTerms`/`active` — os dois níveis no mesmo corpo.

| nível | tabelas | o que guarda |
|---|---|---|
| ORGANIZAÇÃO (sem RLS) | `products` · `product_variants` · `partners` · `employees` · `catalog_lookups` | o cadastro: código, descrição, acabamento × tamanho, razão social, papéis |
| EMPRESA (com RLS) | `product_tenant` · `partner_tenant` · `employee_company` · `audit_log` | o que varia entre empresas: preço, estoque, mínimo, código do fornecedor, prazo, `Ativo`, papel |

Duas empresas do mesmo grupo vendem o mesmo pendente por preços diferentes sem digitar o
catálogo duas vezes. **`GET /api/products` não é recortado por empresa** — o recorte aparece em
`ProductVariantDto`, que sai de `product_tenant`.

**O custo disso, dito em voz alta:** o schema não tem mais nenhuma chave estrangeira composta.
As quatro tabelas por empresa apontam só para cadastro global, então não há cruzamento a
proibir, e a garantia que resta é o RLS. Tabela nova por empresa que referencie OUTRA tabela por
empresa traz a chave composta de volta — há teste cobrando isso.

### Parceiro: o que o segundo nível dele tem a mais

`partners` é cadastro da **organização** (razão social, documento, papéis, registro
profissional, conta de comissão, hierarquia). `partner_tenant` é o **vínculo com a empresa**
(código, prazo, o `Ativo` que o operador enxerga). Por isso o DTO tem dois booleanos —
`active` é do vínculo, `registrationActive` é do cadastro — e por isso existe
`POST /api/partners/{id}/link`: a segunda empresa ganha o vínculo em vez de um segundo
cadastro com o mesmo CNPJ. Documento repetido é **409 com `existingPartnerId`**, que é o que
habilita a tela a oferecer o vínculo em vez de deixar o operador no beco.

Cliente, Fornecedor e Profissional Externo são **papéis do mesmo registro**, recortados por
`?role=customer|supplier|professional`. Papel desconhecido é 400 — filtro ignorado faria a
tela de Fornecedores mostrar clientes sem ninguém desconfiar.

## Rodando

```bash
pnpm install
cp .env.example .env
pnpm setup:dev        # db:up + migrate + db:runtime, nesta ordem
pnpm dev              # servidor em :3000
pnpm test             # sobe o próprio Postgres (Testcontainers) — Docker obrigatório
pnpm test:prova-negativa   # desliga o RLS e exige que a bateria fique VERMELHA
```

**`pnpm migrate` sozinho não basta**, e o erro é silencioso: a migração cria `cabinet_app`, que
é NOLOGIN. Sem `pnpm db:runtime` o servidor sobe, responde `/health`, e devolve 500 na primeira
consulta com `password authentication failed`. Daí o `setup:dev` fazer os três passos juntos.

Outros: `pnpm check` (Biome) · `pnpm check-types` · `pnpm sync:contract` · `pnpm codegen`.

## A garantia de isolamento, em uma tela

A separação entre empresas não é um `WHERE tenant_id` que alguém pode esquecer.
São quatro coisas, e falta de qualquer uma torna o resto decorativo:

1. **Chave primária composta `(tenant_id, id)`** e **FK composta** entre as tabelas por
   empresa. O banco recusa *fisicamente* ligar dado de uma empresa a dado de outra —
   garantia estrutural, que vale mesmo com o RLS desligado.
2. **`ENABLE` + `FORCE ROW LEVEL SECURITY`**, com política negando por omissão. `ENABLE`
   sozinho não basta: o dono da tabela ignora a política por padrão.
3. **Três identidades separadas** — superusuário só no bootstrap; `cabinet_owner` (não
   superusuário) aplica migração; `cabinet_runtime` (membro de `cabinet_app`, sem
   `BYPASSRLS`, não dono de nada) serve request. Ver `.env.example`: são duas URLs.
4. **`set_config('app.current_tenant', $1, true)` num PONTO ÚNICO**, dentro de transação
   (`src/core/tenancy/contexto.ts`). `SET LOCAL` não aceita parâmetro ligado; a versão em
   função aceita, e é o que impede um id vindo do cliente de virar interpolação de string.

**Modo de falhar:** esquecer a empresa produz **tela vazia**, nunca dado do vizinho.
Erro visível e inofensivo em vez de invisível e grave.

**O que o RLS NÃO entrega:** imunidade a chamador malicioso. Ele confia no GUC, e o GUC não
pode confiar no cliente. Quem fecha isso é a borda (`src/core/http/borda.ts`), nesta ordem:

| situação | resposta | por quê |
|---|---|---|
| sem sessão | **401** | conferido no `onRequest`, antes até da validação de schema — um 400 primeiro contaria ao anônimo qual é o formato aceito |
| `mustChangePassword` em rota de domínio | **403** | 401 diria "sua credencial não vale" e o cliente entraria em laço de login. A credencial vale; falta um passo |
| sem empresa ativa, LENDO | **200 `{rows:[],total:0}`** | operador recém-criado, sem vínculo, vê tela vazia — não erro |
| sem empresa ativa, GRAVANDO ou lendo por id | **409** | o pedido está bem formado; falta uma escolha, e o front trata como pendência de ação |
| empresa ativa sem vínculo | **403** | conferido DENTRO da transação já recortada pela política |

O discriminador de máquina viaja em **`type`** (URN). O serializador do Fastify apaga em
silêncio qualquer propriedade fora do `ProblemDetails`, então campo inventado não chega ao
cliente — as duas extensões que passam são as DECLARADAS no contrato: `fields[]` (validação por
campo, no 400) e `existingPartnerId` (no 409 de documento repetido).

## Layout

```
migrations/           SQL cru, aplicado em ordem, com sha256 registrado
src/core/db/          ambiente (as duas URLs), migrador, papel de runtime
src/core/tenancy/     contexto.ts = o ponto único; tabelas.ts = a lista por empresa
src/core/auth/        senha (argon2id), sessão em Postgres, rotas de /auth/*
src/core/http/        borda (a ordem 401/400/403), problem+json, montagem via glue
src/core/listagem/    paginação, ordenação e `filters` — a MESMA peça nos dois recursos
src/modules/          um diretório por módulo de negócio (saude/, catalogo/, parceiros/)
src/api/contrato.ts   gerado do contrato — NÃO editar à mão
contracts/            cópia do contrato do front, conferida no CI
tests/                bateria de isolamento + apoio (Testcontainers)
scripts/              bootstrap SQL, sync do contrato, prova negativa
```

Referência de implementação do RLS: `tiagofg/vitra-backend` (FastAPI, público) — o SQL e
os conceitos foram portados, o código Python não.
