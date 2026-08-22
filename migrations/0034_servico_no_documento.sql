-- Serviço vira entidade: catálogo do grupo, preço da empresa, linha no documento.
--
-- Até aqui o documento de venda só sabia vender PEÇA. O legado Softlux não cabe
-- nisso de dois jeitos ao mesmo tempo: o menu tem um cadastro `Serviços` próprio,
-- e a venda tem `VendaServico` — tabela SEPARADA de `pedido_luminaria_det` e
-- `pedido_materiais_det`. Instalação, projeto luminotécnico e visita técnica
-- entram no orçamento pela aba `Serviços`, não pela grade de produto.
--
-- ---------------------------------------------------------------------------
-- POR QUE ESTA MIGRAÇÃO ENTRA SEM ROTA NENHUMA
--
-- O contrato (`contracts/openapi-v1.json`, cópia da `main` do `cabinet-erp-web`)
-- ainda NÃO declara serviço: medido em 22/08/2026 sobre as 87 operações — zero
-- caminhos `/api/services`, zero schemas com `Service` no nome, e nenhum
-- `serviceItems` em `QuoteWriteRequest`/`QuoteDetailDto`/`OrderWriteRequest`/
-- `OrderDetailDto`. Pela REGRA DA FASE, rota que não está no contrato não existe,
-- e campo que ele não declara o serializador do Fastify apaga em SILÊNCIO.
--
-- O que o bloqueio do contrato impede é a ROTA. Não impede o schema, o
-- isolamento nem a bateria — que é onde mora o risco terminal (vazamento entre
-- empresas). Precedente do user, 2026-08-20: "faça a 38 mesmo sem a 250".
-- A dívida está na issue #101, ABERTA, com a lista do que falta e quem herda.
--
-- **O que fica APOSTADO, dito por escrito:** a aba "Serviços" do orçamento do
-- legado nunca foi capturada (a transcrição a lista entre as pendentes), então as
-- COLUNAS da linha de serviço espelham `quote_items` e a palavra final é do
-- contrato. Por isso `environment_code` ficou de FORA: agrupar serviço por
-- ambiente é plausível e não é medido, e coluna nova entra com `ALTER TABLE ADD`
-- enquanto coluna errada sai por migração de correção — foi o que a `0028` teve
-- de fazer pela `api#45`.
-- ---------------------------------------------------------------------------
--
-- **Os dois níveis são os mesmos de `products`/`product_tenant` (0005):** o
-- CADASTRO é da organização — as empresas do grupo não digitam "Instalação" duas
-- vezes — e o que varia entre elas, o PREÇO, mora na tabela por empresa. Serviço
-- é onde isso mais aparece: a mesma instalação custa diferente em cada praça.

-- ------------------------------------------------ o catálogo do grupo -------

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml — Product/ProductType (Apache-2.0)
-- tomado: serviço é item VENDÁVEL de catálogo, com unidade e código próprios, e
--   não texto livre digitado na linha do documento — o `productTypeId = SERVICE`
--   de lá diz que serviço e peça se vendem pelo MESMO mecanismo
-- divergido: tabela PRÓPRIA em vez de `productTypeId` numa `products` só. O
--   legado separa (`VendaServico` × `pedido_luminaria_det`) e a tela separa (aba
--   `Serviços` × grade de produto); unificar aqui obrigaria toda consulta de
--   produto a carregar um filtro de tipo que ninguém pediu. Fica a dívida: se o
--   contrato publicar serviço e produto na MESMA listagem, esta escolha reaparece
CREATE TABLE services (
  id         uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- Sem `tenant_id`, e é o desenho: catálogo da ORGANIZAÇÃO, como `products` e
  -- `partners` desde a `0005`. Uma tabela sem `tenant_id` é uma tabela que a
  -- bateria de isolamento NÃO cobra — a lista dela é descoberta no catálogo do
  -- Postgres. Se um dia serviço voltar a ser por empresa, o RLS vem junto, e o
  -- teste do catálogo reprova até que venha.
  code       varchar(30)  NOT NULL,
  name       varchar(200) NOT NULL,
  -- Unidade em que o serviço é medido: hora, m², visita, verba. Nula quando o
  -- serviço é cobrado por empreitada e não tem grandeza.
  unit       varchar(20),
  active     boolean      NOT NULL DEFAULT true,
  created_at timestamptz  NOT NULL DEFAULT now(),
  updated_at timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_services PRIMARY KEY (id),
  CONSTRAINT uq_services_code UNIQUE (code)
);

-- Busca por nome ignorando acento, como `ix_products_description` (0005). O
-- `sem_acento` é `IMMUTABLE` com `search_path` fixo — índice cujo significado
-- dependa do caminho de busca de quem consulta responde diferente por sessão.
CREATE INDEX ix_services_name ON services (sem_acento(name));

-- Serviço se DESATIVA (`active`), não se apaga: a linha do documento guarda o
-- `service_id` de quem foi vendido, e apagar o cadastro deixaria o histórico
-- apontando para o nada. Sem `DELETE` no GRANT, a regra é do banco.
GRANT SELECT, INSERT, UPDATE ON services TO cabinet_app;

-- --------------------------------------------- o preço, que é da empresa ----

-- fonte: Medusa packages/modules/pricing/src/models/ — Price/PriceSet (MIT)
-- tomado: preço em LINHA PRÓPRIA, fora do cadastro do item — é o que permite o
--   mesmo serviço valer R$ 300 numa empresa do grupo e R$ 450 na outra sem
--   duplicar o catálogo, e é a mesma forma de `product_tenant`
-- divergido: sem vigência (`starts_at`/`ends_at`) e sem lista de preço. Preço de
--   serviço com validade é a mesma dívida já registrada em `product_tenant`, e
--   ela vence junto com a decisão D1 (Custo+Índice). Esta linha é o inventário do
--   que falta, não decoração
CREATE TABLE service_tenant (
  tenant_id   uuid        NOT NULL REFERENCES tenants (id),
  -- FK SIMPLES, e de propósito: `services` é da organização e não tem
  -- `tenant_id` para levar junto. Composta seria impossível, não "mais segura".
  -- `CASCADE` porque a linha de preço não sobrevive ao cadastro que ela precifica
  -- — ao contrário da linha do DOCUMENTO, que é histórico.
  service_id  uuid        NOT NULL,
  -- Dinheiro em CENTAVOS, inteiro. Float em dinheiro é veto do projeto.
  -- Nulo é caso real, como em `product_tenant.price_cents`: a empresa trabalha
  -- com o serviço e o preço sai por orçamento, caso a caso.
  price_cents bigint,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Tenant-first, e é a PK que entrega o índice obrigatório. A AUSÊNCIA da linha
  -- é o que diz "esta empresa não trabalha com este serviço" — mesmo mecanismo
  -- de `product_tenant`, sem coluna de flag para manter em dia.
  CONSTRAINT pk_service_tenant PRIMARY KEY (tenant_id, service_id),
  CONSTRAINT fk_service_tenant_service
    FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE,
  CONSTRAINT ck_service_tenant_preco_nao_negativo
    CHECK (price_cents IS NULL OR price_cents >= 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON service_tenant TO cabinet_app;

ALTER TABLE service_tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_tenant FORCE ROW LEVEL SECURITY;

CREATE POLICY service_tenant_sel ON service_tenant FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY service_tenant_ins ON service_tenant FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY service_tenant_upd ON service_tenant FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY service_tenant_del ON service_tenant FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------ a linha de serviço do ORÇAMENTO -------

-- fonte: propria — legado Softlux: `VendaServico`, tabela separada de
--   `pedido_luminaria_det`/`pedido_materiais_det`, e aba `Serviços` própria no
--   orçamento
-- tomado: a forma da linha vem de `quote_items` (0007) — snapshot do que estava
--   valendo quando o documento saiu, total da linha calculado pelo servidor
-- divergido: sem `environment_code`, sem fornecedor e sem grupo de produto. A
--   aba `Serviços` do legado NÃO foi capturada; cada uma dessas colunas seria
--   aposta, e coluna que falta entra por `ADD COLUMN` enquanto coluna errada sai
--   por migração de correção
CREATE TABLE quote_service_items (
  tenant_id        uuid           NOT NULL REFERENCES tenants (id),
  quote_id         uuid           NOT NULL,
  -- A numeração é DO documento, e faz parte da chave — pelo mesmo motivo de
  -- `quote_items`: duas linhas 3 no mesmo orçamento é a grade mentindo sobre si
  -- mesma. Numeração PRÓPRIA, independente da grade de produto: são duas abas.
  line_number      integer        NOT NULL,
  -- O serviço do catálogo, quando a linha veio dele. `NULL` é caso real —
  -- serviço digitado à mão existe no legado. FK SIMPLES porque `services` é da
  -- organização. `ON DELETE SET NULL` e não CASCADE: apagar o cadastro não pode
  -- apagar a linha de um documento emitido (e o GRANT nem dá DELETE em
  -- `services`, então isto só alcança quem migra).
  service_id       uuid           REFERENCES services (id) ON DELETE SET NULL,
  -- Daqui para baixo é SNAPSHOT: o que estava valendo quando o documento saiu.
  description      varchar(200)   NOT NULL,
  quantity         numeric(18, 3) NOT NULL,
  unit             varchar(20),
  unit_price_cents bigint         NOT NULL,
  -- Mesma escala de `quote_items.discount_percent`, e não uma nova: a soma dos
  -- dois blocos acontece no mesmo rodapé, e duas escalas ali seriam desconto
  -- calculado de dois jeitos no mesmo documento.
  discount_percent integer        NOT NULL DEFAULT 0,
  -- Valor da linha, calculado pelo servidor. Quem lê a grade não recalcula.
  total_cents      bigint         NOT NULL DEFAULT 0,
  created_at       timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_quote_service_items PRIMARY KEY (tenant_id, quote_id, line_number),
  -- COMPOSTA: sem `tenant_id` nas duas pontas, a linha de serviço da empresa A
  -- poderia pender do orçamento da empresa B. O RLS não pega isso — ele filtra
  -- LINHA e não valida REFERÊNCIA, e integridade referencial ignora política
  -- SEMPRE.
  CONSTRAINT fk_quote_service_items_quote
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_quote_service_items_quantidade_positiva CHECK (quantity > 0),
  CONSTRAINT ck_quote_service_items_preco_nao_negativo CHECK (unit_price_cents >= 0),
  CONSTRAINT ck_quote_service_items_desconto CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_quote_service_items_total_nao_negativo CHECK (total_cents >= 0)
);

-- "Em que documentos este serviço foi vendido" — a pergunta que o cadastro faz
-- antes de desativar um serviço. Tenant na frente, como todo índice daqui.
CREATE INDEX ix_quote_service_items_service ON quote_service_items (tenant_id, service_id);

-- `DELETE` entra porque **PUT substitui o registro INTEIRO** (semântica do
-- contrato): a escrita do documento apaga as linhas e reinsere. Mesmo GRANT de
-- `quote_items`.
GRANT SELECT, INSERT, UPDATE, DELETE ON quote_service_items TO cabinet_app;

ALTER TABLE quote_service_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE quote_service_items FORCE ROW LEVEL SECURITY;

CREATE POLICY quote_service_items_sel ON quote_service_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_service_items_ins ON quote_service_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_service_items_upd ON quote_service_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_service_items_del ON quote_service_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- -------------------------------------- a linha de serviço do PEDIDO --------

-- fonte: propria — legado Softlux: `pedido_servico_det`, espelho de
--   `Orcamento_servico_det` no documento de venda
-- tomado: a forma da linha vem de `order_items` (0016), que por sua vez espelha
--   o orçamento — o pedido é o documento CONGELADO, e congelar significa copiar
-- divergido: as mesmas três colunas ausentes do orçamento (ambiente, fornecedor,
--   grupo). Duas tabelas em vez de uma com coluna de tipo, pela mesma razão da
--   `0016`: ver o cabeçalho de lá para por que pedido não é `status` em `quotes`
CREATE TABLE order_service_items (
  tenant_id        uuid           NOT NULL REFERENCES tenants (id),
  order_id         uuid           NOT NULL,
  line_number      integer        NOT NULL,
  service_id       uuid           REFERENCES services (id) ON DELETE SET NULL,
  description      varchar(200)   NOT NULL,
  quantity         numeric(18, 3) NOT NULL,
  unit             varchar(20),
  unit_price_cents bigint         NOT NULL,
  discount_percent integer        NOT NULL DEFAULT 0,
  total_cents      bigint         NOT NULL DEFAULT 0,
  created_at       timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_order_service_items PRIMARY KEY (tenant_id, order_id, line_number),
  CONSTRAINT fk_order_service_items_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_order_service_items_quantidade_positiva CHECK (quantity > 0),
  CONSTRAINT ck_order_service_items_preco_nao_negativo CHECK (unit_price_cents >= 0),
  CONSTRAINT ck_order_service_items_desconto CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_order_service_items_total_nao_negativo CHECK (total_cents >= 0)
);

CREATE INDEX ix_order_service_items_service ON order_service_items (tenant_id, service_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON order_service_items TO cabinet_app;

ALTER TABLE order_service_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_service_items FORCE ROW LEVEL SECURITY;

CREATE POLICY order_service_items_sel ON order_service_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_service_items_ins ON order_service_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_service_items_upd ON order_service_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_service_items_del ON order_service_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
