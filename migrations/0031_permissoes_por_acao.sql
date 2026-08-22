-- Permissão por AÇÃO — o papel deixa de ser um degrau e vira um conjunto.
--
-- Decisão do user em 2026-08-22 (issue #84). Até aqui, poder era um número:
-- `viewer` < `operator-sales` < `operator-full` < `admin` < `owner`, e a borda
-- comparava. A escala linear só é honesta enquanto a matriz for ANINHADA — tudo
-- que o menor escreve, o maior também —, e a primeira regra que quebrasse esse
-- aninhamento (um papel que pode X e não Y, enquanto outro pode Y e não X) faria
-- a comparação continuar respondendo, respondendo errado, e sem nada reprovar.
-- O `papeis.ts` já dizia isso em comentário; a issue #84 é o dia.
--
-- A partir daqui:
--
--   `org_roles`             — o PAPEL. Criado pelo admin da organização, quantos
--                             ele quiser ("Financeiro", "Vendedor externo").
--   `org_role_permissions`  — as AÇÕES daquele papel. Uma linha por checkbox.
--
-- ## Por que estas duas tabelas NÃO têm `tenant_id`
--
-- Porque o papel é da ORGANIZAÇÃO, e o banco já é por organização (ADR do nível
-- 1). É a mesma camada de `employees`, `catalog_lookups` e `partners`: cadastro
-- que o grupo inteiro compartilha. Sem `tenant_id`, portanto sem RLS, sem
-- políticas e sem entrada em `src/core/tenancy/tabelas.ts` — e o teste de
-- isolamento, que DESCOBRE a lista no catálogo do Postgres, continua batendo
-- porque não há coluna de empresa para ele achar.
--
-- **A atribuição continua POR EMPRESA, e é isso que importa.** Quem recebe o
-- papel é `employee_company`, que tem `tenant_id` e RLS desde a `0002`. A mesma
-- pessoa segue sendo `Visualizador` numa empresa e `Administrador` em outra —
-- o que passa a ser compartilhado é a DEFINIÇÃO do papel, não a atribuição dele.
-- Definir "Financeiro" uma vez e usá-lo em cinco empresas é o desenho; definir
-- cinco "Financeiro" que divergem na primeira edição seria o defeito.
--
-- ## Compat: nenhuma linha de vínculo é reescrita
--
-- Os cinco papéis de hoje entram como papel de banco com `slug` IGUAL ao texto
-- que `employee_company.role` já guarda. Vínculo antigo continua apontando para
-- 'viewer' e passa a resolver pelas permissões do template 'viewer'. O
-- comportamento observável não muda para nenhum dos cinco — é o que
-- `tests/permissoes.test.ts` mede, caso a caso, contra a matriz antiga
-- congelada.
--
-- Uma diferença EXISTE e é decisão do user, não acidente: `admin` passa a ser
-- "acesso completo", incluindo as famílias que a escala reservava a `owner`
-- (`/api/projects`, `/api/dashboard`). Nenhuma delas tem escrita no contrato de
-- hoje, então não há caminho HTTP em que isso seja observável agora. `owner`
-- continua acima de `admin` no que a issue diz que ele é: dono da organização,
-- não removível — e isso é regra de CRUD (fase 3), não de permissão.

-- --------------------------------------------------------------- os papéis ---

-- fonte: OFBiz framework/security/entitydef/entitymodel.xml — SecurityGroup/SecurityGroupPermission/SecurityPermission (Apache-2.0)
-- tomado: permissão é LINHA numa tabela de ligação, não coluna/flag no papel — papel novo não altera schema, e conceder/revogar é INSERT/DELETE
-- divergido: `SecurityPermission` lá é TABELA (permissão criada em runtime); aqui o catálogo é FIXO no código (`src/core/auth/permissoes.ts`), porque permissão sem código que a exija é checkbox que não faz nada — e a vigência `fromDate`/`thruDate` da ligação fica de fora: permissão com data exigiria a borda perguntar "quando", e ninguém pediu papel que expira
CREATE TABLE org_roles (
  id           uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- A CHAVE humana, e o ponto inteiro da compat: para os cinco de hoje ela é
  -- exatamente o texto que `employee_company.role` já guarda. É por ela que a FK
  -- lá embaixo liga vínculo e papel, e não pelo `id` — trocar a coluna `role`
  -- por uuid reescreveria toda linha de vínculo existente numa migração que não
  -- precisa reescrever nenhuma.
  slug         varchar(50)  NOT NULL,
  -- Como o papel aparece na tela. Editável para os `factory`, e é por isso que
  -- ele não é derivado do `slug`: renomear "Vendedor" para "Consultor" não pode
  -- mudar a chave que os vínculos apontam.
  name         varchar(80)  NOT NULL,
  description  varchar(300),
  -- `system`  — `owner` e `admin`. Fixos, não editáveis, não removíveis.
  -- `factory` — template de fábrica: ponto de partida, editável e clonável.
  -- `custom`  — criado pelo admin. Nenhum nasce aqui; o CRUD é a fase 3.
  kind         varchar(10)  NOT NULL,
  -- Alcança TODA permissão do catálogo, inclusive as que ainda não existem.
  -- Só `system`. Listar as permissões do admin uma a uma faria toda permissão
  -- nova nascer fora do alcance dele, até alguém lembrar de escrever a migração
  -- que a concede — e o defeito apareceria como "o administrador não consegue
  -- mexer na tela nova".
  grants_all   boolean      NOT NULL DEFAULT false,
  created_at   timestamptz  NOT NULL DEFAULT now(),
  updated_at   timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT uq_org_roles_slug UNIQUE (slug),
  CONSTRAINT ck_org_roles_kind CHECK (kind IN ('system', 'factory', 'custom')),
  -- Acesso completo é atributo de papel de SISTEMA. Um `custom` com
  -- `grants_all` seria um admin criado por checkbox, contornando em silêncio a
  -- única coisa que o desenho fecha.
  CONSTRAINT ck_org_roles_grants_all_so_sistema
    CHECK (NOT grants_all OR kind = 'system'),
  CONSTRAINT ck_org_roles_slug_nao_vazio CHECK (length(btrim(slug)) > 0),
  CONSTRAINT ck_org_roles_name_nao_vazio CHECK (length(btrim(name)) > 0)
);

-- fonte: propria — ligação papel×ação do desenho aprovado pelo user em 2026-08-22 (issue #84), sobre o catálogo fixo de `src/core/auth/permissoes.ts`
-- tomado: nenhum
-- divergido: sem CHECK com a lista de permissões — o catálogo mora no código e cresce a cada rota nova; um CHECK aqui seria a segunda cópia da lista, e a cópia que a migração congela envelhece calada. Quem cruza banco e catálogo é `tests/permissoes.test.ts`, que reprova a linha órfã
CREATE TABLE org_role_permissions (
  role_id     uuid         NOT NULL REFERENCES org_roles (id) ON DELETE CASCADE,
  -- O nome da AÇÃO, exatamente como o catálogo do código a escreve
  -- (`produtos:editar`, `estoque:movimentar`). Texto e não FK para uma tabela de
  -- permissões: a lista é do código, e uma tabela dela viraria dois lugares para
  -- acrescentar a mesma permissão, com uma migração obrigatória entre eles.
  permission  varchar(60)  NOT NULL,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  -- Conceder duas vezes a mesma ação não é dois poderes.
  CONSTRAINT pk_org_role_permissions PRIMARY KEY (role_id, permission),
  CONSTRAINT ck_org_role_permissions_formato
    CHECK (permission ~ '^[a-z]+:[a-z]+$')
);

-- `ON DELETE CASCADE` acima já resolve a remoção do papel. Este índice serve a
-- consulta que a BORDA faz em todo request de escrita: papel do vínculo → ações.
-- A PK já começa por `role_id`, então ele seria redundante — e por isso não está
-- aqui. A ausência é medida, não esquecimento.

-- ------------------------------------------------------------------ grants ---

-- Só SELECT, e a diferença importa: a borda LÊ estas duas tabelas em todo pedido
-- de escrita, e ninguém as escreve — o CRUD de papéis é a fase 3 e depende do
-- contrato web#292. Dar DML agora seria conceder a um papel de runtime o poder
-- de reescrever a própria autorização, meses antes de existir código que o use.
-- É o mesmo desenho de `organizations` na `0003`. O `GRANT` que falta entra na
-- migração que trouxer as rotas.
GRANT SELECT ON org_roles TO cabinet_app;
GRANT SELECT ON org_role_permissions TO cabinet_app;

-- ------------------------------------------------- os cinco, como templates ---

-- Cópia em SQL do que `src/core/auth/permissoes.ts` afirma. As duas existem de
-- propósito — migração é foto do schema num instante do tempo, e uma que lesse o
-- código faria mudar o código amanhã reescrever o passado. Quem cruza as duas é
-- `tests/permissoes.test.ts`, contra banco recém-migrado.
INSERT INTO org_roles (slug, name, description, kind, grants_all) VALUES
  ('owner',          'Proprietário',       'Dono da organização. Acesso completo, não removível.', 'system',  true),
  ('admin',          'Administrador',      'Acesso completo. Cria usuários e papéis.',             'system',  true),
  ('operator-full',  'Operação completa',  'Vende e mantém o cadastro-mestre do grupo.',           'factory', false),
  ('operator-sales', 'Vendedor',           'Atende, orça e vende. Não mexe no cadastro do grupo.', 'factory', false),
  ('viewer',         'Visualizador',       'Só leitura. Enxerga tudo da empresa, não escreve.',    'factory', false);

-- `owner` e `admin` não aparecem aqui: `grants_all` os cobre, e listá-los seria
-- a lista que envelhece na próxima permissão.
--
-- `viewer` também não aparece — e essa ausência É o papel. Nenhuma linha, nenhum
-- poder de escrita; a leitura nunca passou por permissão nenhuma.
INSERT INTO org_role_permissions (role_id, permission)
SELECT r.id, p.permission
  FROM org_roles r
  JOIN (VALUES
          ('operator-sales', 'parceiros:editar'),
          ('operator-sales', 'obras:editar'),
          ('operator-sales', 'orcamento:editar'),
          ('operator-sales', 'pedidos:editar'),
          ('operator-sales', 'crm:editar'),
          ('operator-sales', 'tarefas:editar'),
          ('operator-sales', 'atividades:editar'),
          ('operator-full',  'parceiros:editar'),
          ('operator-full',  'obras:editar'),
          ('operator-full',  'orcamento:editar'),
          ('operator-full',  'pedidos:editar'),
          ('operator-full',  'crm:editar'),
          ('operator-full',  'tarefas:editar'),
          ('operator-full',  'atividades:editar'),
          ('operator-full',  'produtos:editar'),
          ('operator-full',  'estoque:movimentar'),
          ('operator-full',  'lookups:gerenciar')
       ) AS p (slug, permission) ON p.slug = r.slug;

-- ------------------------------------------- o vínculo aponta para o papel ---

-- O CHECK da `0014` sai, e a FK entra no lugar dele. Não é afrouxamento: o CHECK
-- garantia menos. Ele conhecia cinco textos escritos à mão numa migração de
-- 2026-08-18 e não sabia nada sobre `org_roles`, então um papel criado pelo
-- admin (fase 3) seria recusado pelo banco enquanto um `org_roles` apagado
-- deixaria vínculos apontando para o nada — as duas falhas na mesma coluna, em
-- direções opostas.
--
-- A FK fecha as duas: só entra `role` que existe em `org_roles`, e papel
-- referenciado por vínculo não pode ser apagado (sem `ON DELETE`, a remoção é
-- RECUSADA — nunca convertida em nulo silencioso, que é o desenho de
-- `works.customer_id` na `0027`).
--
-- Ordem obrigatória: os cinco papéis foram semeados ACIMA. Invertida, a FK
-- reprovaria contra todo vínculo já existente e a migração pararia no meio.
ALTER TABLE employee_company DROP CONSTRAINT ck_employee_company_role;

ALTER TABLE employee_company ADD CONSTRAINT fk_employee_company_role
  FOREIGN KEY (role) REFERENCES org_roles (slug);

-- A FK precisa de índice do lado que APONTA para que apagar/renomear um papel
-- não vare `employee_company` inteira procurando referências. A PK da tabela é
-- `(tenant_id, employee_id)` e não ajuda nesta pergunta.
CREATE INDEX ix_employee_company_role ON employee_company (role);
