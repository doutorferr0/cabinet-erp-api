-- Orçamento: o documento comercial, e o primeiro AGREGADO do schema.
--
-- Até aqui o banco só tinha cadastro (produto, parceiro, pessoa). Orçamento é
-- outra coisa: um documento com cabeçalho, ambientes e itens que nascem e morrem
-- juntos, que CONGELA o que copiou e que não se apaga — cancela.
--
-- ## Três decisões que vêm de fora, e não deste arquivo
--
-- 1. **Orçamento e Pedido são agregados DISTINTOS** (core @decisoes). O legado
--    tem um registro só, discriminado por `Ven_Tipo` ('O' 23.033 · 'P' 11.103), e
--    o preço disso é uma tabela de 90 colunas com metade nula conforme o tipo.
--    Aqui só nasce o orçamento; o pedido é outro agregado, e converter será
--    operação explícita que copia — não troca de campo.
-- 2. **Numeração GLOBAL no grupo** (core @decisoes, continuidade exigida pelo
--    negócio): `Ven_CodigoPre` já é sequência única entre Vertz e Via HF, e são
--    34.136 documentos de histórico. Quem numera é a SEQUÊNCIA do banco, nunca
--    `MAX(numero)+1` — o legado fazia isso realimentando `SisSeqTabela` e dois
--    operadores simultâneos pegavam o mesmo número (regra 1 do binário Softlux).
-- 3. **Documento comercial congela snapshot de spec e preço** (core
--    @arquitetura). Descrição, acabamento, tamanho e valor unitário são cópia do
--    instante da emissão. Sem isso, corrigir o cadastro reescreveria orçamento do
--    ano passado — e o cliente que recebeu o PDF veria outro número.
--
-- ## O que muda em relação à `0005`
--
-- A `0005` deixou o schema **sem nenhuma chave estrangeira composta**, e avisou:
-- "quem acrescentar tabela por empresa que referencie outra tabela por empresa
-- tem de trazer a chave composta de volta". É esta migração. `quote_items` e
-- `quote_environments` apontam para `quotes` levando `tenant_id` junto, e o item
-- aponta para o ambiente do MESMO documento pelo mesmo caminho. Uma FK só em
-- `quote_id` deixaria o item da empresa A pender do orçamento da empresa B, e
-- nenhum RLS pega isso — a política filtra linha, não valida referência.
--
-- O teste `nenhuma tabela por empresa aponta para OUTRA sem levar o tenant junto`
-- deixa de passar por vacuidade aqui: agora ele tem três FKs para conferir.

-- ------------------------------------------------------------ numeração ----

-- A sequência é do BANCO, e o banco é a organização (nível 1). É isso que faz o
-- número ser único no grupo inteiro sem que uma empresa precise ler a tabela da
-- outra — o que o RLS, corretamente, proíbe.
--
-- `nextval` não volta atrás em ROLLBACK, e isso é de propósito: buraco na
-- numeração é barato, número repetido não é. O legado tinha o defeito oposto.
CREATE SEQUENCE quote_number_seq AS bigint START 1;

-- --------------------------------------------------------- o documento -----

-- fonte: propria — contrato (`QuoteDetailDto`/`QuoteWriteRequest`) + regras do binário Softlux (validade, teto de desconto, numeração)
-- tomado: nenhum
-- divergido: do Softlux `Venda`, que é orçamento E pedido na mesma tabela discriminados por `Ven_Tipo`, e cuja PK não leva `Emp_codigo`
CREATE TABLE quotes (
  tenant_id          uuid         NOT NULL REFERENCES tenants (id),
  id                 uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- Número do documento, `bigint` porque é contagem. O DTO o publica como
  -- STRING: número de documento é identificador que se lê e se digita, não
  -- quantidade que se soma, e o dia em que ganhar prefixo de série o tipo do
  -- contrato não muda.
  number             bigint       NOT NULL DEFAULT nextval('quote_number_seq'),
  series             varchar(10),
  issued_at          date,
  -- Validade curta: `par_val_orc` = 5 dias na operação atual. Quem aplica o
  -- padrão é o servidor, não um DEFAULT daqui — é parâmetro de negócio, e o dia
  -- em que virar configuração por empresa a coluna não muda.
  expires_at         date,
  closed_at          date,
  -- O cliente é `partners` (cadastro do GRUPO). FK simples porque `partners` não
  -- tem `tenant_id`: não há empresa a cruzar. Quem confere que este cliente é
  -- visível NESTA empresa é a borda, contra `partner_tenant`, antes de gravar.
  customer_id        uuid         NOT NULL REFERENCES partners (id),
  -- CONGELADO. O contrato diz "nome do cliente na emissão": renomear a razão
  -- social não pode reescrever o documento que já foi para o cliente.
  customer_name      varchar(160) NOT NULL,
  project_name       varchar(200),
  folder_number      varchar(30),
  -- Consultor(a) e Profissional NÃO são congelados, e a diferença é do contrato:
  -- ele pede `salespersonName`/`professionalName` sem dizer "na emissão", como
  -- diz para o cliente. São referência viva, resolvida por junção na leitura.
  salesperson_id     uuid         REFERENCES employees (id),
  professional_id    uuid         REFERENCES partners (id),
  -- Documento CANCELA, não desativa. `active` de cadastro não serve: a listagem
  -- continua mostrando o cancelado, com a situação. Espelha `Ven_Situacao` (A/C).
  status             varchar(10)  NOT NULL DEFAULT 'active',
  -- `Ven_TipoDesc` do legado (P/G): o desconto é por produto OU geral.
  discount_mode      varchar(10)  NOT NULL DEFAULT 'product',
  -- Desconto com QUATRO casas implícitas, como o contrato declara: 10000 = 1%,
  -- e portanto 1000000 = 100%. Inteiro pelo mesmo motivo que dinheiro é inteiro.
  discount_percent   integer      NOT NULL DEFAULT 0,
  -- Total em CENTAVOS, calculado pelo servidor e GUARDADO: a listagem ordena e
  -- soma por ele, e recalcular a cada leitura obrigaria a carregar os itens de
  -- todo documento da página.
  total_cents        bigint       NOT NULL DEFAULT 0,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  updated_at         timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_quotes PRIMARY KEY (tenant_id, id),
  -- Único no GRUPO, e é o ponto da numeração global. O índice não é recortado
  -- por empresa de propósito — se fosse, duas empresas teriam o número 1.
  CONSTRAINT uq_quotes_number UNIQUE (number),
  CONSTRAINT ck_quotes_status CHECK (status IN ('active', 'cancelled')),
  CONSTRAINT ck_quotes_discount_mode CHECK (discount_mode IN ('product', 'general')),
  -- 0 a 100%. O TETO DE NEGÓCIO é 10% (`Par_LimitDescCli`) e mora no servidor:
  -- é parâmetro do cliente, não invariante do dado. O que o banco recusa é o
  -- absurdo — desconto negativo ou acima de 100% não é parametrização de
  -- ninguém.
  CONSTRAINT ck_quotes_discount_percent CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_quotes_total_nao_negativo CHECK (total_cents >= 0),
  -- Validade não pode ser anterior à emissão. Documento com validade no passado
  -- nasce vencido, e ninguém percebe até o cliente perguntar.
  CONSTRAINT ck_quotes_validade_depois_da_emissao
    CHECK (expires_at IS NULL OR issued_at IS NULL OR expires_at >= issued_at)
);

-- Índice com `tenant_id` na frente, como manda o pacote. Serve à ordenação
-- padrão da listagem, que é por número decrescente — o documento novo em cima.
CREATE INDEX ix_quotes_tenant_number ON quotes (tenant_id, number DESC);
CREATE INDEX ix_quotes_tenant_customer ON quotes (tenant_id, customer_id);
CREATE INDEX ix_quotes_customer_name ON quotes (tenant_id, sem_acento(customer_name));

-- ------------------------------------------------------------ ambientes ----

-- fonte: propria — contrato (`QuoteEnvironmentDto`), a tela `Ambiente F5` do legado
-- tomado: nenhum
-- divergido: de `VendaAmbiente`, que não tem coluna de ordem — o PDF agrupa por ambiente e vai para o cliente, então a ordem é dado, não apresentação
CREATE TABLE quote_environments (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  quote_id    uuid         NOT NULL,
  -- Id do ambiente no catálogo (`catalog_lookups`, kind `AMBIENTE`). É a
  -- INSTÂNCIA dele neste documento — três camadas: catálogo, instância, item.
  code        uuid         NOT NULL,
  -- CONGELADO, como `VendaAmbiente.VenAmb_Descricao` já faz: renomear "Sala" no
  -- catálogo não pode reescrever orçamento fechado.
  name        varchar(80)  NOT NULL,
  sort_order  integer      NOT NULL DEFAULT 0,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_quote_environments PRIMARY KEY (tenant_id, quote_id, code),
  -- COMPOSTA. Sem `tenant_id` na FK, o ambiente da empresa A penderia do
  -- orçamento da empresa B — e o RLS não pega, porque ele filtra linha e não
  -- valida referência.
  CONSTRAINT fk_quote_environments_quote
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------- itens ----

-- fonte: propria — contrato (`QuoteItemDto`/`QuoteItemWriteRequest`), a grade da tela de orçamento
-- tomado: nenhum
-- divergido: de `VendaProduto`, que lê preço e descrição do cadastro na impressão — aqui a linha é SNAPSHOT da emissão
CREATE TABLE quote_items (
  tenant_id             uuid           NOT NULL REFERENCES tenants (id),
  quote_id              uuid           NOT NULL,
  -- A coluna `Item` da grade. Faz parte da chave: numeração é DO documento, e
  -- duas linhas 3 no mesmo orçamento é a grade mentindo sobre si mesma.
  line_number           integer        NOT NULL,
  environment_code      uuid,
  -- A variante do catálogo, quando a linha veio dele. `NULL` é caso real: item
  -- digitado à mão existe no legado e o contrato o prevê. FK simples porque
  -- `product_variants` é da ORGANIZAÇÃO desde a `0005` — não há empresa a cruzar.
  -- `ON DELETE SET NULL` e não CASCADE: apagar a variante do catálogo não pode
  -- apagar a linha de um documento emitido.
  variant_id            uuid           REFERENCES product_variants (id) ON DELETE SET NULL,
  -- Daqui para baixo é SNAPSHOT: o que estava valendo quando o documento saiu.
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
  -- Valor da linha, calculado pelo servidor. Guardado pelo mesmo motivo do
  -- total do documento: quem lê a grade não recalcula.
  total_cents           bigint         NOT NULL DEFAULT 0,
  created_at            timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_quote_items PRIMARY KEY (tenant_id, quote_id, line_number),
  CONSTRAINT fk_quote_items_quote
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id) ON DELETE CASCADE,
  -- O ambiente do item é ambiente DESTE documento, não do catálogo solto. Com
  -- `environment_code` nulo a constraint não é cobrada (MATCH SIMPLE), que é
  -- exatamente o "item fora de ambiente" que o contrato permite.
  CONSTRAINT fk_quote_items_environment
    FOREIGN KEY (tenant_id, quote_id, environment_code)
    REFERENCES quote_environments (tenant_id, quote_id, code) ON DELETE SET NULL,
  CONSTRAINT ck_quote_items_quantidade_positiva CHECK (quantity > 0),
  CONSTRAINT ck_quote_items_preco_nao_negativo CHECK (unit_price_cents >= 0),
  CONSTRAINT ck_quote_items_desconto CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_quote_items_total_nao_negativo CHECK (total_cents >= 0)
);

CREATE INDEX ix_quote_items_tenant_variant ON quote_items (tenant_id, variant_id)
  WHERE variant_id IS NOT NULL;

-- ------------------------------------------------------------ RLS + grants --

GRANT SELECT, INSERT, UPDATE, DELETE ON quotes TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON quote_environments TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON quote_items TO cabinet_app;

-- Sem isto o `nextval` do DEFAULT falha para o papel de runtime, e a criação de
-- orçamento morre com "permission denied for sequence" — a sequência é objeto
-- próprio, e o GRANT da tabela não a alcança.
GRANT USAGE ON SEQUENCE quote_number_seq TO cabinet_app;

ALTER TABLE quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotes FORCE ROW LEVEL SECURITY;
ALTER TABLE quote_environments ENABLE ROW LEVEL SECURITY;
ALTER TABLE quote_environments FORCE ROW LEVEL SECURITY;
ALTER TABLE quote_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE quote_items FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002 e 0004,
-- repetidas e não fatoradas: migração é foto do schema num instante do tempo, e
-- uma função compartilhada faria as anteriores mudarem de significado quando
-- esta mudasse. Quem garante que nenhuma tabela por empresa escapa é o teste que
-- pergunta ao catálogo do Postgres quem tem `tenant_id`.
--
-- Negar por OMISSÃO é o ponto do `NULLIF`: sem `app.current_tenant` declarado, o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast só acontece depois do NULLIF porque GUC vazio não é uuid.
CREATE POLICY quotes_sel ON quotes FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quotes_ins ON quotes FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quotes_upd ON quotes FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quotes_del ON quotes FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY quote_environments_sel ON quote_environments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_environments_ins ON quote_environments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_environments_upd ON quote_environments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_environments_del ON quote_environments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY quote_items_sel ON quote_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_items_ins ON quote_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_items_upd ON quote_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_items_del ON quote_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
