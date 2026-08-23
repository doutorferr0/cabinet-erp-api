-- COMPRAR ganha documento, e o FORNECEDOR ganha o que a compra precisa dele.
--
-- Primeira das duas migrações do módulo Compras (comparativo Softlux vol. 03).
-- Esta traz a fase A0 — o cadastro do fornecedor — e o PEDIDO DE COMPRA. A
-- `0038` traz a ORDEM. Estão separadas porque a ordem depende das duas coisas
-- daqui, e uma migração que criasse tudo junto não teria como declarar essa
-- dependência a não ser pela ordem das linhas dentro do arquivo.
--
-- A cadeia real, levantada do banco de produção do legado:
--
--   Pedido de Venda → Pedido de Compra → Ordem de Compra por fornecedor
--                   → envio → recebimento
--
-- **Por que PEDIDO e ORDEM são dois agregados e não um com coluna de estado.**
-- A cardinalidade em relação ao fornecedor é diferente: o pedido tem N (a
-- necessidade chega misturada — o pedido de venda fechado pede peça de quatro
-- fornecedores), a ordem tem 1 (o compromisso é com um só, e é o que faz
-- sentido ter faturamento mínimo, transportadora, condição de pagamento e data
-- prometida). Um agregado só obrigaria a escolher entre quebrar a necessidade
-- por fornecedor cedo demais — antes de saber se dá para agrupar com a de outro
-- pedido e atingir o mínimo — ou deixar a ordem com N fornecedores.
--
-- Isto **diverge** do que a `0016` fez com orçamento e pedido de venda, e a
-- divergência é medida, não estética: lá o legado guarda o MESMO registro
-- físico discriminado por `Ven_Tipo`, e a conversão é troca de tipo. Aqui o
-- legado guarda dois (`Pedido_compra_det`, com 34.863 linhas VIVAS, e a ordem),
-- e a relação entre eles é N↔N.

-- ============================================================================
-- FASE A0 — o cadastro do fornecedor
-- ============================================================================
--
-- Três coisas que o comparativo (vol. 01 §2) marcava como ❌ e a ordem de
-- compra exige para existir: prazo de entrega, faturamento mínimo (geral e por
-- grupo) e a EMPRESA COMPRADORA com vigência.
--
-- **As três moram no cadastro da ORGANIZAÇÃO, não por empresa.** `partners` não
-- tem `tenant_id` desde a `0001` — o cadastro é um só para o grupo, e o que
-- varia por empresa mora em `partner_tenant`. Prazo de entrega e mínimo são do
-- FORNECEDOR, não da relação com uma empresa: quem os pusesse em
-- `partner_tenant` faria a mesma negociação ser digitada duas vezes e divergir
-- na terceira.

-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — PartyRole/Agreement (Apache-2.0)
-- tomado: atributo que só existe em UM papel do cadastro fica no cadastro, como
--   coluna anulável, em vez de virar tabela por papel — o mesmo CNPJ é cliente e
--   fornecedor, e duplicar a identidade para diferenciar atributo é o erro que
--   PartyRole existe para evitar
-- divergido: coluna em `partners` em vez de linha em `PartyRole` com atributos
--   próprios. São dois campos escalares e o contrato já os declara em
--   `PartnerDto`; uma tabela por papel aqui seria uma junção obrigatória em toda
--   leitura de parceiro para trazer dois inteiros
ALTER TABLE partners
  -- Dias CORRIDOS. É como o fornecedor promete ("entrega em 30 dias"), e úteis
  -- exigiriam calendário de feriado por UF, que este projeto não tem. NULO é
  -- caso real e distinto de zero: sem prazo acordado, a ordem não sugere data
  -- nenhuma — em vez de sugerir hoje.
  ADD COLUMN delivery_days int,
  -- Dinheiro em CENTAVOS, `bigint`. Float é veto do projeto.
  -- NULO ≠ 0: nulo é "não impõe mínimo" e a validação nem roda; zero é mínimo
  -- declarado e atendido por qualquer ordem. A diferença importa porque é ela
  -- que decide se a recusa acontece.
  ADD COLUMN minimum_billing_cents bigint;

ALTER TABLE partners
  ADD CONSTRAINT ck_partners_prazo_entrega_nao_negativo
    CHECK (delivery_days IS NULL OR delivery_days >= 0),
  ADD CONSTRAINT ck_partners_faturamento_minimo_nao_negativo
    CHECK (minimum_billing_cents IS NULL OR minimum_billing_cents >= 0);

-- ------------------------------- a EMPRESA COMPRADORA, com vigência ---------

-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — PartyRelationship (Apache-2.0)
-- tomado: relação entre duas partes com FROM_DATE/THRU_DATE em linha própria —
--   a resposta muda no tempo, e o documento emitido no ano passado tem de
--   continuar dizendo a verdade sobre quem comprou
-- divergido: uma ponta é TENANT e não Party. Empresa do grupo aqui é tenant, não
--   linha de cadastro, e `partyRelationshipTypeId` não existe: esta tabela tem
--   UM significado só
--
-- **Esta tabela tem `buying_tenant_id` e NÃO `tenant_id`, e o nome é decisão.**
-- Ela é da ORGANIZAÇÃO: a lista inteira é o histórico do fornecedor, e todas as
-- empresas do grupo veem a mesma. Uma coluna chamada `tenant_id` seria
-- descoberta pela bateria de isolamento (`information_schema.columns`, nome
-- EXATO) e cobraria RLS — que aqui esconderia justamente as linhas das outras
-- empresas, que é o histórico que se quer ler. O nome diz que a empresa é o
-- ALVO da relação, não a dona da linha.
CREATE TABLE partner_buying_company (
  partner_id       uuid        NOT NULL REFERENCES partners (id) ON DELETE CASCADE,
  -- A empresa compradora. `RESTRICT` e não `CASCADE`: apagar empresa não é
  -- operação deste produto (ver a memória do projeto — `DELETE FROM tenants` já
  -- falha por FK), e um `CASCADE` aqui apagaria histórico em silêncio no dia em
  -- que alguém tentasse.
  buying_tenant_id uuid        NOT NULL REFERENCES tenants (id),
  -- Vigência em DATA e não em instante: a troca de empresa compradora é decisão
  -- comercial com data, e hora aqui seria precisão inventada.
  valid_from       date        NOT NULL,
  -- NULO = linha VIGENTE. Ver o índice único parcial abaixo.
  valid_to         date,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_partner_buying_company PRIMARY KEY (partner_id, buying_tenant_id, valid_from),
  CONSTRAINT ck_partner_buying_company_vigencia
    CHECK (valid_to IS NULL OR valid_to >= valid_from)
);

-- **Só UMA linha vigente por fornecedor.** Duas empresas comprando ao mesmo
-- tempo do mesmo fornecedor não é estado: é cadastro por terminar, e a ordem de
-- compra não teria de qual copiar a empresa compradora. Índice único PARCIAL
-- porque a restrição é sobre a linha aberta — o histórico fechado tem quantas
-- linhas o tempo tiver produzido.
CREATE UNIQUE INDEX uq_partner_buying_company_vigente
  ON partner_buying_company (partner_id) WHERE valid_to IS NULL;

CREATE INDEX ix_partner_buying_company_tenant
  ON partner_buying_company (buying_tenant_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON partner_buying_company TO cabinet_app;

-- ------------------------- o faturamento mínimo POR GRUPO DE PRODUTO --------

-- fonte: propria — legado Softlux: `Forma_PagamentoGrupProd`, que pendura
--   desconto e acréscimo por grupo de produto na condição de pagamento
-- tomado: a forma — o ajuste é do PAR (parceiro, grupo), e não de nenhum dos
--   dois sozinho, então ele mora numa linha que tem os dois
-- divergido: o valor é faturamento MÍNIMO e não desconto/acréscimo, e o par é
--   (fornecedor, grupo) e não (condição de pagamento, grupo). O ajuste por grupo
--   na CONDIÇÃO continua não existindo — é dívida declarada por escrito no
--   `PaymentTermDto` do contrato, e ela não é quitada aqui
--
-- **O que destrava esta tabela.** O `PaymentTermDto` escreveu que ajuste por
-- grupo só entraria quando o grupo de produto tivesse id: "casar por texto faria
-- PENDENTES e Pendentes renderem descontos diferentes no mesmo documento". O id
-- existe — é `catalog_lookups` com `kind = 'GRUPO_PRODUTO'`, o mesmo que
-- `QuoteItemDto.productGroupId` carrega. Esta tabela pendura nele.
CREATE TABLE partner_group_minimum (
  partner_id            uuid   NOT NULL REFERENCES partners (id) ON DELETE CASCADE,
  -- `catalog_lookups` é tabela GLOBAL, sem `tenant_id` e sem RLS (`0022` diz
  -- isso por escrito). FK simples, portanto — não há tenant para levar junto.
  product_group_id      uuid   NOT NULL REFERENCES catalog_lookups (id),
  minimum_billing_cents bigint NOT NULL,
  CONSTRAINT pk_partner_group_minimum PRIMARY KEY (partner_id, product_group_id),
  CONSTRAINT ck_partner_group_minimum_nao_negativo
    CHECK (minimum_billing_cents >= 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON partner_group_minimum TO cabinet_app;

-- ============================================================================
-- O PEDIDO DE COMPRA — a necessidade, antes do compromisso
-- ============================================================================

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — OrderHeader/OrderRole (Apache-2.0)
-- tomado: o documento de compra tem a MESMA forma do de venda (cabeçalho +
--   itens numerados), e o que o distingue é o PAPEL da contraparte — não uma
--   tabela com outro desenho
-- divergido: sem `OrderRole` (papel em linha própria). O fornecedor aqui está na
--   LINHA e não no cabeçalho, que é o oposto do OFBiz e do pedido de venda — ver
--   o bloco abaixo, é a decisão central desta migração
CREATE TABLE purchase_requests (
  tenant_id     uuid           NOT NULL REFERENCES tenants (id),
  id            uuid           NOT NULL DEFAULT gen_random_uuid(),
  -- Texto e não inteiro, como `orders.number` desde a `0016`: o legado traz
  -- numeração com prefixo e série.
  number        varchar(30)    NOT NULL,
  -- `open` | `partially_ordered` | `ordered` | `cancelled`. Vocabulário FECHADO
  -- em CHECK e em inglês, como todo enumerado deste repo.
  --
  -- **Os três primeiros são DERIVADOS das linhas** e a aplicação os recalcula a
  -- cada escrita de ordem; só `cancelled` é decisão de gente. A coluna existe
  -- assim mesmo, em vez de ser calculada na leitura, porque a listagem recorta
  -- por ela: um `status` derivado em tempo de consulta seria um `EXISTS`
  -- correlacionado por linha da página, e é isso que transforma listagem em
  -- varredura.
  status        varchar(20)    NOT NULL DEFAULT 'open',
  issued_at     date           NOT NULL,
  -- O PEDIDO DE VENDA que originou este. NULO no pedido de REPOSIÇÃO, que nasce
  -- do saldo e não de cliente nenhum. FK COMPOSTA levando `tenant_id`: sem ela,
  -- o pedido de compra da empresa A poderia pender da venda da empresa B, e o
  -- RLS não pega isso — ele filtra LINHA, não valida REFERÊNCIA.
  order_id      uuid,
  notes         text,
  created_at    timestamptz    NOT NULL DEFAULT now(),
  updated_at    timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_purchase_requests PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_purchase_requests_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT ck_purchase_requests_status
    CHECK (status IN ('open', 'partially_ordered', 'ordered', 'cancelled'))
);

-- Número único DENTRO da empresa. Duas empresas do grupo numeram cada uma a
-- sua, e é o mesmo desenho de `orders`.
CREATE UNIQUE INDEX uq_purchase_requests_numero
  ON purchase_requests (tenant_id, number);

-- `tenant_id` na FRENTE, como toda tabela por empresa: é o recorte que o RLS
-- aplica em toda consulta, e um índice que não o tenha na primeira posição não
-- é usado por consulta nenhuma deste servidor.
CREATE INDEX ix_purchase_requests_status ON purchase_requests (tenant_id, status, issued_at);
CREATE INDEX ix_purchase_requests_order ON purchase_requests (tenant_id, order_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_requests TO cabinet_app;

ALTER TABLE purchase_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY purchase_requests_sel ON purchase_requests FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_requests_ins ON purchase_requests FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_requests_upd ON purchase_requests FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_requests_del ON purchase_requests FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ---------------------------------------- a LINHA do pedido de compra -------

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — OrderItem/OrderItemShipGroup (Apache-2.0)
-- tomado: a linha numerada dentro do documento (`orderItemSeqId`) é a unidade
--   que os outros documentos referenciam — não uma chave sintética da linha
-- divergido: o FORNECEDOR está na linha, e o `OrderItemShipGroup` (que no OFBiz
--   carrega o destino) virou uma coluna `destination` de vocabulário fechado —
--   aqui os destinos são DOIS e não um endereço
--
-- **O fornecedor na LINHA é a decisão central do módulo.** No pedido de venda
-- (`0016`) o cliente está no cabeçalho, porque um pedido é de um cliente. Aqui é
-- o contrário: a necessidade de comprar chega misturada, e separar por
-- fornecedor é trabalho da ORDEM. Pôr o fornecedor no cabeçalho obrigaria a
-- quebrar a necessidade antes de saber se ela pode ser agrupada com a de outro
-- pedido para atingir o faturamento mínimo — que é a razão de o comprador
-- agrupar.
CREATE TABLE purchase_request_items (
  tenant_id              uuid           NOT NULL REFERENCES tenants (id),
  purchase_request_id    uuid           NOT NULL,
  -- 1-based, e é a chave que a ORDEM referencia. O id da linha não sai daqui: o
  -- par (pedido, número) já a identifica, e é a forma que o legado usa.
  line_number            int            NOT NULL,
  -- A variante do catálogo, quando a linha aponta para uma. NULO no item
  -- digitado à mão — o "Pré Produto" do legado, que existe para comprar o que
  -- ainda não está cadastrado. `product_variants` é da ORGANIZAÇÃO desde a
  -- `0005`, então a FK é SIMPLES: não há `tenant_id` para levar junto.
  variant_id             uuid           REFERENCES product_variants (id),
  -- CONGELADA na emissão, como em `quote_items` e `order_items`. Renomear o
  -- produto não pode reescrever o que foi pedido.
  description            varchar(200)   NOT NULL,
  finish                 varchar(60),
  size                   varchar(60),
  -- Unidade de COMPRA, que pode não ser a de venda: o legado tem unidade de
  -- entrada ≠ unidade de saída com fator de conversão.
  unit                   varchar(10),
  -- `numeric(18,3)`, a convenção de quantidade do projeto. Fracionária porque
  -- metro de fita de LED é a unidade normal deste negócio.
  quantity               numeric(18, 3) NOT NULL,
  -- `stock` repõe o galpão, `sale` é encomenda de cliente. É o eixo que separa
  -- as duas metades do módulo — os botões "Produtos Estoque" e "Produtos
  -- Pedidos" da ordem no legado. Fica na LINHA e não no documento porque a mesma
  -- ordem mistura os dois, e é essa mistura que atinge o faturamento mínimo.
  destination            varchar(10)    NOT NULL,
  supplier_id            uuid           NOT NULL REFERENCES partners (id),
  -- A linha do PEDIDO DE VENDA que originou esta — `order_items.line_number`
  -- dentro do `order_id` do cabeçalho. O CHECK do PAR abaixo é o que a torna
  -- obrigatória quando `destination = 'sale'`.
  source_order_item_line int,
  status                 varchar(20)    NOT NULL DEFAULT 'open',
  notes                  text,
  CONSTRAINT pk_purchase_request_items PRIMARY KEY (tenant_id, purchase_request_id, line_number),
  CONSTRAINT fk_purchase_request_items_pedido
    FOREIGN KEY (tenant_id, purchase_request_id)
      REFERENCES purchase_requests (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_purchase_request_items_destino
    CHECK (destination IN ('stock', 'sale')),
  CONSTRAINT ck_purchase_request_items_status
    CHECK (status IN ('open', 'ordered', 'cancelled')),
  CONSTRAINT ck_purchase_request_items_qtd_positiva
    CHECK (quantity > 0),
  -- **O CHECK DO PAR — é ele que faz o destino ser TIPADO e não decorativo.**
  -- `sale` sem a linha de venda de origem é reposição com um rótulo por cima, e
  -- é exatamente o buraco que a previsão de chegada mostraria como "peça vindo
  -- para ninguém". `stock` COM a linha seria a mesma incoerência ao contrário.
  -- É o mesmo desenho do par `(source_type, source_id)` da `0035`, e pela mesma
  -- razão: a invariante tem de morar onde ela não pode ser esquecida.
  CONSTRAINT ck_purchase_request_items_destino_e_origem
    CHECK ((destination = 'sale') = (source_order_item_line IS NOT NULL))
);

-- O recorte que a tela de montar ordem faz: as linhas ABERTAS de um fornecedor.
-- `tenant_id` na frente, `supplier_id` e `status` a seguir — é a consulta
-- inteira, e ela é o coração do módulo.
CREATE INDEX ix_purchase_request_items_fornecedor
  ON purchase_request_items (tenant_id, supplier_id, status);
CREATE INDEX ix_purchase_request_items_variante
  ON purchase_request_items (tenant_id, variant_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_request_items TO cabinet_app;

ALTER TABLE purchase_request_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_request_items FORCE ROW LEVEL SECURITY;

CREATE POLICY purchase_request_items_sel ON purchase_request_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_request_items_ins ON purchase_request_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_request_items_upd ON purchase_request_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY purchase_request_items_del ON purchase_request_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
