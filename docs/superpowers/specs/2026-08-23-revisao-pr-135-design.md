# Correções da revisão do PR #135

**Objetivo:** corrigir os sete problemas registrados em `docs/revisao-pr-135.md`, preservando as regras do contrato, do isolamento multiempresa e do histórico de compras.

**Arquitetura:** o backend receberá uma migração corretiva posterior à `0056`, sem editar migrações já publicadas. As rotas manterão 501 somente quando o servidor não puder representar o dado sem perda; campos neutros de parceiro comum não serão tratados como configuração de compra. O contrato será corrigido no repositório web antes de sincronizar `contracts/openapi-v1.json` e regenerar `src/api/contrato.ts`.

**Stack:** Node 24, TypeScript strict, Fastify v5, PostgreSQL 17, SQL cru, Testcontainers, Vitest e Biome.

**Fontes:** `docs/revisao-pr-135.md`, `CLAUDE.md`, `contracts/openapi-v1.json` e o schema aplicado na `main` `63c5289`.

## Decisões

1. **Escala de desconto:** `purchase_orders.discount_percent` adota a escala do restante do sistema: `10000 = 1%` e `1000000 = 100%`. Uma nova migração substitui o `CHECK`; `comDesconto` calcula com `BigInt` na escala `1_000_000n`. O contrato documenta a escala em `PurchaseOrderWriteRequest.discountPercent`.

2. **Papel inicial de colaborador:** templates de fábrica continuam editáveis e desativáveis, porque o contrato define `template` como origem, não proteção. Se `viewer` estiver inativo, `POST /api/employees` devolve 409 `about:blank` e a transação não deixa o colaborador criado sem vínculo.

3. **Configuração de compras do parceiro:** `deliveryDays`, `minimumBillingCents`, `buyingCompanies` e `groupMinimums` continuam 501 quando carregam valor que o backend não grava. `null`, `[]` ou ausência passam para parceiro sem configuração persistida, permitindo editar um parceiro comum. Se o parceiro já tiver configuração persistida, a operação que poderia preservar ou apagar essa configuração continua 501 até haver implementação de substituição completa; nenhum dado é descartado em silêncio.

4. **Cancelamento de ordem:** itens de ordem cancelada permanecem para histórico, mas deixam de reservar a linha de requisição. A migração adiciona `released_at` aos itens, troca o índice único por índice parcial sobre `released_at IS NULL`, marca itens existentes de ordens canceladas e cria gatilho que libera os itens quando a ordem muda para `cancelled`.

5. **501 no contrato:** as seis operações de parceiro, orçamento e pedido que ainda podem responder 501 passam a declarar a resposta `501` no contrato web, usando `ProblemDetails`. A API sincroniza o contrato após o PR do front.

6. **Filtros enum:** a whitelist valida apenas valores não vazios. `null`, `undefined` e `''` seguem sendo descartados por `inArray`/`notInArray` e representam extremos abertos em `isBetween`.

7. **Origem de compra:** `purchase_request_items` ganha `source_order_id`. A migração preenche a coluna a partir de `purchase_requests.order_id`, exige o par para destino `sale`, e adiciona FKs compostas para o pedido de venda e para sua linha. Destino `stock` mantém ambos nulos.

## Fluxo de dados e limites

- A criação de funcionário insere o cadastro e o vínculo na transação da rota; a ausência de `viewer` ativo lança erro HTTP declarado antes do commit.
- A escrita de parceiro consulta a configuração persistida antes de aceitar campos neutros. A rota não afirma ter apagado ou preservado linhas de compras que não sabe substituir.
- A mudança de status para `cancelled` é a única transição que libera itens; o índice parcial continua impedindo duas ordens ativas para a mesma linha.
- As FKs de origem levam `tenant_id` em todas as referências entre tabelas por empresa.
- O front continua dono do contrato. Nenhum arquivo gerado ou cópia local do contrato será editado manualmente.

## Verificação obrigatória

- Cada achado terá teste RED que falha contra a implementação atual e GREEN após a correção.
- `pnpm test` deve passar integralmente.
- `pnpm test:prova-negativa` deve atingir os pisos recalculados nos modos `rls-off` e `sem-force`.
- `pnpm check`, `pnpm check-types`, `pnpm check:ci`, `pnpm check:contract`, `pnpm check:schema`, `pnpm check:procedencia` e `pnpm codegen` devem passar sem deriva.
- A revisão final deve confirmar as sete correções no range da branch antes de qualquer PR ou merge.
