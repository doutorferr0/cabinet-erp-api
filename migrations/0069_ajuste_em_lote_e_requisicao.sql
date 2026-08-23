-- Duas saídas de estoque que o vocabulário não sabia nomear.
--
-- Itens 5 e 7 da G12, e os dois estavam presos na MESMA parede: o CHECK
-- `ck_stock_movements_origem_completa` (`0035`) diz que `manual` é a origem SEM
-- documento, e toda origem com documento tem de dizer QUAL. Ajuste em lote e
-- requisição de consumo interno são, por definição, N movimentos que vieram de
-- UMA decisão — e não havia palavra para essa decisão nem tabela para apontar.
--
-- Sem elas, o que existe é lançar N movimentos `manual` soltos e escrever o
-- motivo por extenso em cada `reason`. Isso não é uma limitação de tela: é o
-- defeito que a `0035` foi criada para acabar. Desfazer um lote passa a ser
-- casar texto livre digitado por gente, e casar texto livre para desfazer efeito
-- físico é como o estorno erra a linha.
--
-- **O número não é o `0043` que a issue #115 reservou, e a troca é deliberada.**
-- Quando aquele número foi reservado a `main` ia até a `0035`; hoje vai até a
-- `0067`. Preencher o buraco faria esta migração rodar ANTES das outras num
-- banco limpo e DEPOIS de todas num banco já migrado — duas ordens diferentes
-- para o mesmo schema. A `0042` pagou esse preço e o registrou no cabeçalho
-- dela, onde foi possível provar que era inofensivo. Aqui não há por que pagar
-- de novo: `0069` está livre e fica acima do topo. Buraco continua reserva
-- legítima; ocupá-lo é que deixou de ser barato.
--
-- **O que NÃO entra, e continua na #115:** transferência entre EMPRESAS (item 4)
-- e o recálculo de mínimo por giro (item 8). O primeiro não cabe no ponto único
-- e espera decisão do user; o segundo precisa de tabela de configuração POR
-- EMPRESA, que não existe em lugar nenhum do schema, e de um runner de job, que
-- não está instalado.
--
-- **Nada sai pela API.** O contrato não publica operação nenhuma casando
-- `adjust|requisition`, e o serializador do Fastify apaga em silêncio o que não
-- está no schema da resposta. Mesmo precedente da `0030`, `0035` e `0042`.

-- ------------------------------------------- o vocabulário ganha duas letras ---

-- `DROP` + `ADD`, como a `0060` fez com `demo`: sem o `DROP` os dois CHECKs
-- valeriam juntos e o mais velho recusaria as palavras novas.
--
--   adjustment   o lançamento em LOTE. Um documento, um motivo, N itens, cada
--                um com o seu delta — que é o que o distingue do balanço: aqui
--                o operador declara QUANTO mexer, e não quanto CONTOU.
--   requisition  o consumo INTERNO. Peça que a empresa gasta em vez de vender —
--                amostra, uso em obra própria, material de instalação. É saída
--                que não é venda, e chamá-la de `sale` faria todo relatório de
--                faturamento contar consumo como receita.
--
-- **Por que duas palavras e não uma "outros":** o vocabulário fechado só vale
-- alguma coisa enquanto cada termo responde a uma pergunta de tela. Um `other`
-- genérico devolveria o texto livre pela porta dos fundos — a origem passaria a
-- existir sem dizer nada, que é o estado anterior à `0035` com um rótulo por
-- cima.
ALTER TABLE stock_movements DROP CONSTRAINT ck_stock_movements_source_type;
ALTER TABLE stock_movements ADD  CONSTRAINT ck_stock_movements_source_type
  CHECK (source_type IN ('manual', 'sale', 'purchase', 'transfer', 'return',
                         'inventory', 'demo', 'adjustment', 'requisition'));

-- --------------------------------------------------- o ajuste em lote --------

CREATE SEQUENCE stock_adjustment_number_seq AS bigint START 1;

-- fonte: propria — o ajuste em lote é UMA decisão com N efeitos, e a `0035`
--   exige que efeito com origem declarada aponte o documento que o causou
-- tomado: nenhum
-- divergido: o OFBiz não tem esta tabela — lá o ajuste avulso é modelado com as
--   MESMAS entidades do balanço (`PhysicalInventory` + `InventoryItemVariance`,
--   já citadas na `0042`), com um `varianceReasonId` explicando cada linha.
--   Aqui são tabelas separadas, e a razão é que os dois documentos respondem
--   perguntas diferentes: o balanço guarda o ESPERADO congelado e o CONTADO, e
--   a diferença é derivada; o ajuste guarda o DELTA que alguém decidiu aplicar,
--   sem contagem atrás. Unir os dois obrigaria `expected_qty` a ser nulável e
--   faria o `NULL` significar "não houve contagem" numa coluna cujo nulo já
--   significa outra coisa
CREATE TABLE stock_adjustments (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  number      bigint       NOT NULL DEFAULT nextval('stock_adjustment_number_seq'),
  location_id uuid         NOT NULL,
  -- NOT NULL, e é o campo que justifica o documento existir: um lote sem motivo
  -- é indistinguível de N lançamentos avulsos. O texto é livre porque a lista de
  -- motivos é da instalação, não do schema — quando ela virar catálogo, entra
  -- como `kind` de `catalog_lookups` (ADR-011), sem PR de contrato.
  reason      varchar(160) NOT NULL,
  employee_id uuid         REFERENCES employees (id),
  occurred_at timestamptz  NOT NULL DEFAULT now(),
  created_at  timestamptz  NOT NULL DEFAULT now(),
  -- Sem `updated_at`: lote lançado é passado, como o kardex que ele gera.
  CONSTRAINT pk_stock_adjustments PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_stock_adjustments_number UNIQUE (number),
  CONSTRAINT fk_stock_adjustments_location
    FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id)
);

-- fonte: propria — cabeçalho + linhas, o mesmo formato de `stock_transfer_items`
--   (0042) e `order_items` (0016)
-- tomado: nenhum
-- divergido: nenhum
CREATE TABLE stock_adjustment_items (
  tenant_id     uuid          NOT NULL REFERENCES tenants (id),
  adjustment_id uuid          NOT NULL,
  line_number   integer       NOT NULL,
  variant_id    uuid          NOT NULL REFERENCES product_variants (id),
  -- **Com sinal, e SEM CHECK de sinal.** Ajuste para baixo é o caso comum (perda,
  -- quebra, sobra devolvida ao fornecedor) e para cima é legítimo (peça achada).
  -- E `delta = 0` continua aceito, porque o ADR-009 já decidiu isso para o
  -- kardex e inventar aqui a regra que o repo recusou lá faria a mesma operação
  -- ser aceita por uma porta e recusada por outra. Ver o cabeçalho da `0030`,
  -- decisão 5.
  delta         numeric(18,3) NOT NULL,
  CONSTRAINT pk_stock_adjustment_items PRIMARY KEY (tenant_id, adjustment_id, line_number),
  CONSTRAINT fk_stock_adjustment_items_adjustment
    FOREIGN KEY (tenant_id, adjustment_id) REFERENCES stock_adjustments (tenant_id, id)
);

-- ------------------------------------------ a requisição de consumo interno ---

CREATE SEQUENCE stock_requisition_number_seq AS bigint START 1;

-- fonte: propria — consumo interno é saída que NÃO é venda, e precisa de
--   documento próprio para não ser contado como faturamento
-- tomado: nenhum
-- divergido: o `Requirement` do OFBiz tem nome parecido e NÃO é isto — lá ele é
--   sinal de DEMANDA ("precisamos comprar/produzir"), que antecede a compra e
--   nunca move saldo. O que move saldo por consumo lá é `InventoryItemDetail`
--   amarrado a um `workEffortId`. Aqui não há `WorkEffort` para amarrar
--   (`projects` existe, mas consumo interno também acontece fora de projeto),
--   então o vínculo com o motivo fica em `purpose`, texto, e a peça que o
--   consumiu fica no kardex por `source_id`
CREATE TABLE stock_requisitions (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  number      bigint       NOT NULL DEFAULT nextval('stock_requisition_number_seq'),
  location_id uuid         NOT NULL,
  -- PARA QUE a peça saiu. NOT NULL pela mesma razão do `reason` do ajuste: a
  -- requisição sem finalidade é uma baixa sem explicação, e o documento existe
  -- justamente para dá-la.
  purpose     varchar(160) NOT NULL,
  employee_id uuid         REFERENCES employees (id),
  occurred_at timestamptz  NOT NULL DEFAULT now(),
  created_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_stock_requisitions PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_stock_requisitions_number UNIQUE (number),
  CONSTRAINT fk_stock_requisitions_location
    FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id)
);

-- fonte: propria — cabeçalho + linhas, o mesmo formato das outras três
-- tomado: nenhum
-- divergido: nenhum
CREATE TABLE stock_requisition_items (
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  requisition_id uuid          NOT NULL,
  line_number    integer       NOT NULL,
  variant_id     uuid          NOT NULL REFERENCES product_variants (id),
  -- **POSITIVA, ao contrário do delta do ajuste, e a diferença é o SENTIDO.**
  -- Requisição só consome: o sinal não é escolha do operador, é propriedade da
  -- operação, e o kardex recebe `-quantity`. Guardar o negativo aqui deixaria a
  -- tela somar "quanto foi requisitado" com um sinal que ela teria de inverter
  -- para exibir — e a primeira que esquecesse mostraria consumo negativo.
  -- Mesma decisão de `stock_transfer_items` (0042).
  quantity       numeric(18,3) NOT NULL,
  CONSTRAINT pk_stock_requisition_items PRIMARY KEY (tenant_id, requisition_id, line_number),
  CONSTRAINT fk_stock_requisition_items_requisition
    FOREIGN KEY (tenant_id, requisition_id) REFERENCES stock_requisitions (tenant_id, id),
  CONSTRAINT ck_stock_requisition_items_quantidade_positiva CHECK (quantity > 0)
);

-- ------------------------------------------------------------ índices --------

-- `tenant_id` na frente, como manda o pacote. Cada um serve a uma pergunta que
-- a tela do galpão já faz hoje para os documentos da `0042`.
CREATE INDEX ix_stock_adjustments_local
  ON stock_adjustments (tenant_id, location_id, occurred_at DESC);
CREATE INDEX ix_stock_adjustment_items_variante
  ON stock_adjustment_items (tenant_id, variant_id);
CREATE INDEX ix_stock_requisitions_local
  ON stock_requisitions (tenant_id, location_id, occurred_at DESC);
CREATE INDEX ix_stock_requisition_items_variante
  ON stock_requisition_items (tenant_id, variant_id);

-- ------------------------------------------------------------- GRANTs --------

-- **Os quatro são APPEND-ONLY por GRANT**, como `stock_transfers` da `0042`, o
-- kardex e o `audit_log`. Os dois documentos nascem completos — o efeito físico
-- vai para o kardex na mesma transação —, então não há segundo momento legítimo
-- em que mudariam. Corrigir se faz com documento NOVO em sentido contrário, que
-- é o que deixa rastro dos dois lados.
--
-- Repare na diferença para `inventory_counts`, que RECEBE `UPDATE`: aquele tem
-- máquina de estados e é preenchido ao longo da contagem. Estes não têm etapa
-- nenhuma entre nascer e produzir efeito. Privilégio segue o desenho.
GRANT SELECT, INSERT ON stock_adjustments        TO cabinet_app;
GRANT SELECT, INSERT ON stock_adjustment_items   TO cabinet_app;
GRANT SELECT, INSERT ON stock_requisitions       TO cabinet_app;
GRANT SELECT, INSERT ON stock_requisition_items  TO cabinet_app;
GRANT USAGE ON SEQUENCE stock_adjustment_number_seq  TO cabinet_app;
GRANT USAGE ON SEQUENCE stock_requisition_number_seq TO cabinet_app;

-- ---------------------------------------------------------------- RLS --------

-- As quatro políticas sobre o mesmo predicado da `0002`, repetidas e não
-- fatoradas: migração é foto do schema num instante do tempo. E as quatro entram
-- mesmo onde o GRANT não dá o comando — política ausente no dia em que o
-- privilégio for concedido é um buraco que ninguém revisa, e o teste de catálogo
-- cobra as quatro.

ALTER TABLE stock_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_adjustments FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_adjustments_sel ON stock_adjustments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_adjustments_ins ON stock_adjustments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_adjustments_upd ON stock_adjustments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_adjustments_del ON stock_adjustments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_adjustment_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_adjustment_items FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_adjustment_items_sel ON stock_adjustment_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_adjustment_items_ins ON stock_adjustment_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_adjustment_items_upd ON stock_adjustment_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_adjustment_items_del ON stock_adjustment_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_requisitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_requisitions FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_requisitions_sel ON stock_requisitions FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_requisitions_ins ON stock_requisitions FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_requisitions_upd ON stock_requisitions FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_requisitions_del ON stock_requisitions FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_requisition_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_requisition_items FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_requisition_items_sel ON stock_requisition_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_requisition_items_ins ON stock_requisition_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_requisition_items_upd ON stock_requisition_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_requisition_items_del ON stock_requisition_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
