-- Planner: o projeto, as fases e as barras que o gantt desenha.
--
-- Três tabelas e não uma, e a diferença em relação à fonte é a decisão principal
-- desta migração. O OFBiz resolve tudo isto com **uma** entidade recursiva
-- (`WorkEffort` apontando para si mesma por `workEffortParentId`): projeto, fase
-- e tarefa são o mesmo registro em níveis diferentes. É elegante e é mais geral
-- do que este contrato precisa — e "mais geral" aqui custa caro:
-- `ProjectPlanDto` fixa **exatamente** três níveis (projeto → `phases[]` →
-- `items[]`), e uma tabela recursiva aceitaria uma fase pendurada num item, que é
-- uma forma que o gantt não sabe desenhar e que nenhuma rota sabe recusar.
--
-- O que se ganha ao separar: a FK COMPOSTA volta a ter função em cada degrau, e o
-- banco recusa fisicamente uma fase da empresa A dentro de um projeto da B.
--
-- **Não há escrita neste corte.** O contrato publica só `GET /api/projects` e
-- `GET /api/projects/{projectId}/plan`; não existe `POST` nem `PUT` de projeto,
-- fase ou item. As tabelas nascem legíveis e populáveis só por carga — e é por
-- isso que nenhuma delas tem coluna que uma rota deste corte não devolva.

-- ---------------------------------------------------------------- projetos ----

-- fonte: OFBiz applications/datamodel/entitydef/workeffort-entitymodel.xml — WorkEffort (Apache-2.0)
-- tomado: progresso e datas moram no próprio esforço, não em tabela satélite (`percentComplete`, `estimatedStartDate`)
-- divergido: três tabelas em vez de UMA recursiva por `workEffortParentId` — o contrato fixa três níveis, e a recursão aceitaria fase dentro de item
CREATE TABLE projects (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  name        varchar(160) NOT NULL,
  -- Conjunto FECHADO do `ProjectDto`. `proposed` é o padrão porque projeto nasce
  -- como proposta: começar em `active` faria o seletor do Planner mostrar como
  -- tocado o que ninguém aprovou ainda.
  status      varchar(20)  NOT NULL DEFAULT 'proposed',
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_projects PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_projects_status CHECK (status IN ('active', 'proposed', 'closed')),
  CONSTRAINT ck_projects_nome_nao_vazio CHECK (length(btrim(name)) > 0)
);

-- Tenant-first, e já na ordem do seletor: o toggle do Planner filtra por status e
-- a lista sai por nome. O índice serve os dois passos da mesma consulta.
CREATE INDEX ix_projects_tenant_status ON projects (tenant_id, status, name);

-- ------------------------------------------------------------------- fases ----

-- fonte: OFBiz applications/datamodel/entitydef/workeffort-entitymodel.xml — WorkEffort (Apache-2.0)
-- tomado: a faixa tem data própria, independente do que as barras dentro dela ocupam
-- divergido: UM par de datas, não dois — OFBiz separa `estimatedStartDate` de `actualStartDate`, e o contrato só carrega um `startsOn`/`endsOn`
CREATE TABLE plan_phases (
  tenant_id   uuid         NOT NULL,
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  project_id  uuid         NOT NULL,
  name        varchar(120) NOT NULL,
  -- `date` e não `timestamptz`: o contrato declara `format: date`, e faixa de
  -- gantt é dia de calendário. Guardada como instante, a barra andaria um dia
  -- para quem abrisse a tela noutro fuso.
  --
  -- NOT NULL porque `PlanPhaseDto` as declara obrigatórias: faixa sem começo nem
  -- fim não tem onde ser desenhada, e `null` viraria uma barra de largura
  -- indefinida que a tela teria de inventar.
  starts_on   date         NOT NULL,
  ends_on     date         NOT NULL,
  -- Ordem de exibição das faixas. `sort` e não `order`: a segunda é palavra
  -- reservada do SQL e obrigaria aspas em toda consulta.
  sort        integer      NOT NULL DEFAULT 0,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_plan_phases PRIMARY KEY (tenant_id, id),
  -- COMPOSTA. Sem `tenant_id` na FK, a fase da empresa A penderia do projeto da
  -- B — e o RLS não pega isso, porque ele filtra LINHA e não valida referência.
  -- Apagar o projeto leva as fases junto: faixa sem projeto não é nada.
  CONSTRAINT fk_plan_phases_project
    FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT ck_plan_phases_nome_nao_vazio CHECK (length(btrim(name)) > 0),
  -- Fim antes do começo não é faixa: é engano de carga que a tela desenharia
  -- como barra de largura negativa.
  CONSTRAINT ck_plan_phases_periodo CHECK (ends_on >= starts_on)
);

CREATE INDEX ix_plan_phases_tenant_project ON plan_phases (tenant_id, project_id, sort, starts_on);

-- ------------------------------------------------------------------ barras ----

-- fonte: OFBiz applications/datamodel/entitydef/workeffort-entitymodel.xml — WorkEffort (Apache-2.0)
-- tomado: `percentComplete` como coluna do próprio esforço — progresso não é tabela de apontamento
-- divergido: `kind` como CHECK de três valores em vez de `workEffortTypeId` apontando para WorkEffortType — o contrato fecha o conjunto, e lookup aberto deixaria a tela sem saber que pill desenhar
CREATE TABLE plan_items (
  tenant_id         uuid         NOT NULL,
  id                uuid         NOT NULL DEFAULT gen_random_uuid(),
  phase_id          uuid         NOT NULL,
  label             varchar(160) NOT NULL,
  -- O que a barra É, e é ele que dá o rótulo da pill. Conjunto fechado do
  -- `PlanItemDto`. Repare que **não** há FK para `tasks` nem para pedido: o
  -- contrato manda um rótulo, não um vínculo, e criar a FK agora inventaria uma
  -- relação que nenhuma rota deste corte sabe preencher nem devolver.
  kind              varchar(20)  NOT NULL,
  starts_on         date         NOT NULL,
  ends_on           date         NOT NULL,
  -- 0 a 100 INTEIRO, e a escala é diferente da de `crm_stages.probability` (que
  -- tem quatro casas implícitas) de propósito: o `PlanItemDto` diz "0 a 100", e
  -- traduzir escala entre o banco e o DTO é onde o número aparece dividido por
  -- 10000 numa tela e certo na outra. Progresso também não é dinheiro — o
  -- contrato faz questão de dizer que a tela não o pinta de verde.
  progress_percent  integer      NOT NULL DEFAULT 0,
  sort              integer      NOT NULL DEFAULT 0,
  created_at        timestamptz  NOT NULL DEFAULT now(),
  updated_at        timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_plan_items PRIMARY KEY (tenant_id, id),
  -- COMPOSTA de novo, no segundo degrau. É ela que impede a barra da empresa A
  -- de morar na faixa da B.
  CONSTRAINT fk_plan_items_phase
    FOREIGN KEY (tenant_id, phase_id) REFERENCES plan_phases (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT ck_plan_items_kind CHECK (kind IN ('task', 'order', 'delivery')),
  CONSTRAINT ck_plan_items_label_nao_vazio CHECK (length(btrim(label)) > 0),
  CONSTRAINT ck_plan_items_periodo CHECK (ends_on >= starts_on),
  CONSTRAINT ck_plan_items_progresso CHECK (progress_percent BETWEEN 0 AND 100)
);

CREATE INDEX ix_plan_items_tenant_phase ON plan_items (tenant_id, phase_id, sort, starts_on);

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON projects TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON plan_phases TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON plan_items TO cabinet_app;

ALTER TABLE projects    ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects    FORCE  ROW LEVEL SECURITY;
ALTER TABLE plan_phases ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_phases FORCE  ROW LEVEL SECURITY;
ALTER TABLE plan_items  ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_items  FORCE  ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002, 0004,
-- 0007, 0009 e 0010, repetidas e não fatoradas: migração é foto do schema num
-- instante do tempo, e uma função compartilhada faria as anteriores mudarem de
-- significado quando esta mudasse. Quem garante que nenhuma tabela por empresa
-- escapa é o teste que pergunta ao catálogo do Postgres quem tem `tenant_id`.
--
-- `NULLIF` é o que faz negar por OMISSÃO: sem `app.current_tenant` declarado o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast vem depois porque GUC vazio não é uuid.
CREATE POLICY projects_sel ON projects FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY projects_ins ON projects FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY projects_upd ON projects FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY projects_del ON projects FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY plan_phases_sel ON plan_phases FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY plan_phases_ins ON plan_phases FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY plan_phases_upd ON plan_phases FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY plan_phases_del ON plan_phases FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY plan_items_sel ON plan_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY plan_items_ins ON plan_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY plan_items_upd ON plan_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY plan_items_del ON plan_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
