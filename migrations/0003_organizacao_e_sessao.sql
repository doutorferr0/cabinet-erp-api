-- Organização, sessão e o que o contrato de `/auth/*` exige.
--
-- Três coisas que a fundação não tinha e a borda HTTP precisa:
--
--   `organizations` — o nível 1 do isolamento. Hoje é UMA linha, porque a decisão
--   registrada é "organização única por ora" e schema-por-organização está
--   adiado conscientemente. A tabela existe assim mesmo: o contrato manda
--   `organizationId` em `SessaoAtual`, e resolver isso com uma constante no
--   código transformaria a promoção futura em reescrita. O ponto único que
--   resolve a organização é `src/core/tenancy/organizacao.ts`.
--
--   `tenants.features` — recursos CONTRATADOS pela empresa (`VinculoDeEmpresa`
--   do contrato). Não é permissão do usuário: isso é `role`, e mora no vínculo.
--
--   `sessions` — a sessão é server-side por cookie opaco (ADR-010, sem JWT). Ela
--   mora no Postgres e não em memória de processo: `MemoryStore` perderia toda
--   sessão a cada restart e não sobreviveria a uma segunda instância. Não tem
--   `tenant_id` de propósito — uma sessão ATRAVESSA as empresas do vínculo, e a
--   empresa ativa é um campo dentro dela.

-- --------------------------------------------------------------- organização ----

-- fonte: propria — nível 1 do isolamento (core @arquitetura)
-- tomado: nenhum
-- divergido: decidido em 2026-08-17 que o nível 1 vira BANCO dedicado; esta tabela migra para o banco de controle
CREATE TABLE organizations (
  id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  code        varchar(20)  NOT NULL UNIQUE,
  name        varchar(160) NOT NULL,
  created_at  timestamptz  NOT NULL DEFAULT now()
);

-- A organização única. Id fixo porque é infraestrutura, não dado de negócio:
-- precisa ser o mesmo em toda instalação enquanto o nível 1 estiver adiado.
INSERT INTO organizations (id, code, name)
VALUES ('0197c1a0-0000-7000-8000-000000000001', 'PADRAO', 'Organização padrão');

ALTER TABLE tenants ADD COLUMN organization_id uuid REFERENCES organizations (id);
UPDATE tenants SET organization_id = '0197c1a0-0000-7000-8000-000000000001';
ALTER TABLE tenants ALTER COLUMN organization_id SET NOT NULL;

CREATE INDEX ix_tenants_organization ON tenants (organization_id);

-- Conjunto FECHADO. O contrato diz que valor fora dele é ignorado pelo cliente;
-- aqui ele nem entra — melhor recusar na escrita do que servir lixo que a tela
-- descarta em silêncio.
ALTER TABLE tenants ADD COLUMN features text[] NOT NULL DEFAULT '{}';
ALTER TABLE tenants ADD CONSTRAINT ck_tenants_features
  CHECK (features <@ ARRAY['suppliers', 'professionals', 'employees']::text[]);

-- ------------------------------------------------------------------- sessão ----

-- fonte: propria — sessão no Postgres com store próprio de ~40 linhas
-- tomado: nenhum
-- divergido: connect-pg-simple: cria tabela por fora do migrador com sha256
CREATE TABLE sessions (
  sid         text        PRIMARY KEY,
  dados       jsonb       NOT NULL,
  expira_em   timestamptz NOT NULL,
  criada_em   timestamptz NOT NULL DEFAULT now(),
  tocada_em   timestamptz NOT NULL DEFAULT now()
);

-- Sessão vencida some na primeira leitura que a encontrar (ver `sessao.ts`);
-- este índice é para a varredura periódica, que apaga em lote.
CREATE INDEX ix_sessions_expira_em ON sessions (expira_em);

-- ------------------------------------------------------------------ grants ----

GRANT SELECT ON organizations TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO cabinet_app;

-- `/health/db` responde `pendingMigrations`, e quem responde é a aplicação —
-- com a URL de RUNTIME, não com a do dono. Sem este GRANT a prova de prontidão
-- exigiria credencial de migração viva no processo que serve request.
GRANT SELECT ON schema_migrations TO cabinet_app;
