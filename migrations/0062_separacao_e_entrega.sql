-- A SEPARAÇÃO e a ENTREGA — o que a loja faz o dia todo, e que o pedido não sabia.
--
-- Até aqui o pedido de venda terminava na assinatura: `orders` diz o que foi
-- vendido, por quanto e para quem, e mais nada. O que acontece DEPOIS —
-- liberar, separar no galpão, carregar, entregar, fechar o romaneio — não tinha
-- onde ser gravado, e é o bloco operacional que o legado Softlux tem inteiro
-- (`comparativo-softlux/04-movimentacao-estoque.md`).
--
-- ## O desenho: um LOG append-only e três colunas derivadas
--
-- É a MESMA forma do kardex, e de propósito. `stock_movements` é a sequência de
-- fatos e `stock_balances`/`product_tenant.stock_qty` são caches derivados dela,
-- reconciliáveis em dois níveis (ADR-009, e o cabeçalho de
-- `src/modules/estoque/rotas.ts`). Aqui:
--
--   `order_fulfillments`  — o FATO físico. Uma linha por ato: "liberei 3",
--                           "separei 2", "entreguei 2". Append-only por GRANT.
--   `order_items.quantity_released/_picked/_delivered` — o cache derivado, que é
--                           o que a grade da tela lê sem varrer o log.
--
--   Reconciliação: `SUM(quantity) FILTER (WHERE kind = 'pick')` por linha do
--   pedido == `order_items.quantity_picked`, e assim para os três. Divergir é
--   bug, nunca rotina — como no kardex.
--
-- **Por que não um `status` por item, que é o que o prompt descreve.** Porque
-- "pendente → liberado → separado → entregue" COM PARCIAIS não é um enum: a
-- mesma linha de 10 peças pode ter 10 liberadas, 6 separadas e 2 entregues ao
-- mesmo tempo, e um enum teria de escolher UM desses três para exibir — jogando
-- fora a informação que a operação usa para decidir o que carregar amanhã. O
-- status continua existindo, mas como DERIVAÇÃO das três quantidades
-- (`src/modules/entrega/estados.ts`), e é por isso que ele nunca fica incoerente
-- com elas.
--
-- **O que o CHECK monótono garante, e o handler não garantiria sozinho:**
--
--   0 <= entregue <= separado <= liberado <= quantidade
--
-- Entregar peça que não foi separada, separar peça que não foi liberada e
-- liberar mais do que foi vendido param no BANCO. É a diferença entre uma regra
-- de negócio e uma invariante: a primeira vale onde alguém lembrou de conferir,
-- a segunda vale para toda escrita, inclusive a do script de carga que ninguém
-- vai revisar. E ela é o que faz o "gate" da liberação ter dente — sem o CHECK,
-- quem pulasse a liberação separaria assim mesmo.
--
-- ## O que esta migração NÃO faz, e é decisão
--
--   · **Não expõe nada pela API.** O contrato do `cabinet-erp-web` (`main`, 65
--     caminhos / 95 operações, medido em 2026-08-22) não tem UMA rota de
--     separação ou entrega, e `OrderItemDto` não declara nenhuma das colunas
--     novas. O serializador do Fastify apaga em silêncio o que não está no
--     schema da resposta, então devolver estes campos hoje não faria nada
--     visível. A FASE A (PR de contrato no front) é pré-requisito, e a lista do
--     que ela precisa publicar está na **api#120**.
--   · **Não cria a permissão `venda:liberar-entrega`.** `permissoes.ts` fecha,
--     por escrito, que permissão sem caminho que a exija é fantasia de catálogo
--     — e `tests/permissoes.test.ts` reprova quem acrescentar uma. A permissão
--     nasce junto da rota de liberação, como `depositos:gerenciar` nasceu junto
--     de `/api/stock-locations`. Até lá o gate é a invariante monótona acima,
--     que não depende de papel nenhum.
--   · **Não guarda a ASSINATURA, só a referência a ela.** `signature_ref` é
--     texto: o caminho/id de onde a imagem estiver. Decisão registrada (o prompt
--     a declara adiável): guardar `bytea` numa tabela sob RLS mistura documento
--     e binário, faz `pg_dump` crescer sem teto e não tem rota que a receba —
--     upload é forma, e forma indecidível espera. A coluna existe para que o dia
--     do upload seja uma migração de zero linhas.
--   · **Não faz DML**, logo não precisa do `NO FORCE ROW LEVEL SECURITY` da
--     `0030`. `ADD COLUMN ... DEFAULT` grava o padrão no catálogo (PG 11+) em
--     vez de reescrever linha, então não há UPDATE silencioso a que o RLS
--     devolvesse zero.

-- ------------------------------------------- o progresso físico, por item ---

-- Cache DERIVADO de `order_fulfillments`, como `stock_balances` é do kardex. Os
-- três nascem em 0, e é o valor certo para todo pedido que já existe: nada foi
-- liberado, separado nem entregue por um sistema que não tinha onde gravar isso.
ALTER TABLE order_items
  ADD COLUMN quantity_released  numeric(18, 3) NOT NULL DEFAULT 0,
  ADD COLUMN quantity_picked    numeric(18, 3) NOT NULL DEFAULT 0,
  ADD COLUMN quantity_delivered numeric(18, 3) NOT NULL DEFAULT 0,
  -- "Datas de entrega por item" do legado: a data PROMETIDA, que é outra coisa
  -- da data em que a entrega aconteceu (`deliveries.delivered_at`). `date` e não
  -- `timestamptz` porque promessa de entrega é dia, não instante — a marcenaria
  -- promete "quinta", não "quinta às 14h07".
  ADD COLUMN scheduled_delivery_at date;

-- A invariante inteira num CHECK só, e não três: separados, o banco aceitaria
-- `picked > released` desde que cada um respeitasse o seu vizinho de baixo — que
-- é justamente o buraco de conferir por partes.
ALTER TABLE order_items ADD CONSTRAINT ck_order_items_fisico_monotono
  CHECK (
    quantity_delivered >= 0
    AND quantity_delivered <= quantity_picked
    AND quantity_picked   <= quantity_released
    AND quantity_released <= quantity
  );

-- O ambiente inteiro tem a sua data prometida ("a cozinha sai dia 12"), e ela
-- não é derivável das datas dos itens: item sem data própria herda a do
-- ambiente na LEITURA, e é isso que a tela de situação mostra.
ALTER TABLE order_environments ADD COLUMN scheduled_delivery_at date;

-- --------------------------------------------------- o romaneio de entrega ---

-- Global ao grupo, como a de `orders` e pelo mesmo motivo: número de romaneio
-- que se repete entre empresas é o que faz o motorista levar o papel errado.
CREATE SEQUENCE delivery_number_seq AS bigint START 1;

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — Shipment/ShipmentRouteSegment (Apache-2.0)
-- tomado: a entrega é DOCUMENTO próprio, não um campo de data no pedido — um pedido rende N entregas, e cada uma tem transportadora, data e quem recebeu
-- divergido: sem `ShipmentItem` — o conteúdo do romaneio são os FATOS de entrega de `order_fulfillments` que apontam para ele, e não uma segunda lista que teria de ser mantida igual à primeira
CREATE TABLE deliveries (
  tenant_id         uuid         NOT NULL REFERENCES tenants (id),
  id                uuid         NOT NULL DEFAULT gen_random_uuid(),
  number            bigint       NOT NULL DEFAULT nextval('delivery_number_seq'),
  order_id          uuid         NOT NULL,
  -- `open` enquanto carrega, `closed` quando o cliente assinou, `cancelled`
  -- quando o romaneio não saiu. Documento CANCELA, não apaga — mesma decisão de
  -- `orders.status`.
  status            varchar(10)  NOT NULL DEFAULT 'open',
  -- A data COMBINADA. `delivered_at` é a que aconteceu, e as duas divergirem é o
  -- dado que a operação quer ver.
  scheduled_for     date,
  delivered_at      timestamptz,
  -- A transportadora é um parceiro do cadastro (papel `fornecedor`), e o nome
  -- vai CONGELADO ao lado, como o do cliente no pedido: renomear a empresa de
  -- frete não pode reescrever romaneio já assinado. `NULL` nos dois é o caso
  -- real de entrega feita pela própria loja.
  carrier_id        uuid         REFERENCES partners (id),
  carrier_name      varchar(160),
  -- Quem recebeu, em texto: quase nunca é alguém do cadastro — é o porteiro, a
  -- vizinha, o marceneiro da obra. Transformar isso em FK criaria parceiro novo
  -- a cada entrega.
  received_by       varchar(160),
  received_document varchar(30),
  -- Só a REFERÊNCIA à assinatura — ver o cabeçalho.
  signature_ref     varchar(200),
  notes             varchar(200),
  closed_at         timestamptz,
  created_at        timestamptz  NOT NULL DEFAULT now(),
  updated_at        timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_deliveries PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_deliveries_number UNIQUE (number),
  -- FK COMPOSTA: `orders` é tabela por empresa, e sem `tenant_id` na chave o
  -- romaneio da empresa A poderia pender do pedido da B. O RLS não pega isso —
  -- ele filtra linha, não valida referência.
  CONSTRAINT fk_deliveries_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT ck_deliveries_status CHECK (status IN ('open', 'closed', 'cancelled')),
  -- **O FECHAMENTO é o que esta tabela existe para provar, e por isso ele é
  -- CHECK e não regra de handler.** Romaneio fechado sem dizer QUANDO e para
  -- QUEM é papel assinado em branco: seis meses depois, quando o cliente diz que
  -- não recebeu, é essa linha que responde. O par ao contrário também vale —
  -- `closed_at` preenchido num romaneio `open` seria fechamento que não aparece
  -- na listagem de abertos.
  CONSTRAINT ck_deliveries_fechamento_completo CHECK (
    (status = 'closed') = (closed_at IS NOT NULL)
    AND (status <> 'closed' OR (delivered_at IS NOT NULL AND received_by IS NOT NULL))
  )
);

-- Tenant-first, servindo as duas perguntas da tela: "os romaneios deste pedido"
-- e "o que está aberto agora".
CREATE INDEX ix_deliveries_tenant_order ON deliveries (tenant_id, order_id, number DESC);
CREATE INDEX ix_deliveries_tenant_abertas ON deliveries (tenant_id, scheduled_for)
  WHERE status = 'open';

-- ------------------------------------------------- o fato físico, por item ---

-- fonte: Saleor saleor/warehouse/models.py — Allocation, com Fulfillment/FulfillmentLine de saleor/order/models.py (BSD-3)
-- tomado: o cumprimento do pedido é uma sequência de FATOS por linha, cada um com a sua quantidade — é o que permite o parcial sem inventar um estado intermediário por combinação
-- divergido: um log ÚNICO com coluna de tipo no lugar das duas hierarquias do Saleor (Allocation para a reserva, Fulfillment/FulfillmentLine para a saída) — aqui liberar, separar e entregar são o mesmo verbo com quantidades diferentes, e separá-los em tabelas repetiria a FK composta de três colunas três vezes
CREATE TABLE order_fulfillments (
  tenant_id         uuid           NOT NULL REFERENCES tenants (id),
  id                uuid           NOT NULL DEFAULT gen_random_uuid(),
  order_id          uuid           NOT NULL,
  -- A LINHA do pedido, não a variante: é a linha que tem quantidade vendida, e o
  -- mesmo produto pode aparecer duas vezes no mesmo pedido, em ambientes
  -- diferentes, com datas diferentes.
  line_number       integer        NOT NULL,
  kind              varchar(10)    NOT NULL,
  -- Sempre POSITIVA. Desfazer não é quantidade negativa aqui: é um fato de
  -- estorno que a fase seguinte vai nomear, e enfiá-lo como sinal invertido faria
  -- `SUM` responder certo escondendo quantas vezes a operação errou.
  quantity          numeric(18, 3) NOT NULL,
  -- Só `deliver` tem romaneio, e SEMPRE tem — ver o CHECK do par.
  delivery_id       uuid,
  -- DE ONDE a peça sai, e é a liberação que decide: reservar num galpão e baixar
  -- de outro deixaria `quantity_allocated` preso no primeiro para sempre. A
  -- separação lê o depósito da liberação daquela linha em vez de resolver o seu
  -- (`src/modules/entrega/fluxo.ts`), e é por isso que ele mora no FATO e não no
  -- item: a mesma linha pode ser liberada duas vezes, de dois galpões.
  --
  -- NULL é caso real e não ausência de dado: linha de SERVIÇO não tem peça, e
  -- `deliver` não tem depósito — quem sai do galpão é a separação.
  location_id       uuid,
  -- A baixa de estoque que ESTE fato causou, quando causou. É o fio que liga o
  -- documento ao kardex nos dois sentidos: daqui para o movimento, e do movimento
  -- para cá por `stock_movements.source_type = 'sale'` + `source_id`.
  stock_movement_id uuid,
  employee_id       uuid           REFERENCES employees (id),
  occurred_at       timestamptz    NOT NULL DEFAULT now(),
  notes             varchar(200),
  CONSTRAINT pk_order_fulfillments PRIMARY KEY (tenant_id, id),
  -- FK COMPOSTA em TRÊS colunas: o fato pende da LINHA daquele pedido daquela
  -- empresa. Sem `line_number` na chave, o fato da linha 3 sobreviveria à
  -- renumeração da grade apontando para a linha errada.
  CONSTRAINT fk_order_fulfillments_item
    FOREIGN KEY (tenant_id, order_id, line_number)
    REFERENCES order_items (tenant_id, order_id, line_number) ON DELETE CASCADE,
  CONSTRAINT fk_order_fulfillments_delivery
    FOREIGN KEY (tenant_id, delivery_id) REFERENCES deliveries (tenant_id, id),
  CONSTRAINT fk_order_fulfillments_movement
    FOREIGN KEY (tenant_id, stock_movement_id) REFERENCES stock_movements (tenant_id, id),
  CONSTRAINT fk_order_fulfillments_location
    FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id),
  CONSTRAINT ck_order_fulfillments_kind CHECK (kind IN ('release', 'pick', 'deliver')),
  CONSTRAINT ck_order_fulfillments_quantidade_positiva CHECK (quantity > 0),
  -- O par que faz `deliver` significar alguma coisa: entrega sem romaneio é peça
  -- que saiu do galpão sem papel, e romaneio pendurado numa liberação é documento
  -- contando o que ainda não saiu.
  CONSTRAINT ck_order_fulfillments_entrega_tem_romaneio
    CHECK ((kind = 'deliver') = (delivery_id IS NOT NULL)),
  -- Só a separação baixa estoque — e PODE, não DEVE: linha de serviço não tem
  -- variante, então ela se separa sem mover peça nenhuma.
  CONSTRAINT ck_order_fulfillments_baixa_e_da_separacao
    CHECK (stock_movement_id IS NULL OR kind = 'pick')
);

-- "O que aconteceu com esta linha, em ordem" — a reconciliação e a tela de
-- situação leem por aqui.
CREATE INDEX ix_order_fulfillments_linha
  ON order_fulfillments (tenant_id, order_id, line_number, occurred_at);
-- "O que este romaneio leva" — é o que substitui a `ShipmentItem` do OFBiz.
-- PARCIAL porque dois terços das linhas (release/pick) nunca têm romaneio.
CREATE INDEX ix_order_fulfillments_romaneio
  ON order_fulfillments (tenant_id, delivery_id)
  WHERE delivery_id IS NOT NULL;

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON deliveries TO cabinet_app;
-- **APPEND-ONLY POR GRANT, como o kardex e o `audit_log`** — e é a mesma razão:
-- o log é o que responde "quem separou as 6 peças que faltam", e ele só responde
-- se ninguém puder reescrevê-lo. Privilégio ausente não se contorna; TRIGGER e
-- política de UPDATE se contornam por quem tem a credencial que as executa.
-- Corrigir um fato errado é lançar o fato de estorno, não editar o passado.
GRANT SELECT, INSERT ON order_fulfillments TO cabinet_app;

-- Sem isto o `nextval` do DEFAULT falha para o papel de runtime e a criação de
-- romaneio morre com "permission denied for sequence": a sequência é objeto
-- próprio, e o GRANT da tabela não a alcança. Foi a armadilha da `0007`.
GRANT USAGE ON SEQUENCE delivery_number_seq TO cabinet_app;

ALTER TABLE deliveries         ENABLE ROW LEVEL SECURITY;
ALTER TABLE deliveries         FORCE  ROW LEVEL SECURITY;
ALTER TABLE order_fulfillments ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_fulfillments FORCE  ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado da `0002`, repetidas e não
-- fatoradas: migração é foto do schema num instante do tempo. Quem garante que
-- nenhuma tabela por empresa escapa é o teste que pergunta ao catálogo do
-- Postgres quem tem `tenant_id`.
--
-- As quatro entram nas DUAS tabelas, inclusive as de UPDATE e DELETE em
-- `order_fulfillments`, onde o GRANT já recusa os dois comandos. Não é
-- redundância inútil: no dia em que alguém conceder o GRANT (por engano ou por
-- necessidade), a política é o que continua recortando por empresa — e a bateria
-- de isolamento cobra as quatro em toda tabela com `tenant_id`.
CREATE POLICY deliveries_sel ON deliveries FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY deliveries_ins ON deliveries FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY deliveries_upd ON deliveries FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY deliveries_del ON deliveries FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY order_fulfillments_sel ON order_fulfillments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_fulfillments_ins ON order_fulfillments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_fulfillments_upd ON order_fulfillments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_fulfillments_del ON order_fulfillments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
