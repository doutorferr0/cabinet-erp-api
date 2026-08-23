-- A ORDEM DE COMPRA — o compromisso com UM fornecedor.
--
-- Segunda das duas migrações do módulo Compras. A `0037` trouxe o cadastro do
-- fornecedor (prazo, mínimo geral e por grupo, empresa compradora) e o PEDIDO;
-- esta depende das duas coisas e por isso vem separada.
--
-- **Um fornecedor, N pedidos** — é a inversão de cardinalidade que justifica o
-- segundo agregado. Só com um fornecedor fazem sentido o faturamento mínimo, a
-- transportadora, a condição de pagamento e a data prometida. E é agrupando
-- pedidos de dias diferentes que o comprador chega ao mínimo, que é o que o
-- legado apoia com os botões "Produtos Estoque" e "Produtos Pedidos".

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — OrderHeader (PURCHASE_ORDER) (Apache-2.0)
-- tomado: a ordem de compra é OrderHeader com o papel invertido — a mesma forma
--   de cabeçalho + itens do pedido de venda, com a contraparte do outro lado
-- divergido: as QUATRO datas em colunas próprias, no lugar do `OrderStatus` em
--   linha por transição do OFBiz. Ver o bloco abaixo — a promessa original é
--   dado, não histórico de estado
CREATE TABLE purchase_orders (
  tenant_id             uuid           NOT NULL REFERENCES tenants (id),
  id                    uuid           NOT NULL DEFAULT gen_random_uuid(),
  number                varchar(30)    NOT NULL,
  -- `draft` | `sent` | `cancelled`. Vocabulário FECHADO, em inglês.
  --
  -- **Reagendar NÃO é status, e é decisão.** A ordem reagendada continua `sent`:
  -- uma ordem reagendada é uma ordem enviada cuja data mudou, e um estado
  -- próprio faria a listagem de "enviadas" perder exatamente as que mais
  -- interessam ao comprador.
  status                varchar(20)    NOT NULL DEFAULT 'draft',
  -- O ÚNICO fornecedor. `partners` é da ORGANIZAÇÃO — FK simples.
  supplier_id           uuid           NOT NULL REFERENCES partners (id),
  -- **A EMPRESA COMPRADORA, e ela NÃO é `tenant_id`.** `tenant_id` é a empresa
  -- DONA da linha, que o RLS recorta; `buying_tenant_id` é qual empresa do grupo
  -- aparece como compradora no documento. Coincidem no caso normal e podem
  -- divergir por decisão comercial — que é precisamente a multi-empresa que o
  -- legado de fato opera (99,91% do volume dele está na empresa 1; a
  -- multi-empresa viva é a de COMPRA).
  --
  -- COPIADA na emissão da vigência em `partner_buying_company`, e congelada
  -- aqui: trocar a empresa compradora do cadastro amanhã não pode reescrever
  -- quem comprou ontem. Por isso é coluna e não junção.
  buying_tenant_id      uuid           NOT NULL REFERENCES tenants (id),
  -- **As quatro datas são quatro fatos e nenhuma deriva da outra.**
  --   `ordered_at`     quando a ordem foi montada
  --   `sent_at`        quando ela foi mandada ao fornecedor (a transição `send`)
  --   `expected_at`    a data PROMETIDA
  --   `rescheduled_at` a data REPROMETIDA depois de o fornecedor furar a primeira
  --
  -- Guardar só a última destruiria a medição que o negócio mais quer — de quanto
  -- o fornecedor atrasa —, porque a promessa original teria sido sobrescrita
  -- pela desculpa. É por isso que `rescheduled_at` é coluna nova e não um UPDATE
  -- em `expected_at`.
  ordered_at            date           NOT NULL,
  sent_at               date,
  expected_at           date,
  rescheduled_at        date,
  reschedule_reason     text,
  -- O faturamento mínimo do fornecedor ECOADO na emissão — cópia de
  -- `partners.minimum_billing_cents` no instante em que a ordem foi criada.
  --
  -- Ecoado e não lido por junção porque a validação de ontem tem de continuar
  -- explicável: o fornecedor sobe o mínimo, e a ordem antiga passaria a parecer
  -- irregular sem que nada nela tivesse mudado.
  minimum_billing_cents bigint,
  -- A transportadora é PARCEIRO como qualquer outro (item próprio do menu
  -- Cadastros do legado), e não ganha entidade nova.
  carrier_id            uuid           REFERENCES partners (id),
  -- A condição de pagamento REUSA o cadastro que a venda usa. Parcelamento é
  -- parcelamento, e duplicá-lo faria a mesma condição existir com dois ids.
  --
  -- **SEM FK, e isto é DÍVIDA DECLARADA, não descuido.** `payment_terms` ainda
  -- não existe neste banco: o contrato publica `/api/payment-terms` desde a
  -- web#307, e o trilho que traz a tabela (api#103) não mergeou. A coluna nasce
  -- agora porque a aba Pagamento da ordem faz parte deste contrato e o campo
  -- viaja no `PurchaseOrderDto`; criar a tabela aqui seria este trilho decidindo
  -- o schema de outro.
  --
  -- **O que a ausência custa, escrito:** o banco não garante que a condição
  -- existe nem que ela é da mesma empresa. Até a FK entrar, quem confere é a
  -- borda — e conferência de aplicação é a que se esquece no caminho novo.
  -- **A conta é do trilho de pagamento:** a migração que criar `payment_terms`
  -- acrescenta aqui a FK COMPOSTA `(tenant_id, payment_term_id)`, e é composta
  -- pelo motivo de sempre — o RLS filtra linha, não valida referência.
  payment_term_id       uuid,
  -- Pontos percentuais INTEIROS. É assim que se negocia com fornecedor ("cinco
  -- por cento"), e percentual fracionário empilharia dois arredondamentos no
  -- total.
  discount_percent      int            NOT NULL DEFAULT 0,
  -- ACRÉSCIMO em centavos — frete à parte, embalagem, taxa. Valor e não
  -- percentual: o que o fornecedor acrescenta chega em reais.
  surcharge_cents       bigint         NOT NULL DEFAULT 0,
  -- Soma das linhas, antes de desconto e acréscimo. Materializado porque a
  -- listagem ordena por total, e somar itens por linha da página é o que
  -- transforma listagem em varredura.
  subtotal_cents        bigint         NOT NULL DEFAULT 0,
  -- `subtotal − desconto + acréscimo`. É contra ELE que o mínimo é conferido.
  total_cents           bigint         NOT NULL DEFAULT 0,
  notes                 text,
  created_at            timestamptz    NOT NULL DEFAULT now(),
  updated_at            timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_purchase_orders PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_purchase_orders_status
    CHECK (status IN ('draft', 'sent', 'cancelled')),
  CONSTRAINT ck_purchase_orders_desconto
    CHECK (discount_percent BETWEEN 0 AND 100),
  CONSTRAINT ck_purchase_orders_acrescimo_nao_negativo
    CHECK (surcharge_cents >= 0),
  -- **`sent_at` e o estado andam JUNTOS, e o CHECK do par é o que garante.**
  -- Ordem `sent` sem data de envio é ordem que saiu e não se sabe quando — e a
  -- data de envio é contra a qual todo atraso é medido. Ordem `draft` COM data
  -- de envio é a mesma incoerência ao contrário. `cancelled` fica de fora do
  -- par: cancela-se ordem enviada, e ela guarda a data em que saiu.
  CONSTRAINT ck_purchase_orders_envio_e_estado
    CHECK (status <> 'draft' OR sent_at IS NULL),
  CONSTRAINT ck_purchase_orders_enviada_tem_data
    CHECK (status <> 'sent' OR sent_at IS NOT NULL),
  -- Reagendamento é a data NOVA mais o motivo, e os dois andam juntos. Motivo
  -- sem data não é reagendamento; data sem motivo transforma a medição de atraso
  -- numa lista de datas que mudaram sozinhas.
  CONSTRAINT ck_purchase_orders_reagendamento
    CHECK ((rescheduled_at IS NULL) = (reschedule_reason IS NULL)),
  -- Só se reagenda o que foi prometido: reagendar sem promessa original é
  -- prometer pela primeira vez, e isso é `expected_at`.
  CONSTRAINT ck_purchase_orders_reagenda_o_prometido
    CHECK (rescheduled_at IS NULL OR expected_at IS NOT NULL)
);

CREATE UNIQUE INDEX uq_purchase_orders_numero
  ON purchase_orders (tenant_id, number);

CREATE INDEX ix_purchase_orders_fornecedor
  ON purchase_orders (tenant_id, supplier_id, status);
-- A previsão de chegada varre ordem ENVIADA por data. Índice PARCIAL: `draft` e
-- `cancelled` nunca aparecem nessa consulta, e incluí-las engordaria o índice
-- com as linhas que ele existe para não ler.
CREATE INDEX ix_purchase_orders_previsao
  ON purchase_orders (tenant_id, expected_at) WHERE status = 'sent';

GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_orders TO cabinet_app;

ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;

CREATE POLICY purchase_orders_sel ON purchase_orders FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_orders_ins ON purchase_orders FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_orders_upd ON purchase_orders FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_orders_del ON purchase_orders FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------ a LINHA, com a ORIGEM -----------

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — OrderItemAssoc (Apache-2.0)
-- tomado: o elo entre a linha de um pedido e a linha de OUTRO documento mora
--   numa referência à LINHA (documento + sequência), não ao documento — é o que
--   permite atendimento parcial e agrupamento
-- divergido: sem tabela de associação separada. O par de origem é COLUNA da
--   linha da ordem porque a relação é 1→1 deste lado (uma linha de ordem vem de
--   uma linha de pedido); uma tabela à parte permitiria N, que aqui não é estado
--   nenhum
--
-- **`source_request_id` + `source_line_number` são o que faz o agrupamento
-- reversível.** A ordem agrupa itens de N pedidos; sem o par, "de qual pedido
-- veio esta peça" só se responderia casando descrição e quantidade — que é
-- adivinhação assim que dois pedidos pedem a mesma peça do mesmo fornecedor, e
-- esse é o caso NORMAL num negócio de reposição.
CREATE TABLE purchase_order_items (
  tenant_id           uuid           NOT NULL REFERENCES tenants (id),
  purchase_order_id   uuid           NOT NULL,
  line_number         int            NOT NULL,
  -- O PAR DE ORIGEM. FK COMPOSTA para a LINHA do pedido, levando `tenant_id`:
  -- sem ela, a linha da ordem da empresa A poderia apontar para o pedido da
  -- empresa B, e o RLS não pega — ele filtra linha, não valida referência.
  --
  -- Sem `ON DELETE CASCADE`, e de propósito: a linha do pedido NÃO se apaga
  -- enquanto uma ordem a referencia. É a integridade que sustenta a regra
  -- `item-ja-em-ordem` — e é o banco recusando, não a aplicação lembrando.
  source_request_id   uuid           NOT NULL,
  source_line_number  int            NOT NULL,
  variant_id          uuid           REFERENCES product_variants (id),
  description         varchar(200)   NOT NULL,
  finish              varchar(60),
  size                varchar(60),
  unit                varchar(10),
  -- **Pode ser MENOR que a da linha do pedido**: o fornecedor atende
  -- parcialmente, e o resto continua aberto no pedido para entrar noutra ordem.
  -- Por isso não há CHECK cruzado com a quantidade do pedido — quem confere o
  -- resto é a aplicação, e o banco não tem como somar as ordens futuras.
  quantity            numeric(18, 3) NOT NULL,
  -- Custo unitário NEGOCIADO, em centavos. É preço de COMPRA — não tem relação
  -- com o de venda, que sai do índice por fornecedor (decisão D1, ainda aberta).
  unit_cost_cents     bigint         NOT NULL,
  -- `quantity × unit_cost_cents`, arredondado UMA vez pelo servidor. Materializado
  -- porque o total da ordem soma esta coluna, e arredondar na soma daria um
  -- resultado diferente de somar arredondados.
  total_cents         bigint         NOT NULL,
  destination         varchar(10)    NOT NULL,
  -- O grupo é por onde a linha entra na conta do faturamento mínimo POR GRUPO.
  -- `catalog_lookups` é GLOBAL — FK simples.
  product_group_id    uuid           REFERENCES catalog_lookups (id),
  CONSTRAINT pk_purchase_order_items PRIMARY KEY (tenant_id, purchase_order_id, line_number),
  CONSTRAINT fk_purchase_order_items_ordem
    FOREIGN KEY (tenant_id, purchase_order_id)
      REFERENCES purchase_orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_purchase_order_items_origem
    FOREIGN KEY (tenant_id, source_request_id, source_line_number)
      REFERENCES purchase_request_items (tenant_id, purchase_request_id, line_number),
  CONSTRAINT ck_purchase_order_items_destino
    CHECK (destination IN ('stock', 'sale')),
  CONSTRAINT ck_purchase_order_items_qtd_positiva
    CHECK (quantity > 0),
  CONSTRAINT ck_purchase_order_items_custo_nao_negativo
    CHECK (unit_cost_cents >= 0),
  CONSTRAINT ck_purchase_order_items_total_nao_negativo
    CHECK (total_cents >= 0)
);

-- **UMA ordem por linha de pedido — e é o banco que garante.** É esta restrição
-- que torna `urn:cabinet:erro:item-ja-em-ordem` uma recusa e não uma corrida:
-- dois compradores montando ordem ao mesmo tempo com a mesma linha de pedido,
-- um dos dois perde no COMMIT, não numa leitura que ficou velha entre o SELECT
-- e o INSERT. Único global (dentro da empresa) e não por ordem: o ponto é que a
-- linha não entre em DUAS ordens.
CREATE UNIQUE INDEX uq_purchase_order_items_origem
  ON purchase_order_items (tenant_id, source_request_id, source_line_number);

CREATE INDEX ix_purchase_order_items_variante
  ON purchase_order_items (tenant_id, variant_id, destination);

GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_order_items TO cabinet_app;

ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_items FORCE ROW LEVEL SECURITY;

CREATE POLICY purchase_order_items_sel ON purchase_order_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_order_items_ins ON purchase_order_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_order_items_upd ON purchase_order_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_order_items_del ON purchase_order_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
