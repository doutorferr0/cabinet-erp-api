-- O pedido de venda — a metade que faltava da cadeia do legado.
--
-- `OrderDto` diz por que ele existe: Pedido de Venda → Pedido de Compra → Ordem
-- de Compra. Sem pedido, Compras não tem de onde puxar.
--
-- **Três tabelas espelhando as do orçamento, e não uma coluna a mais em `quotes`.**
-- No Softlux orçamento e pedido são a MESMA tabela `Venda`, discriminados por
-- `Ven_Tipo`, e converter era trocar essa letra no registro. Aqui são dois
-- agregados, e a diferença não é gosto:
--
--   1. Trocar a letra APAGA o orçamento. O contrato exige o contrário — o
--      orçamento fica intacto e rastreável por `OrderDto.quoteId`, e a tela
--      mostra "veio do orçamento 1234".
--   2. As duas numerações são independentes. Com uma tabela só, orçamento e
--      pedido dividiriam a sequência e o número do pedido teria buracos do
--      tamanho dos orçamentos que ninguém converteu.
--   3. `expires_at` é do orçamento e de mais ninguém. Pedido não vence — e uma
--      coluna que só metade das linhas usa é onde o `NULL` passa a significar
--      duas coisas.
--
-- O preço do espelho é a duplicação de estrutura, e ela é assumida: as duas
-- famílias vão divergir (pedido ganha entrega e faturamento; orçamento, não).
-- O que NÃO se duplica é a aritmética — `src/modules/vendas/rotas.ts` compõe o
-- `calculo.ts` do orçamento, porque a regra de desconto é a mesma do legado e
-- fronteira em duas cópias vira duas fronteiras.

-- ------------------------------------------------------------- numeração ----

-- Sequência PRÓPRIA, e global ao grupo como a do orçamento: `Ven_CodigoPre` já
-- é única entre as empresas no legado, e cliente que escolhe número colide entre
-- elas. Sendo objeto do banco, ela numera sem que uma empresa leia a tabela da
-- outra — o que o RLS, corretamente, proíbe.
--
-- `nextval` não volta atrás em ROLLBACK, e isso é de propósito: buraco na
-- numeração é barato, número repetido não é.
CREATE SEQUENCE order_number_seq AS bigint START 1;

-- ---------------------------------------------------------- o documento -----

-- fonte: propria — contrato (`OrderDetailDto`/`OrderWriteRequest`) + a cadeia Pedido de Venda → Compra do legado
-- tomado: nenhum
-- divergido: do Softlux `Venda`, que é orçamento E pedido na mesma tabela discriminados por `Ven_Tipo` — converter lá APAGA o orçamento, e o contrato exige que ele fique rastreável
CREATE TABLE orders (
  tenant_id          uuid         NOT NULL REFERENCES tenants (id),
  id                 uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- `bigint` porque é contagem; o DTO o publica como STRING, porque número de
  -- documento se lê e se digita, não se soma.
  number             bigint       NOT NULL DEFAULT nextval('order_number_seq'),
  series             varchar(10),
  issued_at          date,
  closed_at          date,
  -- O orçamento de origem. `NULL` é caso REAL e não ausência de dado: o contrato
  -- diz que o legado permite lançar pedido direto, sem orçamento.
  --
  -- FK COMPOSTA, ao contrário da de `customer_id`: `quotes` é tabela POR EMPRESA,
  -- e sem `tenant_id` na chave o pedido da empresa A poderia nascer do orçamento
  -- da B. O RLS não pega isso — ele filtra linha, não valida referência.
  --
  -- `ON DELETE RESTRICT` (o padrão) e não CASCADE: orçamento não se apaga, se
  -- cancela; e se um dia for apagado, levar o pedido junto seria perder a venda
  -- por causa da origem dela.
  quote_id           uuid,
  customer_id        uuid         NOT NULL REFERENCES partners (id),
  -- CONGELADO, como no orçamento: renomear a razão social não pode reescrever o
  -- documento que já foi para o cliente.
  customer_name      varchar(160) NOT NULL,
  project_name       varchar(200),
  folder_number      varchar(30),
  -- Referência VIVA, não congelada — o contrato pede `salespersonName` sem dizer
  -- "na emissão", como diz para o cliente. Resolvida por junção na leitura.
  salesperson_id     uuid         REFERENCES employees (id),
  professional_id    uuid         REFERENCES partners (id),
  -- Documento CANCELA, não desativa. Espelha `Ven_Situacao` (A/C).
  status             varchar(10)  NOT NULL DEFAULT 'active',
  discount_mode      varchar(10)  NOT NULL DEFAULT 'product',
  -- Quatro casas implícitas: 10000 = 1%, 1000000 = 100%.
  discount_percent   integer      NOT NULL DEFAULT 0,
  total_cents        bigint       NOT NULL DEFAULT 0,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  updated_at         timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_orders PRIMARY KEY (tenant_id, id),
  -- Único no GRUPO, como o do orçamento e pelo mesmo motivo: recortado por
  -- empresa, duas empresas teriam o pedido número 1.
  CONSTRAINT uq_orders_number UNIQUE (number),
  CONSTRAINT fk_orders_quote
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id),
  CONSTRAINT ck_orders_status CHECK (status IN ('active', 'cancelled')),
  CONSTRAINT ck_orders_discount_mode CHECK (discount_mode IN ('product', 'general')),
  CONSTRAINT ck_orders_discount_percent CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_orders_total_nao_negativo CHECK (total_cents >= 0)
);

-- **Converter duas vezes vira erro do BANCO, não só do handler.**
--
-- O contrato é explícito sobre a razão: "pedido em duplicata é o erro que o
-- operador não vê até a compra sair dobrada". O handler confere antes e responde
-- 409 com frase — mas dois cliques simultâneos passam pelos dois `SELECT` antes
-- de qualquer um gravar, e aí só o índice segura. Conferência sem unicidade é
-- corrida de dois passos.
--
-- PARCIAL, e é o que o faz funcionar: `UNIQUE (tenant_id, quote_id)` cru trataria
-- os pedidos lançados direto (todos com `quote_id` nulo) como... bem, o Postgres
-- não compara NULLs, então nem falharia — mas o índice carregaria toda linha sem
-- origem à toa. `WHERE quote_id IS NOT NULL` guarda só o que a regra alcança.
CREATE UNIQUE INDEX uq_orders_quote ON orders (tenant_id, quote_id)
  WHERE quote_id IS NOT NULL;

-- Tenant-first, servindo a ordenação padrão da listagem — documento novo em cima.
CREATE INDEX ix_orders_tenant_number ON orders (tenant_id, number DESC);
CREATE INDEX ix_orders_tenant_customer ON orders (tenant_id, customer_id);
CREATE INDEX ix_orders_customer_name ON orders (tenant_id, sem_acento(customer_name));

-- ------------------------------------------------------------- ambientes ----

-- fonte: propria — contrato (`OrderEnvironmentDto`), a tela `Ambiente F5` do legado
-- tomado: nenhum
-- divergido: de `VendaAmbiente`, que não tem coluna de ordem — o PDF agrupa por ambiente e vai para o cliente, então a ordem é dado, não apresentação
CREATE TABLE order_environments (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  order_id    uuid         NOT NULL,
  -- A INSTÂNCIA do ambiente do catálogo (`catalog_lookups`, kind `AMBIENTE`)
  -- neste documento — três camadas: catálogo, instância, item.
  code        uuid         NOT NULL,
  -- CONGELADO: renomear "Sala" no catálogo não pode reescrever pedido fechado.
  name        varchar(80)  NOT NULL,
  sort_order  integer      NOT NULL DEFAULT 0,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_order_environments PRIMARY KEY (tenant_id, order_id, code),
  CONSTRAINT fk_order_environments_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE
);

-- ------------------------------------------------------------------ itens ---

-- fonte: propria — contrato (`OrderItemDto`/`OrderItemWriteRequest`), a grade da tela de pedido
-- tomado: nenhum
-- divergido: de `VendaProduto`, que lê preço e descrição do cadastro na impressão — aqui a linha é SNAPSHOT, e no pedido convertido ela é o preço CONGELADO no momento da conversão
CREATE TABLE order_items (
  tenant_id             uuid           NOT NULL REFERENCES tenants (id),
  order_id              uuid           NOT NULL,
  -- A coluna `Item` da grade, e ela faz parte da chave: numeração é DO
  -- documento, e duas linhas 3 no mesmo pedido é a grade mentindo sobre si.
  line_number           integer        NOT NULL,
  environment_code      uuid,
  -- `ON DELETE SET NULL` e não CASCADE: apagar a variante do catálogo não pode
  -- apagar a linha de um documento emitido. FK simples porque `product_variants`
  -- é da ORGANIZAÇÃO desde a `0005` — não há empresa a cruzar.
  variant_id            uuid           REFERENCES product_variants (id) ON DELETE SET NULL,
  -- Daqui para baixo é SNAPSHOT do que valia quando o documento saiu.
  description           varchar(200)   NOT NULL,
  finish                varchar(60),
  size                  varchar(60),
  quantity              numeric(18, 3) NOT NULL,
  unit                  varchar(20),
  unit_price_cents      bigint         NOT NULL,
  discount_percent      integer        NOT NULL DEFAULT 0,
  supplier_id           uuid           REFERENCES partners (id),
  supplier_name         varchar(160),
  supplier_code         varchar(60),
  supplier_description  varchar(200),
  product_group         varchar(60),
  piece_type            varchar(60),
  total_cents           bigint         NOT NULL DEFAULT 0,
  created_at            timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_order_items PRIMARY KEY (tenant_id, order_id, line_number),
  CONSTRAINT fk_order_items_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  -- O ambiente do item é ambiente DESTE documento, não do catálogo solto. Com
  -- `environment_code` nulo a constraint não é cobrada (MATCH SIMPLE), que é
  -- exatamente o "item fora de ambiente" que o contrato permite.
  CONSTRAINT fk_order_items_environment
    FOREIGN KEY (tenant_id, order_id, environment_code)
    REFERENCES order_environments (tenant_id, order_id, code) ON DELETE SET NULL,
  CONSTRAINT ck_order_items_quantidade_positiva CHECK (quantity > 0),
  CONSTRAINT ck_order_items_preco_nao_negativo CHECK (unit_price_cents >= 0),
  CONSTRAINT ck_order_items_desconto CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_order_items_total_nao_negativo CHECK (total_cents >= 0)
);

CREATE INDEX ix_order_items_tenant_variant ON order_items (tenant_id, variant_id)
  WHERE variant_id IS NOT NULL;

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON orders TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON order_environments TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON order_items TO cabinet_app;

-- Sem isto o `nextval` do DEFAULT falha para o papel de runtime e a criação de
-- pedido morre com "permission denied for sequence": a sequência é objeto
-- próprio, e o GRANT da tabela não a alcança. Foi a armadilha da `0007`.
GRANT USAGE ON SEQUENCE order_number_seq TO cabinet_app;

ALTER TABLE orders             ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders             FORCE  ROW LEVEL SECURITY;
ALTER TABLE order_environments ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_environments FORCE  ROW LEVEL SECURITY;
ALTER TABLE order_items        ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items        FORCE  ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002, 0004,
-- 0007, 0009, 0010 e 0015, repetidas e não fatoradas: migração é foto do schema
-- num instante do tempo, e uma função compartilhada faria as anteriores mudarem
-- de significado quando esta mudasse. Quem garante que nenhuma tabela por
-- empresa escapa é o teste que pergunta ao catálogo do Postgres quem tem
-- `tenant_id`.
--
-- `NULLIF` é o que faz negar por OMISSÃO: sem `app.current_tenant` declarado o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast vem depois porque GUC vazio não é uuid.
CREATE POLICY orders_sel ON orders FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY orders_ins ON orders FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY orders_upd ON orders FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY orders_del ON orders FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY order_environments_sel ON order_environments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_environments_ins ON order_environments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_environments_upd ON order_environments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_environments_del ON order_environments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY order_items_sel ON order_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_items_ins ON order_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_items_upd ON order_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_items_del ON order_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
