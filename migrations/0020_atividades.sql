-- A atividade POLIMÓRFICA — a linha do painel Atividades.
--
-- UM recurso serve oportunidade, parceiro, orçamento e pedido de compra, e a
-- razão está escrita no contrato: atividade dentro de cada módulo seria a mesma
-- coisa escrita quatro vezes, e a primeira tela a perguntar "o que me espera
-- hoje" teria de somar quatro listagens. O preço da forma é conhecido e aceito
-- pelo próprio contrato: **não há FK para o alvo** — `entity_type` é um conjunto
-- fechado com CHECK, e `entity_id` só identifica alguma coisa junto com ele.
-- Quem recusa alvo inexistente é o handler, antes de gravar (404).
--
-- Por EMPRESA, com o pacote completo: PK com `tenant_id` na frente, `ENABLE` +
-- `FORCE`, as quatro políticas negando por omissão, `GRANT` ao `cabinet_app`,
-- índice tenant-first e caso próprio na bateria.
--
-- ## O que esta tabela NÃO tem, e por quê
--
-- **Sem DELETE lógico nem coluna `active`.** O contrato não tem operação de
-- remoção e diz por quê: atividade agendada por engano se corrige alterando ou
-- concluindo, e o que foi agendado é parte do histórico que a análise lê.
--
-- **`done_at` não se apaga.** Não existe caminho de "desconcluir": atividade
-- concluída é registro do que aconteceu — o que se refaz é uma atividade nova.

-- fonte: propria — contrato (`ActivityDto`/`ActivityWriteRequest`), painel Atividades
-- tomado: nenhum
-- divergido: do padrão relacional — o alvo é polimórfico e SEM FK, por decisão explícita do contrato
CREATE TABLE activities (
  tenant_id             uuid         NOT NULL REFERENCES tenants (id),
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- A TABELA do registro dono. Conjunto fechado no contrato (`enum`), e é ele
  -- — não uma FK — que torna `entity_id` interpretável.
  entity_type           varchar(20)  NOT NULL,
  entity_id             uuid         NOT NULL,
  -- O que a atividade É (ícone e rótulo no painel). Conjunto fechado no
  -- contrato; cresce por PR lá, junto com este CHECK.
  kind                  varchar(10)  NOT NULL,
  title                 varchar(200) NOT NULL,
  -- Prazo é DATA sem hora (`format: date` no contrato). `timestamptz` faria
  -- "vence dia 20" virar dia 19 para quem lê em fuso negativo.
  due_date              date,
  -- Responsável é `employees`, cadastro da ORGANIZAÇÃO: FK simples, como
  -- `salesperson_id` da 0007. Quem confere o VÍNCULO com esta empresa é o
  -- handler, contra `employee_company` recortado pela política.
  assignee_employee_id  uuid         REFERENCES employees (id),
  -- Carimbado pelo SERVIDOR em `POST /api/activities/{id}/done`. Nulo = ainda
  -- pendente. Não entra no corpo de escrita: o relógio do cliente não carimba
  -- histórico.
  done_at               timestamptz,
  notes                 text,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_activities PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_activities_entity_type
    CHECK (entity_type IN ('opportunity', 'partner', 'quote', 'purchaseOrder')),
  CONSTRAINT ck_activities_kind CHECK (kind IN ('call', 'meeting', 'email', 'task')),
  CONSTRAINT ck_activities_title_nao_vazio CHECK (length(btrim(title)) > 0)
);

-- O recorte de um registro é o PAR (`entity_type`, `entity_id`) — é por ele que
-- a ficha de um parceiro ou de um orçamento pede "as minhas atividades".
CREATE INDEX ix_activities_alvo ON activities (tenant_id, entity_type, entity_id);

-- `q` procura no título ignorando caixa e acento — a mesma `sem_acento` da 0004.
CREATE INDEX ix_activities_titulo ON activities (tenant_id, sem_acento(title));

-- A ordem do painel: pendentes por prazo crescente, sem prazo por último.
CREATE INDEX ix_activities_painel ON activities (tenant_id, due_date) WHERE done_at IS NULL;

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON activities TO cabinet_app;

ALTER TABLE activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE activities FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002, 0004,
-- 0007 e 0009, repetidas e não fatoradas: migração é foto do schema num instante
-- do tempo, e uma função compartilhada faria as anteriores mudarem de significado
-- quando esta mudasse. Quem garante que nenhuma tabela por empresa escapa é o
-- teste que pergunta ao catálogo do Postgres quem tem `tenant_id`.
--
-- Negar por OMISSÃO é o ponto do `NULLIF`: sem `app.current_tenant` declarado o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast vem depois do NULLIF porque GUC vazio não é uuid.
CREATE POLICY activities_sel ON activities FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY activities_ins ON activities FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY activities_upd ON activities FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY activities_del ON activities FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
