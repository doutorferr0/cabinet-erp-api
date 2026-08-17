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
| 4 | Contexto de empresa em ponto único no hook do Fastify | pendente |
| 5 | `POST /auth/login` + uma listagem servindo o front | pendente |

Nenhuma rota HTTP existe ainda. Fastify e argon2 entram no passo 4.

## Rodando

```bash
pnpm install
pnpm db:up            # postgres:17 em localhost:5433
cp .env.example .env
pnpm migrate          # aplica migrations/ com a URL do DONO
pnpm test             # sobe o próprio Postgres (Testcontainers) — Docker obrigatório
pnpm test:prova-negativa   # desliga o RLS e exige que a bateria fique VERMELHA
```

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

**O que o RLS NÃO entrega:** imunidade a chamador malicioso. Ele confia no GUC. Quem
confere sessão (401), empresa declarada (400) e vínculo em `employee_company` (403) é a
borda HTTP, nessa ordem, antes de qualquer query de negócio — passo 4.

## Layout

```
migrations/           SQL cru, aplicado em ordem, com sha256 registrado
src/core/db/          ambiente (as duas URLs), migrador, papel de runtime
src/core/tenancy/     contexto.ts = o ponto único; tabelas.ts = a lista por empresa
src/core/auth/        (passo 4)
src/modules/          um diretório por módulo de negócio (passo 5)
src/api/contrato.ts   gerado do contrato — NÃO editar à mão
contracts/            cópia do contrato do front, conferida no CI
tests/                bateria de isolamento + apoio (Testcontainers)
scripts/              bootstrap SQL, sync do contrato, prova negativa
```

Referência de implementação do RLS: `tiagofg/vitra-backend` (FastAPI, público) — o SQL e
os conceitos foram portados, o código Python não.
