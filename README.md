# cabinet-erp-api

Backend do **Cabinet ERP**. Fastify + TypeScript sobre Postgres.

O contrato HTTP **não nasce aqui** — nasce no [`cabinet-erp-web`](https://github.com/doutorferr0/cabinet-erp-web),
e este repositório é quem tem de implementar o que está escrito lá.
`contracts/openapi-v1.json` é cópia conferida no CI; mudança de contrato entra por PR **no front**.

## Estado

| Passo | O que é | Situação |
|---|---|---|
| 0 | Repo, scaffold, CI | feito |
| 1 | Contrato copiado do front + `sync`/`check` + tipos | feito |
| 2 | Migração de RLS: chave composta, `FORCE`, papel de runtime, 4 políticas | feito |
| 3 | Bateria de isolamento — verde **e provada vermelha** | feito |
| 4 | Contexto de empresa em ponto único + borda 401/400/403 + teste de arquitetura | feito |
| 5 | `/auth/*` (cookie + argon2) e `GET /api/products` servindo o contrato | feito |

O servidor é montado **a partir do contrato** (`fastify-openapi-glue`): toda operação de
`contracts/openapi-v1.json` vira rota, e as que ainda não têm handler respondem **501** — não
404. O front distingue "não existe" de "ainda não chegamos nela".

Implementado: `/health`, `/health/db`, `/auth/login`, `/auth/logout`, `/auth/me`,
`/auth/tenants`, `PUT /auth/active-tenant`, `/auth/change-password`, `GET /api/products`.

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
| sem empresa ativa, GRAVANDO | **400** | não há onde gravar |
| empresa ativa sem vínculo | **403** | conferido DENTRO da transação já recortada pela política |

O discriminador de máquina viaja em **`type`** (URN), nunca num campo extra: `ProblemDetails`
do contrato tem shape fechado e o serializador do Fastify apaga o resto em silêncio.

## Layout

```
migrations/           SQL cru, aplicado em ordem, com sha256 registrado
src/core/db/          ambiente (as duas URLs), migrador, papel de runtime
src/core/tenancy/     contexto.ts = o ponto único; tabelas.ts = a lista por empresa
src/core/auth/        senha (argon2id), sessão em Postgres, rotas de /auth/*
src/core/http/        borda (a ordem 401/400/403), problem+json, montagem via glue
src/modules/          um diretório por módulo de negócio (saude/, catalogo/)
src/api/contrato.ts   gerado do contrato — NÃO editar à mão
contracts/            cópia do contrato do front, conferida no CI
tests/                bateria de isolamento + apoio (Testcontainers)
scripts/              bootstrap SQL, sync do contrato, prova negativa
```

Referência de implementação do RLS: `tiagofg/vitra-backend` (FastAPI, público) — o SQL e
os conceitos foram portados, o código Python não.
