-- A devolução de venda: o documento que desfaz o que a venda fez.
--
-- O ciclo do Cabinet terminava na entrega. O legado Softlux não termina ali —
-- `Devolucao` tem 3.810 documentos e `DevolucaoProduto` 11.557 linhas em 11
-- anos, contra 34.136 vendas. Uma venda em nove volta, inteira ou em pedaço, e
-- hoje não há onde gravar isso.
--
-- ---------------------------------------------------------------------------
-- POR QUE ESTA MIGRAÇÃO ENTRA SEM ROTA NENHUMA
--
-- O contrato (`contracts/openapi-v1.json`, cópia da `main` do `cabinet-erp-web`)
-- não declara devolução: medido na issue api#116 — ZERO caminhos e ZERO schemas
-- casando `return|refund|credit|complement`. Pela REGRA DA FASE, rota que não
-- está no contrato não existe, e campo que ele não declara o serializador do
-- Fastify apaga em SILÊNCIO.
--
-- O bloqueio do contrato impede a ROTA. Não impede o schema, o isolamento nem a
-- bateria — que é onde mora o risco terminal (vazamento entre empresas).
-- Precedente do user, 2026-08-20: "faça a 38 mesmo sem a 250"; mesmo caminho da
-- `0034` (serviço), da `0044` (comissão) e da `0048` (financeiro).
--
-- ---------------------------------------------------------------------------
-- O QUE ESTA MIGRAÇÃO **NÃO** FAZ, E É A DECISÃO CENTRAL DELA
--
-- **Não encosta em `orders.status`, e a espera valeu a pena.** Quem divide esse
-- vocabulário é o ciclo de venda (`0060`, api#145) com a separação e entrega
-- (`0062`): ele passou de duas palavras para três — `active`, `concluded`,
-- `cancelled` — e `concluded` é o pedido ENTREGUE, que é justamente de onde a
-- peça volta.
--
-- Ter inventado aqui o estado pós-entrega custaria caro nas duas direções:
-- escrever `delivered` e ver a `0060` mergear `concluded` deixaria a devolução
-- lendo um estado que não existe; escrever a coluna dos dois lados faria duas
-- migrações ensinarem ao mesmo documento dois vocabulários. **Devolução aqui é
-- documento PRÓPRIO que aponta para o pedido — e nada além disso.**
--
-- E ela continua NÃO escrevendo `orders.status`, agora por outro motivo: não há
-- medição dizendo o que devolver faz com o pedido. Devolução parcial não
-- reabre uma venda concluída (a maior parte dela continua entregue), e devolução
-- total não a cancela (cancelar é outra operação, com motivo próprio desde a
-- `0060`). O legado não tem esse elo, e inventá-lo mudaria o estado de 34 mil
-- documentos por uma regra que ninguém pediu.
--
-- **Não cria o crédito do cliente.** `Credito` no legado é RAZÃO e não saldo
-- (`Credito_Operacao` + vínculo polimórfico), é menu Financeiro, e o Financeiro
-- é trilho vivo (G6, api#110/#127). O que entra daqui é o que a devolução SABE:
-- quanto de crédito cada item gerou (`credit_cents`) e se o operador mandou
-- virar crédito financeiro (`create_financial_credit`). Consumir crédito é
-- lançamento do razão, e razão em duas tabelas é saldo em dois lugares.
-- ---------------------------------------------------------------------------

-- Numeração do documento, como a do orçamento (`0007`) e a do pedido (`0016`):
-- do GRUPO e não da empresa. Duas empresas com a devolução número 1 é o que faz
-- o telefonema sobre "a devolução 47" precisar perguntar de qual empresa antes
-- de responder.
CREATE SEQUENCE sales_return_number_seq AS bigint START 1;

-- ------------------------------------------------------- o cabeçalho --------

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — ReturnHeader/ReturnItem (Apache-2.0)
-- tomado: devolução é DOCUMENTO próprio com cabeçalho e itens, e não um estado
--   do pedido nem uma linha negativa dentro dele — é o que permite devolver de
--   uma venda que já foi faturada sem reescrever o documento que o cliente tem
-- divergido: sem `ReturnAdjustment` como tabela genérica de ajuste e sem o
--   `statusId` de máquina de estados (`RETURN_REQUESTED`→`RETURN_RECEIVED`→…).
--   O legado não tem essa máquina: quem diz que a peça voltou de fato é o
--   CARIMBO no item (ver `sales_return_items`), e enum inventado aqui seria
--   estado que ninguém preenche
CREATE TABLE sales_returns (
  tenant_id             uuid         NOT NULL REFERENCES tenants (id),
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  number                bigint       NOT NULL DEFAULT nextval('sales_return_number_seq'),
  -- **NULÁVEL, e é medição e não conveniência:** `Devolucao.ven_codigopre` é
  -- nulável no legado — devolução sem venda de origem existe (peça trocada no
  -- balcão, entrega de terceiro, acerto de obra antiga). Documento que EXIGISSE
  -- o pedido obrigaria o operador a inventar uma venda para registrar a volta.
  --
  -- FK COMPOSTA: `orders` é tabela POR EMPRESA, e sem `tenant_id` na chave a
  -- devolução da empresa A poderia apontar para a venda da B. O RLS não pega
  -- isso — ele filtra LINHA e não valida REFERÊNCIA.
  --
  -- `ON DELETE RESTRICT` (o padrão): pedido não se apaga, se cancela; e se um
  -- dia for apagado, levar a devolução junto seria perder a volta por causa da
  -- ida.
  order_id              uuid,
  -- Referência ao cadastro, que é da ORGANIZAÇÃO desde a `0005` — FK simples,
  -- não há empresa a cruzar.
  customer_id           uuid         NOT NULL REFERENCES partners (id),
  -- CONGELADO, como em `orders`: renomear a razão social não pode reescrever o
  -- documento que já foi para o cliente.
  customer_name         varchar(160) NOT NULL,
  -- `Dev_Dtemissao`. Instante, e não dia: devolução é evento, e o kardex que ela
  -- alimenta é ordenado por `timestamptz`.
  issued_at             timestamptz  NOT NULL DEFAULT now(),
  -- `Dev_descricao`/`Dev_obs`. A observação é onde o operador escreve o combinado
  -- com o cliente, e no legado ela é `varchar(5000)`.
  description           varchar(100),
  notes                 text,
  -- Documento CANCELA, não desativa — mesma forma de `quotes`/`orders`, mesmo
  -- vocabulário de duas palavras. Este `status` é da DEVOLUÇÃO e não do pedido:
  -- ver o cabeçalho sobre por que `orders.status` não é tocado aqui.
  status                varchar(10)  NOT NULL DEFAULT 'active',
  -- `Dev_TipoDesc`: o desconto é rateado nas linhas ou aplicado no rodapé. Mesmo
  -- vocabulário de `orders.discount_mode`, e não um novo — o operador que
  -- aprendeu a chave na venda não a reaprende na devolução.
  discount_mode         varchar(10)  NOT NULL DEFAULT 'product',
  --
  -- OS TOTAIS VÊM QUEBRADOS EM TRÊS, e isso é a forma do legado, não excesso:
  -- geral, PRODUTO (`…Prod`) e SERVIÇO (`…Serv`), cada natureza com seu subtotal,
  -- acréscimo e desconto. É a mesma apuração por natureza que o G8 achou em
  -- `Reserva_tecnica`, e é o que responde "serviço devolvido": serviço não é item
  -- de outro tipo na mesma grade — é uma METADE PRÓPRIA do documento, com
  -- rodapé próprio.
  --
  -- Percentual em quatro casas implícitas (10000 = 1%, 1000000 = 100%), a escala
  -- que `orders.discount_percent` já usa. Dinheiro em CENTAVOS, `bigint`. Float
  -- em dinheiro é veto do projeto — e o legado guarda TUDO isto em `float`, que
  -- é precisamente o defeito que não se replica.
  subtotal_cents        bigint       NOT NULL DEFAULT 0,
  surcharge_percent     integer      NOT NULL DEFAULT 0,
  surcharge_cents       bigint       NOT NULL DEFAULT 0,
  discount_percent      integer      NOT NULL DEFAULT 0,
  discount_cents        bigint       NOT NULL DEFAULT 0,
  total_cents           bigint       NOT NULL DEFAULT 0,
  product_subtotal_cents    bigint   NOT NULL DEFAULT 0,
  product_surcharge_percent integer  NOT NULL DEFAULT 0,
  product_surcharge_cents   bigint   NOT NULL DEFAULT 0,
  product_discount_percent  integer  NOT NULL DEFAULT 0,
  product_discount_cents    bigint   NOT NULL DEFAULT 0,
  product_total_cents       bigint   NOT NULL DEFAULT 0,
  service_subtotal_cents    bigint   NOT NULL DEFAULT 0,
  service_surcharge_percent integer  NOT NULL DEFAULT 0,
  service_surcharge_cents   bigint   NOT NULL DEFAULT 0,
  service_discount_percent  integer  NOT NULL DEFAULT 0,
  service_discount_cents    bigint   NOT NULL DEFAULT 0,
  service_total_cents       bigint   NOT NULL DEFAULT 0,
  -- **O deságio do CABEÇALHO, sem a flag `Dev_Desagio`.** O legado guarda um
  -- `bit` dizendo "tem deságio" ao lado do valor dele. Duas colunas que dizem a
  -- mesma coisa divergem: `Dev_Desagio = 1` com valor zero e `Dev_Desagio = 0`
  -- com valor cheio são estados representáveis, e nenhum dos dois é verdade.
  -- Aqui a existência do deságio É o valor ser maior que zero — mesma decisão
  -- que `product_related` tomou na `0052` com a quantidade do kit.
  rebate_cents          bigint       NOT NULL DEFAULT 0,
  -- `Dev_DesagioTipo`: o deságio foi digitado em percentual ou em valor. Nulo
  -- quando não há deságio nenhum, e é o CHECK abaixo que amarra os dois.
  rebate_mode           varchar(10),
  -- `Dev_CriarFinCred`, e ele é uma ESCOLHA DO OPERADOR — não um efeito.
  -- Devolver não cria crédito sozinho no legado, e o DoD que descreve
  -- "devolver → crédito → aplicar" descreve o caminho com a flag LIGADA, não o
  -- único caminho. Quem lê esta coluna é o Financeiro (G6), quando ele existir.
  create_financial_credit boolean    NOT NULL DEFAULT false,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_sales_returns PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_sales_returns_number UNIQUE (number),
  CONSTRAINT fk_sales_returns_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT ck_sales_returns_status CHECK (status IN ('active', 'cancelled')),
  CONSTRAINT ck_sales_returns_discount_mode CHECK (discount_mode IN ('product', 'general')),
  CONSTRAINT ck_sales_returns_percentuais CHECK (
    surcharge_percent BETWEEN 0 AND 1000000
    AND discount_percent BETWEEN 0 AND 1000000
    AND product_surcharge_percent BETWEEN 0 AND 1000000
    AND product_discount_percent BETWEEN 0 AND 1000000
    AND service_surcharge_percent BETWEEN 0 AND 1000000
    AND service_discount_percent BETWEEN 0 AND 1000000
  ),
  CONSTRAINT ck_sales_returns_valores_nao_negativos CHECK (
    subtotal_cents >= 0 AND surcharge_cents >= 0 AND discount_cents >= 0 AND total_cents >= 0
    AND product_subtotal_cents >= 0 AND product_surcharge_cents >= 0
    AND product_discount_cents >= 0 AND product_total_cents >= 0
    AND service_subtotal_cents >= 0 AND service_surcharge_cents >= 0
    AND service_discount_cents >= 0 AND service_total_cents >= 0
    AND rebate_cents >= 0
  ),
  -- O par do deságio é completo ou não existe — mesma forma do
  -- `ck_stock_movements_origem_completa` da `0035`. Modo sem valor é campo que
  -- alguém preencheu e desistiu; valor sem modo é número que ninguém sabe ler.
  CONSTRAINT ck_sales_returns_desagio_completo
    CHECK ((rebate_cents > 0) = (rebate_mode IS NOT NULL)),
  CONSTRAINT ck_sales_returns_desagio_modo
    CHECK (rebate_mode IS NULL OR rebate_mode IN ('percent', 'amount'))
);

-- Tenant-first, servindo a ordenação padrão da listagem — documento novo em cima.
CREATE INDEX ix_sales_returns_tenant_number ON sales_returns (tenant_id, number DESC);
CREATE INDEX ix_sales_returns_tenant_customer ON sales_returns (tenant_id, customer_id);
-- "Quanto desta venda já voltou" — a pergunta que a própria devolução faz antes
-- de aceitar mais uma. Parcial só é conferível se a origem for indexada.
CREATE INDEX ix_sales_returns_tenant_order ON sales_returns (tenant_id, order_id)
  WHERE order_id IS NOT NULL;

-- ------------------------------------------------------------ os itens ------

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — ReturnItem (Apache-2.0)
-- tomado: a linha devolvida guarda a QUANTIDADE devolvida separada da vendida, e
--   o motivo (`returnReasonId`) mora no ITEM — devolver duas peças de uma linha
--   de dez, uma por defeito e outra por arrependimento, é o caso normal
-- divergido: sem `ReturnItemResponse` (o elo com o pagamento, que é do
--   Financeiro aqui) e sem `returnTypeId` (reembolso × troca × crédito): quem
--   decide isso no legado é a flag `Dev_CriarFinCred` no CABEÇALHO, e um enum
--   por item prometeria um controle que a tela não dá
CREATE TABLE sales_return_items (
  tenant_id           uuid           NOT NULL REFERENCES tenants (id),
  return_id           uuid           NOT NULL,
  -- `DevPro_item`, e ela faz parte da chave: numeração é DO documento, e duas
  -- linhas 3 na mesma devolução é a grade mentindo sobre si mesma.
  line_number         integer        NOT NULL,
  -- **A linha do PEDIDO que está voltando** (`DevPro_Seq`/`DevPro_SeqItem`).
  -- Nula quando a devolução não tem venda de origem.
  --
  -- Sem FK, e por escrito: a chave estrangeira composta exigiria `order_id`
  -- repetido AQUI, e o pedido já está no cabeçalho. Duas cópias do mesmo elo é
  -- o item podendo apontar para um pedido e o documento para outro. Quem casa a
  -- linha é a leitura, com o `order_id` do cabeçalho — uma fonte só, mesmo que
  -- custe uma junção a mais.
  order_line_number   integer,
  -- `ON DELETE SET NULL` e não CASCADE: apagar a variante do catálogo não pode
  -- apagar a linha de um documento emitido. FK simples porque `product_variants`
  -- é da ORGANIZAÇÃO desde a `0005`.
  variant_id          uuid           REFERENCES product_variants (id) ON DELETE SET NULL,
  -- Daqui para baixo é SNAPSHOT do que valia quando a devolução saiu.
  description         varchar(200)   NOT NULL,
  finish              varchar(60),
  size                varchar(60),
  unit                varchar(20),
  -- **Devolução PARCIAL é primeira classe, não caso de borda:** o legado guarda
  -- `DevPro_Quantidade` E `DevPro_QuantidadeOriginal` lado a lado. Sem a
  -- original, "devolveu 2" não diz se a linha tinha 2 ou 200, e a conferência do
  -- que ainda pode voltar teria de reabrir o pedido a cada leitura.
  quantity            numeric(18, 3) NOT NULL,
  original_quantity   numeric(18, 3),
  unit_price_cents    bigint         NOT NULL,
  discount_percent    integer        NOT NULL DEFAULT 0,
  total_cents         bigint         NOT NULL DEFAULT 0,
  -- `DevPro_ValorCredito`: o crédito é calculado POR ITEM. Guardar só o total do
  -- documento perderia a resposta de "quanto vale a peça que voltou quebrada"
  -- assim que o rodapé ganhasse acréscimo.
  credit_cents        bigint         NOT NULL DEFAULT 0,
  -- **O motivo é por ITEM** (`DevPro_motivodev`), não por documento — a tela
  -- `FrmSelDevProd` confirma. FK simples: `catalog_lookups` é da ORGANIZAÇÃO
  -- (`0001`), e o kind `MOTIVO_DEVOLUCAO` entrou na api#119.
  --
  -- `RESTRICT` é o padrão e é o certo: motivo que já explicou uma devolução não
  -- pode sumir do catálogo deixando a linha muda. Motivo se DESATIVA.
  reason_id           uuid           REFERENCES catalog_lookups (id),
  -- **O "condicionada a análise" do prompt, medido: NÃO é status.** É o par
  -- `DevPro_usuarioestoque` + `DevPro_DtHrUsuarioEstoque` — carimbo de quem deu
  -- entrada e quando. **Enquanto nulo, a peça voltou no PAPEL e não no
  -- ESTOQUE.** Modelar como enum de workflow inventaria uma máquina de estados
  -- que o legado não tem, e obrigaria alguém a manter em dia dois campos
  -- (`status` e carimbo) que dizem a mesma coisa.
  stock_entry_by      uuid           REFERENCES employees (id),
  stock_entry_at      timestamptz,
  created_at          timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_sales_return_items PRIMARY KEY (tenant_id, return_id, line_number),
  -- COMPOSTA: sem `tenant_id` nas duas pontas, o item da empresa A poderia
  -- pender da devolução da empresa B — e o `WITH CHECK` da política APROVARIA,
  -- porque a linha é legitimamente dela. Quem recusa é a chave.
  CONSTRAINT fk_sales_return_items_return
    FOREIGN KEY (tenant_id, return_id) REFERENCES sales_returns (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_sales_return_items_quantidade_positiva CHECK (quantity > 0),
  -- Devolver mais do que foi vendido é erro de digitação, e ele é barato de
  -- pegar aqui. A conferência contra a linha do PEDIDO mora no módulo — o banco
  -- não conhece o rateio de devoluções anteriores.
  CONSTRAINT ck_sales_return_items_quantidade_original
    CHECK (original_quantity IS NULL OR (original_quantity > 0 AND quantity <= original_quantity)),
  CONSTRAINT ck_sales_return_items_preco_nao_negativo CHECK (unit_price_cents >= 0),
  CONSTRAINT ck_sales_return_items_desconto CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_sales_return_items_valores_nao_negativos
    CHECK (total_cents >= 0 AND credit_cents >= 0),
  -- O carimbo é completo ou não existe: quem, sem quando, não diz se a peça
  -- entrou hoje ou em março; quando, sem quem, não tem a quem perguntar.
  CONSTRAINT ck_sales_return_items_carimbo_completo
    CHECK ((stock_entry_by IS NULL) = (stock_entry_at IS NULL))
);

CREATE INDEX ix_sales_return_items_tenant_variant ON sales_return_items (tenant_id, variant_id)
  WHERE variant_id IS NOT NULL;
-- "O que voltou no papel e ainda não entrou no estoque" — a fila de conferência
-- do almoxarifado, e a única pergunta que esta tabela responde todo dia.
CREATE INDEX ix_sales_return_items_sem_entrada ON sales_return_items (tenant_id, return_id)
  WHERE stock_entry_at IS NULL;

-- ---------------------------------------------- a metade de SERVIÇO ---------

-- fonte: propria — legado Softlux: `DevolucaoServico`, tabela separada de `DevolucaoProduto`
-- tomado: a forma da linha vem de `order_service_items` (0034) — o serviço
--   devolvido tem grade, rodapé e totais próprios, espelhando a aba `Serviços`
-- divergido: sem `DevSer_VlEletricista` (o rateio do eletricista, que é do
--   trilho de serviços e já está declarado como dívida na `0034`) e sem
--   `CodAmbiente`: devolução não reabre os ambientes do documento de origem
CREATE TABLE sales_return_service_items (
  tenant_id         uuid           NOT NULL REFERENCES tenants (id),
  return_id         uuid           NOT NULL,
  -- Numeração PRÓPRIA, independente da grade de produto: são duas abas, e a
  -- linha 1 de cada uma é uma linha diferente.
  line_number       integer        NOT NULL,
  service_id        uuid           REFERENCES services (id) ON DELETE SET NULL,
  description       varchar(200)   NOT NULL,
  quantity          numeric(18, 3) NOT NULL,
  unit              varchar(20),
  unit_price_cents  bigint         NOT NULL,
  discount_percent  integer        NOT NULL DEFAULT 0,
  total_cents       bigint         NOT NULL DEFAULT 0,
  credit_cents      bigint         NOT NULL DEFAULT 0,
  reason_id         uuid           REFERENCES catalog_lookups (id),
  created_at        timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_sales_return_service_items PRIMARY KEY (tenant_id, return_id, line_number),
  CONSTRAINT fk_sales_return_service_items_return
    FOREIGN KEY (tenant_id, return_id) REFERENCES sales_returns (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_sales_return_service_items_quantidade_positiva CHECK (quantity > 0),
  CONSTRAINT ck_sales_return_service_items_preco_nao_negativo CHECK (unit_price_cents >= 0),
  CONSTRAINT ck_sales_return_service_items_desconto
    CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_sales_return_service_items_valores_nao_negativos
    CHECK (total_cents >= 0 AND credit_cents >= 0)
);

-- ------------------------------------- o deságio, que é POR GRUPO -----------

-- fonte: propria — legado Softlux: `DevolucaoDesagio`, 3.874 linhas para 3.810 documentos
-- tomado: o deságio real não é um percentual no rodapé — é uma linha POR GRUPO
--   DE PRODUTO, com percentual e valor próprios: a loja aceita a volta do
--   luminário com 10% de deságio e a do fio com nenhum
-- divergido: o grupo entra como TEXTO congelado (`product_group`), a mesma
--   forma que `order_items` usa desde a `0016`, e não como FK para um cadastro
--   de grupos — que não existe neste schema. É dívida declarada: no dia em que
--   grupo virar tabela, esta coluna vira chave
CREATE TABLE sales_return_group_rebates (
  tenant_id         uuid           NOT NULL REFERENCES tenants (id),
  return_id         uuid           NOT NULL,
  -- O grupo é a CHAVE da linha: dois deságios para o mesmo grupo no mesmo
  -- documento é a tela deixando o operador aplicar 10% e depois 15% sem apagar
  -- o primeiro, e o rodapé somando os dois.
  product_group     varchar(60)    NOT NULL,
  -- Quatro casas implícitas, como todo percentual daqui.
  rebate_percent    integer        NOT NULL DEFAULT 0,
  -- O valor do grupo ANTES do deságio (`DevDes_ValorGrupo`) e o deságio em si
  -- (`DevDes_valor`). Os dois guardados porque o percentual sozinho não
  -- reconstitui o valor depois que o rodapé mexeu no rateio.
  base_cents        bigint         NOT NULL DEFAULT 0,
  rebate_cents      bigint         NOT NULL DEFAULT 0,
  created_at        timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_sales_return_group_rebates PRIMARY KEY (tenant_id, return_id, product_group),
  CONSTRAINT fk_sales_return_group_rebates_return
    FOREIGN KEY (tenant_id, return_id) REFERENCES sales_returns (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_sales_return_group_rebates_percentual
    CHECK (rebate_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_sales_return_group_rebates_valores
    CHECK (base_cents >= 0 AND rebate_cents >= 0 AND rebate_cents <= base_cents)
);

-- ------------------------------------------------------------ RLS + grants ---

-- `DELETE` nas grades porque **PUT substitui o registro INTEIRO** (semântica do
-- contrato): a escrita do documento apaga as linhas e reinsere. No CABEÇALHO
-- não: devolução se CANCELA (`status`), e apagá-la levaria junto o rastro da
-- peça que entrou no estoque.
GRANT SELECT, INSERT, UPDATE                 ON sales_returns               TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_return_items         TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_return_service_items TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_return_group_rebates TO cabinet_app;

-- Sem isto o `nextval` do DEFAULT falha para o papel de runtime e a criação de
-- devolução morre com "permission denied for sequence": a sequência é objeto
-- próprio, e o GRANT da tabela não a alcança. Foi a armadilha da `0007`.
GRANT USAGE ON SEQUENCE sales_return_number_seq TO cabinet_app;

ALTER TABLE sales_returns               ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_returns               FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales_return_items          ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_return_items          FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales_return_service_items  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_return_service_items  FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales_return_group_rebates  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_return_group_rebates  FORCE  ROW LEVEL SECURITY;

CREATE POLICY sales_returns_sel ON sales_returns FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_returns_ins ON sales_returns FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_returns_upd ON sales_returns FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_returns_del ON sales_returns FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY sales_return_items_sel ON sales_return_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_items_ins ON sales_return_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_items_upd ON sales_return_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_items_del ON sales_return_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY sales_return_service_items_sel ON sales_return_service_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_service_items_ins ON sales_return_service_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_service_items_upd ON sales_return_service_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_service_items_del ON sales_return_service_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY sales_return_group_rebates_sel ON sales_return_group_rebates FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_group_rebates_ins ON sales_return_group_rebates FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_group_rebates_upd ON sales_return_group_rebates FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_return_group_rebates_del ON sales_return_group_rebates FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
