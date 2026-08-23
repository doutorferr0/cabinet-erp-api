-- FINANCEIRO, primeiro degrau: os cadastros de APOIO que o título referencia.
--
-- Trilho G6, FASE A0 (issue #110). Vêm antes dos títulos porque o título aponta
-- para todos eles, e migração não se reordena depois de aplicada.
--
-- A colheita do legado (`docs/harvest/financeiro.md`, no `cabinet-erp-web`) diz o
-- tamanho real de cada um, e o tamanho é o que decide se vira cadastro próprio ou
-- lookup: `Tipo_documento` 33 linhas · `Modo` 26 · `Plano_Contas` **140,
-- hierárquico** · `Centro_de_custo` **4** · `forma_pagamento_fin` 15 com uma
-- filha de 42.
--
-- **Por que os quatro primeiros NÃO entram em `catalog_lookups`.** O lookup do
-- repositório é `(kind, code, name)` e nada mais. Plano de contas tem PAI, tipo
-- analítico/sintético e natureza de crédito/débito; modo de pagamento tem taxa,
-- prazo e dia fixo; e a quitação em lote precisa saber quais modos ela pode usar.
-- Espremer isso em `name` transformaria regra em texto — o vol. 06 do comparativo
-- marca os quatro como `[E]`, cadastro próprio, pelo mesmo motivo.
--
-- **O quinto é uma adição declarada, e não estava na lista da FASE A0.** Sem
-- condição de pagamento não existe "pedido com 3 parcelas nas datas certas": o
-- número de parcelas, os dias até a primeira, os dias entre elas e o percentual
-- de cada uma têm de morar em algum lugar, e no legado moram em
-- `forma_pagamento_fin` + `forma_pag_parc_fin`. Sem elas a geração do título
-- receberia o plano pronto do chamador, e a regra que o DoD pede ficaria fora do
-- banco. Registrado na issue #110.
--
-- **Todos são POR EMPRESA.** Plano de contas e centro de custo são a espinha da
-- contabilidade gerencial de CADA empresa — duas empresas do mesmo grupo têm
-- planos que não coincidem, e um plano compartilhado obrigaria as duas a
-- concordar. É o oposto de `products`/`partners`, onde o cadastro é do grupo
-- porque o dado é o MESMO objeto do mundo. Aqui o objeto é a classificação, e
-- classificação é de quem classifica.

-- ------------------------------------------------ espécie do documento -----

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — InvoiceType (Apache-2.0)
-- tomado: a ESPÉCIE do documento é linha de cadastro, não enum no título — o dia
--   em que aparecer uma espécie nova não pede DDL, e o legado já tem 33 delas
-- divergido: sem a auto-hierarquia de `parentTypeId` do OFBiz — as 33 espécies do
--   legado são planas, e árvore que ninguém preenche é junção a mais em toda
--   consulta
CREATE TABLE document_types (
  tenant_id  uuid         NOT NULL REFERENCES tenants (id),
  id         uuid         NOT NULL DEFAULT gen_random_uuid(),
  code       varchar(20)  NOT NULL,
  name       varchar(120) NOT NULL,
  active     boolean      NOT NULL DEFAULT true,
  created_at timestamptz  NOT NULL DEFAULT now(),
  updated_at timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_document_types PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_document_types_code UNIQUE (tenant_id, code)
);

GRANT SELECT, INSERT, UPDATE ON document_types TO cabinet_app;

ALTER TABLE document_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_types FORCE ROW LEVEL SECURITY;

CREATE POLICY document_types_sel ON document_types FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY document_types_ins ON document_types FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY document_types_upd ON document_types FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY document_types_del ON document_types FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------- modo de pagamento/recebto ------

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — PaymentMethodType (Apache-2.0)
-- tomado: o MEIO pelo qual o dinheiro anda é cadastro à parte do lançamento, e é
--   ele que a baixa referencia — dinheiro, cheque e cartão são linhas, não colunas
-- divergido: sem `PaymentMethod` (a conta/cartão CONCRETO de alguém), que só faz
--   sentido com conta bancária cadastrada; aqui fica o TIPO, e o legado carrega
--   junto o que o OFBiz põe em `PaymentGatewayConfig` — taxa e prazo do modo
CREATE TABLE payment_modes (
  tenant_id      uuid         NOT NULL REFERENCES tenants (id),
  id             uuid         NOT NULL DEFAULT gen_random_uuid(),
  code           varchar(20)  NOT NULL,
  name           varchar(120) NOT NULL,
  -- Quatro casas implícitas, como `orders.discount_percent`: 10000 = 1%.
  -- `Mdo_taxa_Adm` do legado — a taxa que a administradora do cartão retém.
  admin_fee_percent integer   NOT NULL DEFAULT 0,
  -- `Mdo_prazo`: dias até o dinheiro cair de fato. Zero é à vista.
  term_days      integer      NOT NULL DEFAULT 0,
  -- `Mdo_Dia_fixo`: alguns modos vencem sempre no mesmo dia do mês. NULL = não.
  fixed_day      smallint,
  -- **A regra que o legado escreveu em número mágico.** Lá a quitação em lote
  -- exclui `mdo_codigo not in (1000, 1001)` — dois pseudo-modos que existem para
  -- fechar lançamento interno e não representam dinheiro andando. Aqui isso é uma
  -- COLUNA: quem não serve para quitar diz que não serve, e a consulta em lote
  -- pergunta em vez de decorar dois códigos.
  usable_in_settlement boolean NOT NULL DEFAULT true,
  active         boolean      NOT NULL DEFAULT true,
  created_at     timestamptz  NOT NULL DEFAULT now(),
  updated_at     timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_payment_modes PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_payment_modes_code UNIQUE (tenant_id, code),
  CONSTRAINT ck_payment_modes_fee CHECK (admin_fee_percent >= 0),
  CONSTRAINT ck_payment_modes_term CHECK (term_days >= 0),
  CONSTRAINT ck_payment_modes_dia CHECK (fixed_day IS NULL OR fixed_day BETWEEN 1 AND 31)
);

GRANT SELECT, INSERT, UPDATE ON payment_modes TO cabinet_app;

ALTER TABLE payment_modes ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_modes FORCE ROW LEVEL SECURITY;

CREATE POLICY payment_modes_sel ON payment_modes FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_modes_ins ON payment_modes FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_modes_upd ON payment_modes FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_modes_del ON payment_modes FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------------------ plano de contas -----

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — GlAccount (Apache-2.0)
-- tomado: a conta contábil é ÁRVORE por `parentGlAccountId`, e a classe dela
--   (`glAccountClassId`: ativo/passivo/receita/despesa) é atributo da conta, não
--   do lançamento — é o que permite somar um ramo inteiro sem tabela de rateio
-- divergido: sem `GlAccountOrganization` (a conta é da empresa por `tenant_id`,
--   não por linha de ligação) e sem `GlAccountClass` como tabela — a natureza
--   entra como texto restrito por CHECK, porque o legado tem TRÊS valores fixos
--   (`Pco_CreditoDebito` C/D/A) e uma tabela de três linhas é junção sem ganho
CREATE TABLE chart_of_accounts (
  tenant_id  uuid         NOT NULL REFERENCES tenants (id),
  id         uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- A árvore. `NULL` é raiz. FK COMPOSTA pelo mesmo motivo de
  -- `stock_locations.parent_id` (0030): sem `tenant_id` nas duas pontas, a conta
  -- da empresa A penderia do grupo da empresa B — o RLS filtra LINHA e não valida
  -- REFERÊNCIA, e integridade referencial ignora política SEMPRE.
  parent_id  uuid,
  code       varchar(30)  NOT NULL,
  name       varchar(160) NOT NULL,
  -- `Pco_tipo` do legado: 'A' = analítica (recebe lançamento), 'S' = sintética
  -- (só totaliza). **É a regra que impede lançar num galho.**
  kind       varchar(10)  NOT NULL DEFAULT 'analytical',
  -- `Pco_CreditoDebito`: a natureza da conta.
  nature     varchar(10)  NOT NULL DEFAULT 'both',
  -- `Pco_FixaVariavel`: despesa fixa ou variável, para o gerencial.
  behavior   varchar(10),
  -- `Pco_DRE`: entra no demonstrativo de resultado.
  in_dre     boolean      NOT NULL DEFAULT false,
  active     boolean      NOT NULL DEFAULT true,
  created_at timestamptz  NOT NULL DEFAULT now(),
  updated_at timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_chart_of_accounts PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_chart_of_accounts_parent
    FOREIGN KEY (tenant_id, parent_id) REFERENCES chart_of_accounts (tenant_id, id),
  CONSTRAINT uq_chart_of_accounts_code UNIQUE (tenant_id, code),
  -- Como em `stock_locations`: pega a auto-referência de UM nível. Ciclo
  -- A→B→A não é pegável por constraint, e dizer isso é mais honesto do que
  -- deixar supor que está coberto.
  CONSTRAINT ck_chart_of_accounts_pai CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT ck_chart_of_accounts_kind CHECK (kind IN ('analytical', 'synthetic')),
  CONSTRAINT ck_chart_of_accounts_nature CHECK (nature IN ('credit', 'debit', 'both')),
  CONSTRAINT ck_chart_of_accounts_behavior
    CHECK (behavior IS NULL OR behavior IN ('fixed', 'variable'))
);

CREATE INDEX ix_chart_of_accounts_pai ON chart_of_accounts (tenant_id, parent_id);

GRANT SELECT, INSERT, UPDATE ON chart_of_accounts TO cabinet_app;

ALTER TABLE chart_of_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE chart_of_accounts FORCE ROW LEVEL SECURITY;

CREATE POLICY chart_of_accounts_sel ON chart_of_accounts FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY chart_of_accounts_ins ON chart_of_accounts FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY chart_of_accounts_upd ON chart_of_accounts FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY chart_of_accounts_del ON chart_of_accounts FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- -------------------------------------------------------- centro de custo ---

-- **`cost_centers` também já existe, e por um trilho DIFERENTE do anterior.** A
-- `0058` (lookups com estrutura própria) a criou enquanto esta PR esperava a
-- fila de merge: dois trilhos olharam o mesmo `Centro_de_Custo` do legado e
-- chegaram à mesma tabela por empresa, com a mesma PK `(tenant_id, id)`.
--
-- As colunas divergem no que cada um foi buscar: a `0058` trouxe `nickname`
-- (`Cdc_apelido`, o rótulo curto da grade) e `notes` (`Cdc_obs`, o critério de
-- rateio); esta trazia `code` obrigatório e único. **Fica a da `0058`** — ela
-- chegou primeiro e é a que a tela de cadastro serve; o financeiro CONSOME, e
-- classifica pelo `id`, que é o que a FK dele referencia.
--
-- O `code` não se perde por decisão: ele não era usado por nada deste módulo
-- fora da semeadura de teste. Quem precisar dele pede uma migração NOVA sobre a
-- `0058`, e não uma segunda tabela.


-- --------------------------------------------- condição de pagamento -------

-- **`payment_terms` e `payment_term_installments` NÃO nascem aqui, e a razão é
-- que elas já existem.** A `0048` (pagamento do documento) chegou primeiro,
-- criou as duas espelhando o `PaymentTermDto` publicado, e é ela que serve
-- `GET/POST /api/payment-terms` hoje. Este trilho as CONSOME — `lerCondicao`,
-- em `src/modules/financeiro/titulos.ts`, lê o plano para montar as parcelas do
-- título.
--
-- Esta migração nasceu com um `CREATE TABLE` para cada uma, escrito contra o
-- mesmo DTO e sem saber da `0048`; as duas formas divergiam no que o DTO não
-- fixa, e é aí que a duplicata teria doído em silêncio:
--
--   · PK natural `(tenant_id, payment_term_id, number)` na `0048`, surrogate
--     `(tenant_id, id)` mais UNIQUE aqui;
--   · `number`/`days_after_issue` (`integer`) lá, `sequence`/`days_from_issue`
--     (`smallint`) aqui;
--   · e o CHECK do valor: `>= 0` na `0048`, `> 0` aqui — ou seja, a parcela de
--     zero centavos é legal numa e ilegal na outra, sobre a MESMA tabela.
--
-- Duas migrações criando a mesma tabela não coexistem (a segunda falha em
-- `relation already exists`), então o defeito apareceria no `pnpm migrate`. O
-- que NÃO apareceria é a terceira linha: se a ordem tivesse sido a inversa, o
-- documento passaria a aceitar parcela de zero por um CHECK que ninguém leu.
--
-- Quem quiser mudar a forma dessas duas mexe na `0048` por migração NOVA, com o
-- contrato do front na frente.
