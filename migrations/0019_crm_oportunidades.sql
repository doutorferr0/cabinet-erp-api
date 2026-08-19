-- CRM, segunda parte: OPORTUNIDADES e MOTIVOS DE PERDA.
--
-- A `0010` trouxe funis e estágios — o tabuleiro. Aqui entram as peças: a
-- oportunidade, que é LEAD e negócio no mesmo registro (converter é mudar de
-- estágio, não cadastrar de novo), e o catálogo de motivos de perda, que existe
-- para a pergunta "por que perdemos" ser somável no fim do ano. Texto livre viraria
-- trinta grafias da mesma coisa.
--
-- ## A garantia que o contrato pede pelo nome
--
-- `CrmOpportunityDto.stageId` diz: "estágio atual — sempre do MESMO funil (FK
-- composta no banco)". É literal, e é o que o `UNIQUE` acrescentado a
-- `crm_stages` logo abaixo torna possível: a FK da oportunidade leva
-- `(tenant_id, pipeline_id, stage_id)` e só encontra par se o estágio pertencer
-- ÀQUELE funil. Sem isso, o cartão poderia apontar para a coluna de outro quadro
-- — e ele sumiria dos dois: do funil A porque o estágio não é de lá, do funil B
-- porque a oportunidade não é de lá.
--
-- Três FKs compostas nascem aqui (estágio, motivo de perda e orçamento), somadas
-- às da `0007` e da `0010`. A regra que a `0005` deixou valendo por vacuidade está
-- de pé em cinco lugares agora.

-- ------------------------------------------- o par (funil, estágio) legível ---

-- Não muda dado nem semântica: acrescenta o índice único que a FK da
-- oportunidade precisa referenciar. `(tenant_id, id)` já é a PK, então este
-- `UNIQUE` é redundante como restrição — e obrigatório como ALVO de FK, porque o
-- Postgres exige que as colunas referenciadas tenham unicidade declarada.
ALTER TABLE crm_stages
  ADD CONSTRAINT uq_crm_stages_funil_estagio UNIQUE (tenant_id, pipeline_id, id);

-- --------------------------------------------------- motivos de perda --------

-- fonte: propria — contrato (`CrmLostReasonDto`), o relatório "por que perdemos" somado no período
-- tomado: nenhum
-- divergido: de texto livre no campo de perda, que é como o legado registraria — trinta grafias da mesma coisa não somam
CREATE TABLE crm_lost_reasons (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  name        varchar(120) NOT NULL,
  -- Desativação lógica: motivo aposentado some da escolha e continua legível nas
  -- oportunidades antigas. Apagar reescreveria o histórico do relatório.
  active      boolean      NOT NULL DEFAULT true,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_crm_lost_reasons PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_crm_lost_reasons_nome_nao_vazio CHECK (length(btrim(name)) > 0)
);

CREATE INDEX ix_crm_lost_reasons_tenant_nome ON crm_lost_reasons (tenant_id, name);

-- ------------------------------------------------------- oportunidades -------

-- fonte: propria — contrato (`CrmOpportunityDto`/`CrmOpportunityWriteRequest`), quadro de oportunidades
-- tomado: nenhum
-- divergido: do Softlux, que não tem CRM; e de lead e negócio em tabelas separadas, porque converter viraria cópia de cadastro
CREATE TABLE crm_opportunities (
  tenant_id            uuid         NOT NULL REFERENCES tenants (id),
  id                   uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- Título do negócio. Existe separado do parceiro porque o cartão precisa
  -- escrever algo quando `partner_id` é nulo — e porque a mesma empresa dá
  -- origem a vários negócios.
  name                 varchar(200) NOT NULL,
  pipeline_id          uuid         NOT NULL,
  stage_id             uuid         NOT NULL,
  -- Posição DENTRO do estágio. `sort_order` e não `order`: a segunda é palavra
  -- reservada do SQL. Quem atribui é o servidor — o cliente nunca calcula
  -- posição, porque índice é posição numa lista que pode estar filtrada.
  sort_order           integer      NOT NULL DEFAULT 0,
  -- Cliente já cadastrado. `NULL` = lead sem cadastro, e aí o contato vive nos
  -- três campos abaixo. FK simples: `partners` é da ORGANIZAÇÃO.
  partner_id           uuid         REFERENCES partners (id),
  contact_name         varchar(160),
  contact_email        varchar(160),
  contact_phone        varchar(40),
  owner_employee_id    uuid         REFERENCES employees (id),
  -- Valor PREVISTO, em centavos. `NULL` é "ainda não estimado", que é diferente
  -- de zero — e é por isso que a coluna é nulável em vez de `DEFAULT 0`.
  expected_value_cents bigint,
  expected_close_date  date,
  source               varchar(80),
  -- Base do `rotDays` do estágio: apodrecer é "parado desde", não "velho". Sem
  -- esta coluna o apodrecimento não calcula nada.
  stage_changed_at     timestamptz  NOT NULL DEFAULT now(),
  lost_reason_id       uuid,
  quote_id             uuid,
  -- Escrito pelo SERVIDOR quando o cartão entra em estágio de ganho ou perda, e
  -- limpo quando ele volta a um estágio aberto.
  closed_at            timestamptz,
  created_at           timestamptz  NOT NULL DEFAULT now(),
  updated_at           timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_crm_opportunities PRIMARY KEY (tenant_id, id),
  -- A FK que o contrato pede pelo nome: leva o FUNIL junto, então o estágio tem
  -- de ser daquele funil. É o banco recusando o cartão que sumiria dos dois
  -- quadros.
  CONSTRAINT fk_crm_opportunities_estagio
    FOREIGN KEY (tenant_id, pipeline_id, stage_id)
    REFERENCES crm_stages (tenant_id, pipeline_id, id),
  CONSTRAINT fk_crm_opportunities_pipeline
    FOREIGN KEY (tenant_id, pipeline_id) REFERENCES crm_pipelines (tenant_id, id),
  -- Compostas, as duas: motivo de perda e orçamento são POR EMPRESA, e sem o
  -- `tenant_id` na chave a oportunidade da empresa A poderia apontar para o
  -- orçamento da B — o RLS não pega isso, porque filtra linha e não valida
  -- referência.
  CONSTRAINT fk_crm_opportunities_lost_reason
    FOREIGN KEY (tenant_id, lost_reason_id) REFERENCES crm_lost_reasons (tenant_id, id),
  CONSTRAINT fk_crm_opportunities_quote
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id),
  CONSTRAINT ck_crm_opportunities_nome_nao_vazio CHECK (length(btrim(name)) > 0),
  CONSTRAINT ck_crm_opportunities_valor_nao_negativo
    CHECK (expected_value_cents IS NULL OR expected_value_cents >= 0)
);

-- Tenant-first e já na ordem em que o quadro desenha a coluna.
CREATE INDEX ix_crm_opportunities_quadro
  ON crm_opportunities (tenant_id, stage_id, sort_order);
-- O relatório de perdas varre por período e motivo; o índice o serve sem varrer
-- a tabela inteira no dia em que a empresa tiver anos de histórico.
CREATE INDEX ix_crm_opportunities_perdas
  ON crm_opportunities (tenant_id, closed_at, lost_reason_id)
  WHERE closed_at IS NOT NULL;
CREATE INDEX ix_crm_opportunities_nome ON crm_opportunities (tenant_id, sem_acento(name));

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON crm_lost_reasons TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_opportunities TO cabinet_app;

ALTER TABLE crm_lost_reasons ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_lost_reasons FORCE ROW LEVEL SECURITY;
ALTER TABLE crm_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_opportunities FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações anteriores,
-- repetidas e não fatoradas: migração é foto do schema num instante do tempo.
-- `NULLIF` é o que faz negar por OMISSÃO — sem GUC declarado nenhuma linha casa,
-- e a resposta é vazia, nunca "todas".
CREATE POLICY crm_lost_reasons_sel ON crm_lost_reasons FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_lost_reasons_ins ON crm_lost_reasons FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_lost_reasons_upd ON crm_lost_reasons FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_lost_reasons_del ON crm_lost_reasons FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY crm_opportunities_sel ON crm_opportunities FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_opportunities_ins ON crm_opportunities FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_opportunities_upd ON crm_opportunities FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_opportunities_del ON crm_opportunities FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
