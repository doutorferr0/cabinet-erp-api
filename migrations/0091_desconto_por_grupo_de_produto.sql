-- ============================================================================
-- O TERCEIRO MODO DE DESCONTO — por GRUPO DE PRODUTO
--
-- `Ven_TipoDesc` do legado tem três valores. A `0007` implementou dois (`P` e
-- `G`, aqui `product` e `general`) e o terceiro ficou de fora porque grupo de
-- produto não tinha id no documento. O contrato o publicou (web#306, web#329) e
-- desde então os dois módulos de venda recusam com 501.
--
-- **Ele é o mais usado da operação real, e não por pouco:** `VendaDesconto` tem
-- 300.337 linhas para 37.707 vendas — ~8 grupos por documento. Quem descontava
-- por grupo no Softlux e viesse para cá tinha de escolher entre espalhar o
-- percentual linha a linha (perdendo de qual grupo veio) ou achatar tudo num
-- desconto geral (mudando o valor).
--
-- ## Por que a coluna `product_group_id`, se já existe `product_group`
--
-- `quote_items.product_group varchar(60)` é NOME, congelado na emissão como toda
-- a linha. Nome nunca foi chave: dois grupos homônimos, ou um renomeado depois
-- da emissão, mandariam o desconto para o grupo errado sem nada acusar. O
-- contrato diz isso por escrito em `QuoteItemDto.productGroupId`, e a coluna é o
-- que torna a frase verificável.
--
-- As duas convivem, e a divisão de trabalho é a mesma de `customer_id` +
-- `customer_name`: o id LIGA (é por ele que a linha entra num grupo de desconto),
-- o nome MOSTRA (é o que sai no PDF do orçamento do ano passado).
--
-- ## Por que FK SIMPLES para `catalog_lookups`
--
-- Não é exceção à regra da FK composta — a regra vale entre tabelas POR EMPRESA,
-- e `catalog_lookups` não é uma: é da ORGANIZAÇÃO, sem `tenant_id` e sem RLS. A
-- `0022` diz isso por escrito, a `0037` repete em `partner_group_minimum` e a
-- `0080` de novo em `payment_term_group_adjustments`. Não há tenant para levar
-- junto.
--
-- ## O que a tabela nova NÃO guarda, e a omissão é do contrato
--
-- `VenDesc_DescontoValor` (desconto digitado em dinheiro) seria uma segunda
-- forma de dizer o que `discount_percent` já diz, e conviver com as duas exige
-- uma regra de desempate que a extração não fixou. `VenDesc_DescPorcUsuario` (o
-- percentual PEDIDO, ao lado do que valeu) só faz sentido junto da regra que os
-- separa — o teto —, e essa regra é do servidor, não do dado. Entram quando
-- houver decisão escrita.
--
-- ## Os três valores calculados ficam GRAVADOS, e não derivados na leitura
--
-- `subtotal_cents`, `discount_cents` e `total_cents` são conta do servidor sobre
-- as linhas do documento. Guardá-los é a mesma decisão de `quotes.total_cents`:
-- a leitura do documento não pode depender de re-somar itens, e — mais forte
-- aqui — o percentual de 4 casas sobre centavos ARREDONDA. Recalcular na leitura
-- (ou na tela) erraria o último centavo em parte dos casos, e o total do
-- documento deixaria de fechar com a soma dos grupos.
-- ============================================================================

-- ------------------------------------- o grupo NA LINHA do documento --------

-- `catalog_lookups` é da organização: FK simples, e `ON DELETE SET NULL` pelo
-- mesmo motivo de `quote_items.variant_id` — apagar o cadastro não pode apagar a
-- linha de um documento emitido. O nome congelado em `product_group` sobrevive à
-- perda do id, que é exatamente para o que ele serve.
ALTER TABLE quote_items
  ADD COLUMN product_group_id uuid REFERENCES catalog_lookups (id) ON DELETE SET NULL;
ALTER TABLE order_items
  ADD COLUMN product_group_id uuid REFERENCES catalog_lookups (id) ON DELETE SET NULL;

-- "Quais linhas deste documento caem neste grupo" é a pergunta que o cálculo do
-- desconto faz, uma vez por grupo. Tenant na frente, como todo índice daqui.
CREATE INDEX ix_quote_items_product_group ON quote_items (tenant_id, product_group_id);
CREATE INDEX ix_order_items_product_group ON order_items (tenant_id, product_group_id);

-- ------------------------------------------ o terceiro modo no CHECK --------

-- `DROP` + `ADD` e não `ALTER`: `CHECK` não se altera no Postgres. O nome é o
-- mesmo de propósito — a `0007` e a `0016` o batizaram, e trocar o nome faria a
-- próxima leitura do schema procurar um constraint que não existe mais.
ALTER TABLE quotes DROP CONSTRAINT ck_quotes_discount_mode;
ALTER TABLE quotes ADD CONSTRAINT ck_quotes_discount_mode
  CHECK (discount_mode IN ('product', 'general', 'group'));
ALTER TABLE orders DROP CONSTRAINT ck_orders_discount_mode;
ALTER TABLE orders ADD CONSTRAINT ck_orders_discount_mode
  CHECK (discount_mode IN ('product', 'general', 'group'));

-- ---------------------------------- o carimbo do desconto no ORÇAMENTO ------

-- fonte: propria — legado Softlux: `VendaDesconto`, PK `(Ven_CodigoPre, GrupoProduto_Codigo)`, colunas `VenDesc_DescontoPorc`, `VenDesc_ValorGrupo`, `VenDesc_ValorGrupoDesc` e `VenDesc_Quantidade` (300.337 linhas para 37.707 vendas)
-- tomado: a identidade é o PAR (documento, grupo) — um grupo aparece uma vez só no documento, e o desconto do grupo é CARIMBO da emissão, não leitura do cadastro
-- divergido: `VenDesc_DescontoValor` e `VenDesc_DescPorcUsuario` não entram (o primeiro é segunda forma de dizer o percentual, sem regra de desempate extraída; o segundo depende do teto, que é regra do servidor); e o percentual é inteiro com 4 casas implícitas em vez de float, porque float em conta de dinheiro é veto do projeto
CREATE TABLE quote_group_discounts (
  tenant_id          uuid           NOT NULL REFERENCES tenants (id),
  quote_id           uuid           NOT NULL,
  -- O grupo é a CHAVE da linha, como no legado. Repetido não é conflito de
  -- índice a ser explicado ao operador: o handler recusa antes, com 400 apontando
  -- `groupDiscounts.<n>.productGroupId` — duas linhas do mesmo grupo não dizem
  -- qual desconto vale.
  product_group_id   uuid           NOT NULL REFERENCES catalog_lookups (id),
  -- CONGELADO, como `customer_name` no cabeçalho: renomear o grupo no catálogo
  -- não pode reescrever orçamento fechado.
  product_group_name varchar(160)   NOT NULL,
  -- `VenDesc_DescontoPorc` — 4 casas implícitas, `1000000` = 100%. MESMA escala
  -- de `quotes.discount_percent`: duas escalas de desconto no mesmo rodapé seria
  -- o mesmo número somado de dois jeitos.
  discount_percent   integer        NOT NULL DEFAULT 0,
  -- `VenDesc_ValorGrupo` — soma das linhas do grupo ANTES do desconto.
  subtotal_cents     bigint         NOT NULL DEFAULT 0,
  -- Quanto o desconto tirou. Guardado, e não derivado de `subtotal - total`: é o
  -- valor que sai impresso, e derivar na leitura devolveria a diferença de
  -- arredondamento como se fosse desconto.
  discount_cents     bigint         NOT NULL DEFAULT 0,
  -- `VenDesc_ValorGrupoDesc` — total do grupo depois do desconto.
  total_cents        bigint         NOT NULL DEFAULT 0,
  -- `VenDesc_Quantidade` — soma das quantidades das linhas do grupo. Mesma
  -- escala de `quote_items.quantity`.
  quantity           numeric(18, 3) NOT NULL DEFAULT 0,
  created_at         timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_quote_group_discounts PRIMARY KEY (tenant_id, quote_id, product_group_id),
  -- COMPOSTA: sem `tenant_id` nas duas pontas, o desconto da empresa A penderia
  -- do orçamento da empresa B. O RLS filtra LINHA e não valida REFERÊNCIA —
  -- integridade referencial ignora política SEMPRE.
  CONSTRAINT fk_quote_group_discounts_quote
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_quote_group_discounts_desconto CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_quote_group_discounts_subtotal_nao_negativo CHECK (subtotal_cents >= 0),
  CONSTRAINT ck_quote_group_discounts_desconto_nao_negativo CHECK (discount_cents >= 0),
  CONSTRAINT ck_quote_group_discounts_total_nao_negativo CHECK (total_cents >= 0),
  -- O desconto não pode tirar mais do que o grupo vale, e as três colunas têm de
  -- FECHAR entre si. Invariante do DADO, não parâmetro de negócio: o teto de 10%
  -- mora no servidor; este `CHECK` recusa o absurdo aritmético.
  CONSTRAINT ck_quote_group_discounts_fecha
    CHECK (subtotal_cents = total_cents + discount_cents),
  CONSTRAINT ck_quote_group_discounts_quantidade_nao_negativa CHECK (quantity >= 0)
);

-- "Em que documentos este grupo levou desconto" — a pergunta do cadastro antes
-- de desativar um grupo, e a do relatório de margem depois.
CREATE INDEX ix_quote_group_discounts_grupo
  ON quote_group_discounts (tenant_id, product_group_id);

-- `DELETE` entra porque **PUT substitui o registro INTEIRO**: a escrita do
-- documento apaga as linhas e reinsere. Mesmo GRANT de `quote_items`.
GRANT SELECT, INSERT, UPDATE, DELETE ON quote_group_discounts TO cabinet_app;

ALTER TABLE quote_group_discounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE quote_group_discounts FORCE ROW LEVEL SECURITY;

CREATE POLICY quote_group_discounts_sel ON quote_group_discounts FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_group_discounts_ins ON quote_group_discounts FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_group_discounts_upd ON quote_group_discounts FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_group_discounts_del ON quote_group_discounts FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------ o mesmo carimbo no PEDIDO -------------

-- fonte: propria — legado Softlux: `VendaDesconto` serve os dois tipos de `Venda` (`Ven_Tipo` orçamento e pedido) na MESMA tabela, por ser o mesmo registro
-- tomado: as mesmas seis colunas de valor, com a mesma chave (documento, grupo)
-- divergido: DUAS tabelas e não uma, porque aqui orçamento e pedido são AGREGADOS DISTINTOS (decisão do user, 2026-08-10) — a conversão é cópia, e uma tabela só exigiria uma coluna dizendo de qual documento a linha é, que é a modelagem pela qual o legado perdia o orçamento ao virar pedido
CREATE TABLE order_group_discounts (
  tenant_id          uuid           NOT NULL REFERENCES tenants (id),
  order_id           uuid           NOT NULL,
  product_group_id   uuid           NOT NULL REFERENCES catalog_lookups (id),
  product_group_name varchar(160)   NOT NULL,
  discount_percent   integer        NOT NULL DEFAULT 0,
  subtotal_cents     bigint         NOT NULL DEFAULT 0,
  discount_cents     bigint         NOT NULL DEFAULT 0,
  total_cents        bigint         NOT NULL DEFAULT 0,
  quantity           numeric(18, 3) NOT NULL DEFAULT 0,
  created_at         timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_order_group_discounts PRIMARY KEY (tenant_id, order_id, product_group_id),
  CONSTRAINT fk_order_group_discounts_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_order_group_discounts_desconto CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_order_group_discounts_subtotal_nao_negativo CHECK (subtotal_cents >= 0),
  CONSTRAINT ck_order_group_discounts_desconto_nao_negativo CHECK (discount_cents >= 0),
  CONSTRAINT ck_order_group_discounts_total_nao_negativo CHECK (total_cents >= 0),
  CONSTRAINT ck_order_group_discounts_fecha
    CHECK (subtotal_cents = total_cents + discount_cents),
  CONSTRAINT ck_order_group_discounts_quantidade_nao_negativa CHECK (quantity >= 0)
);

CREATE INDEX ix_order_group_discounts_grupo
  ON order_group_discounts (tenant_id, product_group_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON order_group_discounts TO cabinet_app;

ALTER TABLE order_group_discounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_group_discounts FORCE ROW LEVEL SECURITY;

CREATE POLICY order_group_discounts_sel ON order_group_discounts FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_group_discounts_ins ON order_group_discounts FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_group_discounts_upd ON order_group_discounts FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_group_discounts_del ON order_group_discounts FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
