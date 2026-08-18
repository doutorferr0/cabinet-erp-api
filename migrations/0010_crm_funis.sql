-- CRM, primeira parte: FUNIS e ESTÁGIOS — a fundação do quadro de oportunidades.
--
-- **Vários funis por empresa** (decisão do user, 2026-08-18), e o contrato já
-- pressupunha isso: `/api/crm/pipelines` é coleção com `POST`, e o texto dele diz
-- por quê — modelos de venda distintos não cabem num funil só, e forçá-los a
-- caber faz o operador usar o mesmo estágio com dois significados.
--
-- O que NÃO entra aqui, e é decisão explícita: **estágio não tem equipe**. A
-- dúvida do hub perguntava se `crm_stages` nasceria com `team_id`; o contrato não
-- tem equipe em `CrmStageDto` nem em `CrmStageWriteRequest`, e coluna que nenhuma
-- rota preenche é o mesmo erro dos `assignees` do quadro de tarefas — dado que
-- não existe fingindo existir.
--
-- Funil nasce SEM estágio. Semear um modelo padrão aqui inventaria o processo de
-- venda da empresa, que é justamente o que varia entre elas.

-- ------------------------------------------------------------------ funis ----

-- fonte: propria — contrato (`CrmPipelineDto`/`CrmPipelineWriteRequest`), decisão do user por múltiplos funis
-- tomado: nenhum
-- divergido: do Softlux, que não tem CRM — a camada de relacionamento é o que o legado não cobre
CREATE TABLE crm_pipelines (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  name        varchar(80)  NOT NULL,
  -- Ordem de exibição ENTRE os funis. `sort` e não `order`: a segunda é palavra
  -- reservada do SQL e obrigaria aspas em toda consulta.
  sort        integer      NOT NULL DEFAULT 0,
  is_default  boolean      NOT NULL DEFAULT false,
  -- Desativação lógica: funil inativo some da escolha e não recebe oportunidade
  -- nova, mas as que já estão nele continuam abrindo. Sem isso, desativar seria
  -- apagar com outro nome.
  active      boolean      NOT NULL DEFAULT true,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_crm_pipelines PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_crm_pipelines_nome_nao_vazio CHECK (length(btrim(name)) > 0)
);

-- **UM funil padrão por empresa, garantido pelo BANCO.** O contrato diz que
-- marcar outro desmarca o anterior e que quem resolve isso é o servidor, na mesma
-- transação — este índice é o que torna a promessa verificável: se o servidor
-- esquecer de desmarcar, o INSERT falha em vez de deixar duas empresas... duas
-- linhas dizendo ser o padrão, e a oportunidade sem funil escolhido cairia num
-- dos dois por sorte da ordenação.
--
-- Parcial, e é o que faz o índice funcionar: `UNIQUE (tenant_id)` cru impediria a
-- empresa de ter mais de um funil. Aqui a unicidade só vale entre os que são
-- padrão.
CREATE UNIQUE INDEX uq_crm_pipelines_padrao ON crm_pipelines (tenant_id) WHERE is_default;

-- Índice tenant-first servindo a ordenação padrão da listagem.
CREATE INDEX ix_crm_pipelines_tenant_sort ON crm_pipelines (tenant_id, sort, name);
CREATE INDEX ix_crm_pipelines_nome ON crm_pipelines (tenant_id, sem_acento(name));

-- --------------------------------------------------------------- estágios ----

-- fonte: propria — contrato (`CrmStageDto`/`CrmStageWriteRequest`), as colunas do quadro de oportunidades
-- tomado: nenhum
-- divergido: de `tasks` deste schema, cujas colunas são um `enum` fechado — aqui as colunas são DADO, porque cada funil tem o seu processo
CREATE TABLE crm_stages (
  tenant_id    uuid         NOT NULL REFERENCES tenants (id),
  id           uuid         NOT NULL DEFAULT gen_random_uuid(),
  pipeline_id  uuid         NOT NULL,
  name         varchar(80)  NOT NULL,
  sort         integer      NOT NULL DEFAULT 0,
  -- Probabilidade com QUATRO casas implícitas, a mesma escala de
  -- `discountPercent` do orçamento: 10000 = 1%, 1000000 = 100%. Inteiro pelo
  -- mesmo motivo que dinheiro é inteiro.
  probability  integer      NOT NULL DEFAULT 0,
  -- Ganho e perda são propriedade do ESTÁGIO, não do funil: cada funil fecha no
  -- seu. E são dado, não rótulo — senão "Fechado" e "Ganho" viram a mesma coluna
  -- com dois nomes, e o relatório de perda não tem o que contar.
  is_won       boolean      NOT NULL DEFAULT false,
  is_lost      boolean      NOT NULL DEFAULT false,
  -- Apodrecimento: cartão parado mais dias que isto NO ESTÁGIO é sinalizado no
  -- quadro. `NULL` = este estágio não apodrece.
  rot_days     integer,
  created_at   timestamptz  NOT NULL DEFAULT now(),
  updated_at   timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_crm_stages PRIMARY KEY (tenant_id, id),
  -- COMPOSTA, e é a segunda vez que o schema precisa disso (a primeira foi o
  -- orçamento, na 0007). Sem `tenant_id` na FK, o estágio da empresa A penderia
  -- do funil da empresa B — e o RLS não pega, porque ele filtra linha e não
  -- valida referência. Apagar o funil leva os estágios junto: coluna sem quadro
  -- não é nada.
  CONSTRAINT fk_crm_stages_pipeline
    FOREIGN KEY (tenant_id, pipeline_id) REFERENCES crm_pipelines (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT ck_crm_stages_nome_nao_vazio CHECK (length(btrim(name)) > 0),
  CONSTRAINT ck_crm_stages_probabilidade CHECK (probability BETWEEN 0 AND 1000000),
  -- Ganho E perda ao mesmo tempo não é estado: é engano de cadastro que o
  -- relatório de perda contaria como as duas coisas.
  CONSTRAINT ck_crm_stages_ganho_ou_perda CHECK (NOT (is_won AND is_lost)),
  CONSTRAINT ck_crm_stages_apodrecimento CHECK (rot_days IS NULL OR rot_days > 0)
);

-- Tenant-first e já na ordem em que o quadro desenha as colunas.
CREATE INDEX ix_crm_stages_tenant_pipeline ON crm_stages (tenant_id, pipeline_id, sort);

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON crm_pipelines TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_stages TO cabinet_app;

ALTER TABLE crm_pipelines ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_pipelines FORCE ROW LEVEL SECURITY;
ALTER TABLE crm_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_stages FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002, 0004,
-- 0007 e 0009, repetidas e não fatoradas: migração é foto do schema num instante
-- do tempo, e uma função compartilhada faria as anteriores mudarem de significado
-- quando esta mudasse. Quem garante que nenhuma tabela por empresa escapa é o
-- teste que pergunta ao catálogo do Postgres quem tem `tenant_id`.
--
-- `NULLIF` é o que faz negar por OMISSÃO: sem `app.current_tenant` declarado o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast vem depois porque GUC vazio não é uuid.
CREATE POLICY crm_pipelines_sel ON crm_pipelines FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_pipelines_ins ON crm_pipelines FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_pipelines_upd ON crm_pipelines FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_pipelines_del ON crm_pipelines FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY crm_stages_sel ON crm_stages FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_stages_ins ON crm_stages FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_stages_upd ON crm_stages FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY crm_stages_del ON crm_stages FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
