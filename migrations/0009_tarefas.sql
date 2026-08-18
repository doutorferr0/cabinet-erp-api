-- Quadro de tarefas e lista "A fazer" — duas tabelas, e a separação é o ponto.
--
-- `tasks` é o CARTÃO do quadro kanban: tem coluna, prioridade, prazo e (um dia)
-- responsáveis. `todos` é o lembrete curto do operador: título e um `check`.
-- O contrato os mantém separados de propósito, e a razão está escrito nele:
-- fundir os dois obrigaria todo lembrete a carregar prioridade, prazo e coluna —
-- três campos nulos por linha, e uma tela que pergunta "em que coluna fica
-- 'ligar para o cliente'?".
--
-- As duas são POR EMPRESA e nascem com o pacote completo: PK com `tenant_id` na
-- frente, `ENABLE` + `FORCE`, as quatro políticas negando por omissão, `GRANT`
-- ao `cabinet_app`, índice tenant-first e caso próprio na bateria.
--
-- ## O que estas tabelas NÃO têm, e por quê
--
-- `TaskDto` publica `assignees[]`, `commentCount` e `attachmentCount`, e **o
-- contrato não tem por onde escrever nenhum dos três**: `TaskWriteRequest` e
-- `TaskPatchRequest` não os aceitam, e não existe operação de comentário ou de
-- anexo. Criar `task_assignees`, `task_comments` e `task_attachments` agora seria
-- fabricar três tabelas que nenhuma rota preenche — código morto com política de
-- RLS por cima. O servidor devolve lista vazia e zero, que é a verdade de hoje, e
-- as tabelas nascem no mesmo passo em que o contrato ganhar a escrita delas.

-- ---------------------------------------------------------------- cartões ----

-- fonte: propria — contrato (`TaskDto`/`TaskWriteRequest`/`TaskPatchRequest`), quadro kanban do Planner
-- tomado: nenhum
-- divergido: do Softlux, que não tem quadro de tarefas — a tela é nova, não migração do legado
CREATE TABLE tasks (
  tenant_id    uuid         NOT NULL REFERENCES tenants (id),
  id           uuid         NOT NULL DEFAULT gen_random_uuid(),
  title        varchar(200) NOT NULL,
  description  text,
  -- A COLUNA do quadro. `CHECK IN` e não tabela de apoio: são quatro valores
  -- fechados no contrato (`enum`), e um vocabulário aberto deixaria a tela
  -- desenhar uma quinta coluna que ninguém pediu.
  status       varchar(10)  NOT NULL DEFAULT 'todo',
  priority     varchar(10)  NOT NULL DEFAULT 'medium',
  -- Prazo é DATA sem hora, como o contrato declara (`format: date`). `timestamptz`
  -- aqui faria "vence dia 20" virar dia 19 para quem lê em fuso negativo.
  due_on       date,
  created_at   timestamptz  NOT NULL DEFAULT now(),
  updated_at   timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_tasks PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_tasks_status CHECK (status IN ('todo', 'doing', 'review', 'done')),
  CONSTRAINT ck_tasks_priority CHECK (priority IN ('high', 'medium', 'low')),
  CONSTRAINT ck_tasks_title_nao_vazio CHECK (length(btrim(title)) > 0)
);

-- Índice tenant-first servindo o agrupamento do quadro: a tela pede as quatro
-- colunas de uma vez, e é por `status` que ela separa.
CREATE INDEX ix_tasks_tenant_status ON tasks (tenant_id, status, created_at DESC);

-- `q` procura no título ignorando caixa e acento — a mesma `sem_acento` da 0004.
CREATE INDEX ix_tasks_titulo ON tasks (tenant_id, sem_acento(title));

-- ------------------------------------------------------------- a fazer -------

-- fonte: propria — contrato (`TodoDto`/`TodoPatchRequest`), lista "A fazer" do Dashboard
-- tomado: nenhum
-- divergido: de `tasks` deste mesmo arquivo — lembrete não carrega prioridade, prazo nem coluna
CREATE TABLE todos (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  title       varchar(200) NOT NULL,
  done        boolean      NOT NULL DEFAULT false,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_todos PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_todos_title_nao_vazio CHECK (length(btrim(title)) > 0)
);

-- A lista sai na ordem em que foi escrita, e o índice é o que a serve.
CREATE INDEX ix_todos_tenant_criacao ON todos (tenant_id, created_at);

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON tasks TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON todos TO cabinet_app;

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE todos ENABLE ROW LEVEL SECURITY;
ALTER TABLE todos FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002, 0004 e
-- 0007, repetidas e não fatoradas: migração é foto do schema num instante do
-- tempo, e uma função compartilhada faria as anteriores mudarem de significado
-- quando esta mudasse. Quem garante que nenhuma tabela por empresa escapa é o
-- teste que pergunta ao catálogo do Postgres quem tem `tenant_id`.
--
-- Negar por OMISSÃO é o ponto do `NULLIF`: sem `app.current_tenant` declarado o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast vem depois do NULLIF porque GUC vazio não é uuid.
CREATE POLICY tasks_sel ON tasks FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY tasks_ins ON tasks FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY tasks_upd ON tasks FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY tasks_del ON tasks FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY todos_sel ON todos FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY todos_ins ON todos FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY todos_upd ON todos FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY todos_del ON todos FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
