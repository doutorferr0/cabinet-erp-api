-- Serviço é da EMPRESA, e a linha do documento paga o instalador.
--
-- Migração de CORREÇÃO da `0034`, e ela estava prevista: o cabeçalho de lá disse
-- por escrito que a forma das colunas era APOSTA — a aba "Serviços" do orçamento
-- do legado nunca tinha sido capturada, e "a palavra final é do contrato".
-- A palavra chegou: `cabinet-erp-web` #308 publicou `/api/services`, `ServiceDto`
-- e `serviceItems` nos dois documentos. Esta migração paga a aposta.
--
-- ---------------------------------------------------------------------------
-- O QUE A APOSTA ERROU, ITEM A ITEM
--
-- 1. **Serviço NÃO é da organização.** A `0034` o modelou como `products`
--    (cadastro do grupo + preço por empresa em `service_tenant`), por analogia.
--    O contrato desfaz a analogia com dado: `ServiceDto` descreve as 16 colunas
--    de `Servicos` do legado "menos as 4 de auditoria e o `Emp_codigo`" — ou
--    seja, a tabela do legado TEM coluna de empresa, e aqui a empresa "vem da
--    SESSÃO". E `CreateService` responde "409 quando `code` já existe **na
--    empresa**", não no grupo.
--
--    A analogia não é só imprecisa, é insegura: com o cadastro compartilhado, a
--    empresa A renomeando "Instalação" mudaria o texto que a empresa B vê. Um
--    `UPDATE` de A com efeito em B é vazamento entre empresas pelo lado da
--    ESCRITA — e o RLS não o pega, porque a linha não tem dono.
--
-- 2. **Faltavam sete colunas** que o contrato exige: `electricianPercent`,
--    `type`, `installationMinutes`, `nfseCode`, `productGroup`, `priceLocked` e
--    `delivery` — e `description` no lugar de `name`.
--
-- 3. **A linha do documento não sabia pagar o eletricista.** `electricianPercent`
--    e `electricianAmountCents` são obrigatórios em `QuoteServiceItemDto` /
--    `OrderServiceItemDto`, e o segundo vira PAGAMENTO
--    (`acerto_eletrecistas_servicos` no legado).
--
-- 4. **`environment_code` ficou de fora, e o contrato o declara.** A `0034`
--    escreveu que agrupar serviço por ambiente "é plausível e não é medido";
--    `QuoteServiceItemDto.environmentCode` mediu — `VendaServico.CodAmbiente` é
--    nulável no legado, "como o do produto". Entra igual ao de `quote_items`:
--    FK TRIPLA para o ambiente DESTE documento.
--
-- ---------------------------------------------------------------------------
-- POR QUE RECRIAR `services` EM VEZ DE ALTERAR
--
-- A tabela precisa de `tenant_id` na PK, na única, no índice e nas quatro
-- políticas — é uma tabela diferente com o mesmo nome. E ela está VAZIA em toda
-- instalação: a `0034` entrou sem rota nenhuma (issue #101), e nada, nem seed nem
-- ETL, jamais escreveu ali. Recriar é honesto; `ALTER` em oito passos deixaria o
-- mesmo resultado com metade da leitura.
--
-- `service_tenant` some junto. Ela existia para ser o preço por empresa de um
-- cadastro do grupo; sem o cadastro do grupo, ela é uma tabela de uma coluna. O
-- preço volta para dentro de `services`, que é onde `Servicos.Serv_Preco` mora no
-- legado.

-- TRÊS tabelas apontam para `services` por FK SIMPLES, e a tabela do outro lado
-- vai mudar de chave. Soltar ANTES é o que permite o `DROP`; as FKs voltam no
-- fim, COMPOSTAS, que é o que a empresa nova exige.
--
-- A terceira é a linha de serviço da DEVOLUÇÃO (`0063`), que entrou na `main`
-- enquanto esta migração era escrita. Ela aparece aqui porque o `DROP TABLE`
-- recusa em voz alta ("other objects depend on it") — e é o comportamento certo:
-- `CASCADE` teria levado a FK dela junto, em silêncio, deixando a devolução
-- apontando para lugar nenhum sem uma linha de diff que dissesse isso.
ALTER TABLE quote_service_items DROP CONSTRAINT quote_service_items_service_id_fkey;
ALTER TABLE order_service_items DROP CONSTRAINT order_service_items_service_id_fkey;
ALTER TABLE sales_return_service_items
  DROP CONSTRAINT sales_return_service_items_service_id_fkey;

DROP TABLE service_tenant;
DROP TABLE services;

-- ------------------------------------------- o cadastro, agora da empresa ---

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml — Product/ProductType (Apache-2.0)
-- tomado: serviço é item VENDÁVEL de catálogo, com código e unidade próprios, e
--   não texto livre digitado na linha do documento — o `productTypeId = SERVICE`
--   de lá diz que serviço e peça se vendem pelo MESMO mecanismo
-- divergido: tabela PRÓPRIA em vez de `productTypeId` numa `products` só, e POR
--   EMPRESA em vez de pelo grupo. O legado separa (`Servicos` × `Produtos`), a
--   tela separa (aba `Serviços` × grade de produto) e o contrato separa (decisão
--   1 da web#308: serviço não tem variante, não tem saldo, não entra no kardex, e
--   tem duas coisas que produto nenhum tem — o percentual do eletricista e o
--   código na NFS-e). Fica a dívida: `product_group` é TEXTO porque não existe
--   kind `GRUPO_PRODUTO` em `catalog-lookups`, a mesma que `quote_items` já
--   carrega — as duas se pagam juntas
CREATE TABLE services (
  tenant_id            uuid         NOT NULL REFERENCES tenants (id),
  id                   uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- `sev_cod` do legado, que é `int` lá e texto aqui pelo mesmo motivo do
  -- depósito: código de cadastro se lê e se digita, não se soma.
  code                 varchar(30)  NOT NULL,
  -- `Serv_Desc`. Chama-se `description` e não `name` porque é isso que ele é do
  -- outro lado: o texto que a linha do documento CONGELA na emissão.
  description          varchar(200) NOT NULL,
  -- `Serv_Preco` em CENTAVOS, inteiro. Float em dinheiro é veto do projeto.
  -- `NOT NULL`, ao contrário do `service_tenant.price_cents` da `0034`: o
  -- contrato declara `priceCents` obrigatório na leitura, e serviço sem preço
  -- tabelado é preço ZERO com `price_locked`, não ausência.
  price_cents          bigint       NOT NULL DEFAULT 0,
  -- `Serv_Pc_Eletricista` — quanto da linha vai para quem instala. Inteiro com
  -- QUATRO casas implícitas (`10000` = 1%), a MESMA escala de `discount_percent`.
  -- Duas escalas de percentual no mesmo documento é como 10% vira dez mil por
  -- cento numa das contas e ninguém entende o total.
  electrician_percent  integer      NOT NULL DEFAULT 0,
  -- `Serv_tipo`. Texto livre, e é de propósito: o legado guarda `varchar(12)` sem
  -- FK e sem tabela de domínio, e o dump não traz linhas. Publicar enum seria
  -- inventar o vocabulário em vez de lê-lo.
  type                 varchar(12),
  -- `Serv_tempoInstalacao`, insumo da agenda. **A UNIDADE é decisão da
  -- publicação, não leitura do legado** — lá a coluna é `int` sem unidade
  -- declarada em lugar nenhum. Minutos está escrito no contrato; se for hora, a
  -- correção é de CONTRATO (PR no web), não daqui.
  installation_minutes integer,
  -- `Serv_NFSECodigo` — o código do serviço na NFS-e, que é lista MUNICIPAL.
  -- Texto porque tem ponto (`7.02`) e porque cada município publica a sua.
  nfse_code            varchar(20),
  -- `GrupoProduto_codigo`, para relatório e para a NFS-e. Texto, não par
  -- `id`+`name` — ver `divergido:` acima.
  product_group        varchar(60),
  -- `Serv_NaoAtualizarValor`: a linha nova do documento NÃO puxa o preço do
  -- cadastro, quem digita é o operador. Bit nulável no legado, booleano aqui —
  -- nulo ali significa "não", e um terceiro estado que ninguém lê é dívida.
  price_locked         boolean      NOT NULL DEFAULT false,
  -- `Serv_Entrega`: este serviço É a entrega (frete), não instalação. É o que
  -- separava o pseudo-produto 1001 = FRETE do legado do resto.
  delivery             boolean      NOT NULL DEFAULT false,
  -- `Serv_situacao` (`char(1)`) virado booleano. Serviço se DESATIVA, não se
  -- apaga: a linha do documento guarda o `service_id` de quem foi vendido.
  active               boolean      NOT NULL DEFAULT true,
  created_at           timestamptz  NOT NULL DEFAULT now(),
  updated_at           timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_services PRIMARY KEY (tenant_id, id),
  -- Único NA EMPRESA, que é o que `CreateService` promete responder com 409.
  -- Tenant na frente: é ele que serve de índice ao recorte.
  CONSTRAINT uq_services_code UNIQUE (tenant_id, code),
  CONSTRAINT ck_services_preco_nao_negativo CHECK (price_cents >= 0),
  CONSTRAINT ck_services_eletricista CHECK (electrician_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_services_instalacao_nao_negativa
    CHECK (installation_minutes IS NULL OR installation_minutes >= 0)
);

-- Busca por descrição ignorando acento, como `ix_products_description` (0005).
-- `sem_acento` é `IMMUTABLE` com `search_path` fixo — índice cujo significado
-- dependa do caminho de busca de quem consulta responde diferente por sessão.
-- Tenant na frente, como todo índice daqui.
CREATE INDEX ix_services_description ON services (tenant_id, sem_acento(description));

-- Sem `DELETE`: ver `active` acima. A regra é do banco, não do handler.
GRANT SELECT, INSERT, UPDATE ON services TO cabinet_app;

ALTER TABLE services ENABLE ROW LEVEL SECURITY;
ALTER TABLE services FORCE ROW LEVEL SECURITY;

CREATE POLICY services_sel ON services FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY services_ins ON services FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY services_upd ON services FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY services_del ON services FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------- a linha do documento, inteira --

-- Ambiente, percentual do eletricista e o valor dele: as três colunas que o
-- contrato exige e a `0034` não tinha — ver os itens 3 e 4 do cabeçalho.
--
-- `electrician_percent` é `NOT NULL` porque na LEITURA o campo não é nulável: o
-- servidor já resolveu a herança (`null` no corpo = o do cadastro no momento da
-- gravação; qualquer valor é override, `0` inclusive). Nulo aqui seria a herança
-- por resolver DENTRO da tabela, e quem lesse depois não saberia de qual dos dois
-- estados a linha veio.
ALTER TABLE quote_service_items
  ADD COLUMN environment_code         uuid,
  ADD COLUMN electrician_percent      integer NOT NULL DEFAULT 0,
  ADD COLUMN electrician_amount_cents bigint  NOT NULL DEFAULT 0,
  ADD CONSTRAINT ck_quote_service_items_eletricista
    CHECK (electrician_percent BETWEEN 0 AND 1000000),
  ADD CONSTRAINT ck_quote_service_items_eletricista_nao_negativo
    CHECK (electrician_amount_cents >= 0),
  -- O ambiente do serviço é ambiente DESTE documento, não do catálogo solto.
  -- Idêntica à de `quote_items` (0007): com `environment_code` nulo a constraint
  -- não é cobrada (MATCH SIMPLE), que é o "fora de ambiente" que o legado permite
  -- (`VendaServico.CodAmbiente` é nulável).
  ADD CONSTRAINT fk_quote_service_items_environment
    FOREIGN KEY (tenant_id, quote_id, environment_code)
    REFERENCES quote_environments (tenant_id, quote_id, code) ON DELETE SET NULL,
  -- COMPOSTA agora que `services` tem empresa: sem `tenant_id` nas duas pontas, a
  -- linha da empresa A poderia apontar para o serviço da empresa B. O RLS não
  -- pega isso — ele filtra LINHA e não valida REFERÊNCIA, e integridade
  -- referencial ignora política SEMPRE.
  --
  -- `SET NULL (service_id)` e não `SET NULL` seco: a forma sem coluna zeraria
  -- `tenant_id` junto, e ele é `NOT NULL` — o `DELETE` viraria erro em vez de
  -- desligar a referência. Postgres 15+; este projeto roda 17.
  ADD CONSTRAINT fk_quote_service_items_service
    FOREIGN KEY (tenant_id, service_id) REFERENCES services (tenant_id, id)
    ON DELETE SET NULL (service_id);

ALTER TABLE order_service_items
  ADD COLUMN environment_code         uuid,
  ADD COLUMN electrician_percent      integer NOT NULL DEFAULT 0,
  ADD COLUMN electrician_amount_cents bigint  NOT NULL DEFAULT 0,
  ADD CONSTRAINT ck_order_service_items_eletricista
    CHECK (electrician_percent BETWEEN 0 AND 1000000),
  ADD CONSTRAINT ck_order_service_items_eletricista_nao_negativo
    CHECK (electrician_amount_cents >= 0),
  ADD CONSTRAINT fk_order_service_items_environment
    FOREIGN KEY (tenant_id, order_id, environment_code)
    REFERENCES order_environments (tenant_id, order_id, code) ON DELETE SET NULL,
  ADD CONSTRAINT fk_order_service_items_service
    FOREIGN KEY (tenant_id, service_id) REFERENCES services (tenant_id, id)
    ON DELETE SET NULL (service_id);

-- A devolução (`0063`) recebe a MESMA FK composta das outras duas. Ela não ganha
-- `environment_code` nem o percentual do eletricista, e é decisão de lá, não
-- esquecimento daqui: "devolução não reabre os ambientes do documento de origem",
-- e o rateio do eletricista na devolução continua declarado como dívida.
ALTER TABLE sales_return_service_items
  ADD CONSTRAINT fk_sales_return_service_items_service
    FOREIGN KEY (tenant_id, service_id) REFERENCES services (tenant_id, id)
    ON DELETE SET NULL (service_id);
