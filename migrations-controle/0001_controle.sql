-- O BANCO DE CONTROLE — nível 1 do isolamento, agora físico.
--
-- Até aqui a organização era uma LINHA (`organizations`, uma só, id fixo) dentro
-- do mesmo banco de todo mundo, e a `0003` já registrava a dívida: "decidido em
-- 2026-08-17 que o nível 1 vira BANCO dedicado; esta tabela migra para o banco de
-- controle". Este arquivo é essa migração.
--
-- ## O que muda de natureza, e não só de lugar
--
-- O recorte entre EMPRESAS (nível 2) continua sendo do Postgres: RLS, `FORCE`,
-- política por `app.current_tenant`. Vale mesmo quando o código erra.
--
-- O recorte entre ORGANIZAÇÕES passa a ser da CONEXÃO: cada uma tem o seu banco,
-- e o que decide qual banco é `org_databases`. Isso troca uma trava do servidor
-- por uma trava da aplicação, e a troca só é honesta se o servidor recusar o
-- roteamento errado em vez de servi-lo. Daí duas coisas que não são decoração:
--
--   1. **Papel de Postgres POR ORGANIZAÇÃO.** O usuário da org A não tem
--      `CONNECT` no banco da org B. Roteador errado vira erro de conexão, não
--      leitura alheia — é o que `tests/isolamento-de-organizacao.test.ts` prova
--      abrindo conexão de verdade e esperando recusa.
--   2. **Confirmação do outro lado.** O banco do produto guarda a SUA
--      `organizations` com uma linha só; o roteador compara o id de lá com o id
--      que pediu, e falha alto quando diferem (`src/core/tenancy/roteador.ts`).
--      Sem isso, um DSN trocado nesta tabela serviria dado da org errada com
--      cara de dado certo.
--
-- ## Senha NÃO mora aqui
--
-- `org_databases` guarda host, porta, base e usuário — e o NOME da variável de
-- ambiente que tem a senha, nunca a senha. Um `SELECT` nesta tabela é rotina de
-- operação (listar clientes, conferir para onde aponta cada um); se a senha
-- estivesse na linha, toda rotina dessas viraria vazamento de credencial de
-- banco. É a mesma regra que `src/core/db/runtime.ts` já aplica: segredo entra
-- por ambiente, não por arquivo nem por linha versionada.

-- ------------------------------------------------------------ organização ----

-- fonte: propria — nível 1 do isolamento (core @arquitetura), promovido a banco
-- tomado: a forma da tabela vem da `migrations/0003_organizacao_e_sessao.sql`
-- divergido: lá era uma linha num banco compartilhado; aqui é o registro do grupo
CREATE TABLE organizations (
  id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  code        varchar(20)  NOT NULL UNIQUE,
  name        varchar(160) NOT NULL,
  active      boolean      NOT NULL DEFAULT true,
  created_at  timestamptz  NOT NULL DEFAULT now()
);

-- fonte: propria — o registry organização → banco, que é o roteamento inteiro
-- tomado: nenhum
-- divergido: DSN inteiro numa coluna: a senha viajaria junto em todo SELECT
CREATE TABLE org_databases (
  organization_id uuid        PRIMARY KEY REFERENCES organizations (id),
  host            text        NOT NULL,
  port            integer     NOT NULL DEFAULT 5432,
  database        text        NOT NULL,
  -- O usuário de RUNTIME: o que serve request, sem `BYPASSRLS`, e cujo `CONNECT`
  -- vale só neste banco. É a trava 1 do roteador (ver `roteador.ts`).
  username        text        NOT NULL,
  -- O NOME da variável de ambiente, não o valor. O `CHECK` recusa o dia em que
  -- alguém colar a senha aqui achando que o campo é o DSN.
  password_env    text        NOT NULL,
  -- O usuário DONO do schema, usado só para migrar e semear. Fica no registry
  -- pelo mesmo motivo que o de runtime: sem ele, `pnpm migrate` não saberia
  -- alcançar o banco de cada organização, e migrar N clientes viraria uma lista
  -- de DSNs mantida à mão fora do sistema. A senha dele também é por NOME.
  owner_username  text        NOT NULL,
  owner_password_env text     NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ck_org_databases_password_env CHECK (password_env ~ '^[A-Z][A-Z0-9_]*$'),
  CONSTRAINT ck_org_databases_owner_password_env
    CHECK (owner_password_env ~ '^[A-Z][A-Z0-9_]*$'),
  -- Runtime e dono NÃO podem ser o mesmo usuário. Se fossem, o processo que
  -- serve request carregaria a credencial que pode `ALTER TABLE` — e desligar a
  -- própria política de RLS. É a mesma separação que `src/core/db/ambiente.ts`
  -- documenta para o par `DATABASE_URL`/`DATABASE_URL_MIGRACAO`, agora por linha.
  CONSTRAINT ck_org_databases_papeis_distintos CHECK (username <> owner_username),
  CONSTRAINT ck_org_databases_port         CHECK (port BETWEEN 1 AND 65535),

  -- Duas organizações apontando para o MESMO banco é precisamente o defeito que
  -- este arquivo existe para impedir. Recusar aqui é mais barato que descobrir
  -- pelo dado de um cliente aparecendo na tela do outro.
  CONSTRAINT uq_org_databases_alvo UNIQUE (host, port, database)
);

-- ------------------------------------------------------------- credencial ----

-- fonte: propria — a metade de `employees` que decide QUEM entra (decisão 2026-08-17/18)
-- tomado: o índice funcional de e-mail veio da `migrations/0001_fundacao.sql`
-- divergido: employees inteiro no controle: quebraria toda FK de pessoa do produto
CREATE TABLE credentials (
  -- **O MESMO id de `employees` no banco do produto.** Não é FK — são bancos
  -- diferentes, e o Postgres não valida referência entre eles. É contrato de
  -- aplicação: o id nasce aqui e é replicado para lá. Sem essa igualdade,
  -- `sessions.dados->>'employeeId'` não casaria com pessoa nenhuma do produto, e
  -- a sessão apontaria para o vazio.
  employee_id          uuid         PRIMARY KEY,
  organization_id      uuid         NOT NULL REFERENCES organizations (id),
  email                varchar(160) NOT NULL,
  password_hash        varchar(255) NOT NULL,
  must_change_password boolean      NOT NULL DEFAULT false,
  active               boolean      NOT NULL DEFAULT true,
  created_at           timestamptz  NOT NULL DEFAULT now(),
  updated_at           timestamptz  NOT NULL DEFAULT now()
);

-- Índice FUNCIONAL, como na `0001`: a busca do login normaliza a caixa, e sem
-- ele `lower(email)` forçaria varredura. A diferença é o ALCANCE — aqui a
-- unicidade é do GRUPO INTEIRO, não de uma organização: o login não escolhe
-- organização, então o e-mail é que tem de dizer qual é.
CREATE UNIQUE INDEX uq_credentials_email_lower ON credentials (lower(email));

CREATE INDEX ix_credentials_organization ON credentials (organization_id);

-- ----------------------------------------------------------------- sessão ----

-- fonte: propria — sessão server-side por cookie opaco (ADR-010, sem JWT)
-- tomado: a forma da tabela vem da `migrations/0003_organizacao_e_sessao.sql`
-- divergido: lá morava no banco do produto; a sessão é quem ESCOLHE esse banco
CREATE TABLE sessions (
  sid         text        PRIMARY KEY,
  dados       jsonb       NOT NULL,
  expira_em   timestamptz NOT NULL,
  criada_em   timestamptz NOT NULL DEFAULT now(),
  tocada_em   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ix_sessions_expira_em ON sessions (expira_em);

-- ----------------------------------------------------------------- grants ----

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_controle') THEN
    -- Papel de GRUPO, sem login e sem senha — quem loga é o usuário que o
    -- provisionamento pendura nele, como `cabinet_app` no banco do produto.
    CREATE ROLE cabinet_controle NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO cabinet_controle;

-- Leitura, e só. O registry é escrito pelo provisionamento (que conecta como
-- dono), nunca pelo processo que serve request: um servidor que pode reescrever
-- `org_databases` é um servidor que pode se reapontar para o banco de outro
-- cliente.
GRANT SELECT ON organizations  TO cabinet_controle;
GRANT SELECT ON org_databases  TO cabinet_controle;

-- `INSERT` e `UPDATE`, e `DELETE` NÃO.
--
-- Os dois primeiros porque o cadastro de colaborador é do PRODUTO: `POST
-- /api/employees` cria a ficha de um lado e a credencial do outro, no mesmo
-- pedido, com o papel de runtime — negar `INSERT` aqui derruba a rota com 500,
-- e foi assim que este `GRANT` foi medido.
--
-- `DELETE` fica de fora pela regra que vale no produto inteiro: cadastro se
-- DESATIVA, não se apaga. Uma credencial removida levaria junto o rastro de quem
-- entrou, e `active = false` já fecha a porta.
GRANT SELECT, INSERT, UPDATE ON credentials TO cabinet_controle;

GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO cabinet_controle;

GRANT SELECT ON schema_migrations TO cabinet_controle;
