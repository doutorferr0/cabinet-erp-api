-- Fundação: identidade, empresa e o núcleo de catálogo.
--
-- Duas famílias de tabela, e a diferença entre elas é estrutural, não de gosto:
--
--   GLOBAIS (`tenants`, `employees`, `catalog_lookups`) — vivem no schema da
--   organização, valem para todas as empresas dela. Sem `tenant_id`, sem RLS.
--
--   POR EMPRESA (o resto) — nascem com o pacote completo da regra permanente:
--   chave primária composta `(tenant_id, id)`, chave estrangeira composta entre
--   elas, índice com `tenant_id` na frente, e — na migração seguinte — RLS
--   forçado com política negando por omissão.
--
-- A chave composta é a metade da garantia que NÃO depende de estado de runtime:
-- mesmo com o RLS desligado, o banco recusa fisicamente ligar dado de uma empresa
-- a dado de outra. O RLS cuida da outra metade, a da leitura.
--
-- SQL cru de propósito: ORM não modela política de segurança nem chave composta
-- com honestidade, e migração é foto do schema num instante do tempo — se lesse o
-- modelo, mudar o modelo amanhã reescreveria o passado.

-- ---------------------------------------------------------------- globais ----

-- fonte: propria — CNPJ = tenant, os 2 níveis de tenancy do core @arquitetura
-- tomado: nenhum
-- divergido: do Softlux, onde empresa é a coluna `Emp_codigo` sem fronteira própria
CREATE TABLE tenants (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code         varchar(20) NOT NULL UNIQUE,
  name         varchar(160) NOT NULL,
  -- 14 posições, sem máscara, alfanumérico (regra da Receita desde 31/07/2026).
  cnpj         varchar(14),
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- fonte: propria — ADR-012, identidade de pessoa por ORGANIZAÇÃO
-- tomado: nenhum
-- divergido: biblioteca de auth pronta: quer ser dona do modelo de usuário (ADR-008)
CREATE TABLE employees (
  id                    uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- E-mail é GLOBAL na organização: a pessoa é uma só, o vínculo com empresa é
  -- que é plural (`employee_company`). Login não escolhe empresa.
  email                 varchar(160) NOT NULL,
  name                  varchar(160) NOT NULL,
  password_hash         varchar(255) NOT NULL,
  must_change_password  boolean      NOT NULL DEFAULT false,
  active                boolean      NOT NULL DEFAULT true,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now()
);

-- Índice FUNCIONAL, não `UNIQUE (email)`. A busca do login normaliza a caixa, e
-- um único sobre a coluna crua deixaria `Joao@x.com` e `joao@x.com` coexistirem —
-- duas contas para a mesma pessoa, com a de cima escondendo a de baixo. Ele é
-- também o índice que a consulta de login usa: sem ele, `lower(email)` força
-- varredura sequencial (medido no repo de referência).
CREATE UNIQUE INDEX uq_employees_email_lower ON employees (lower(email));

-- fonte: propria — ADR-011 opção B, confirmada pelos 19 combos das telas do legado
-- tomado: nenhum
-- divergido: uma tabela por domínio de lookup — seriam 19 tabelas quase idênticas
CREATE TABLE catalog_lookups (
  id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        varchar(40)  NOT NULL,
  code        varchar(30)  NOT NULL,
  name        varchar(160) NOT NULL,
  sort_order  integer      NOT NULL DEFAULT 0,
  active      boolean      NOT NULL DEFAULT true,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT uq_catalog_lookups_kind_code UNIQUE (kind, code)
);

-- ------------------------------------------------------------ por empresa ----

-- Vínculo da pessoa com a empresa, e o papel dela LÁ. Papel é por empresa, nunca
-- global — a mesma pessoa é `operator` numa e `viewer` noutra.
-- fonte: propria — ADR-006, papel POR EMPRESA
-- tomado: nenhum
-- divergido: papel global (o que Frappe/ERPNext fazem, e um dos motivos de terem caído)
CREATE TABLE employee_company (
  tenant_id    uuid        NOT NULL REFERENCES tenants (id),
  employee_id  uuid        NOT NULL REFERENCES employees (id),
  role         varchar(30) NOT NULL,
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_employee_company PRIMARY KEY (tenant_id, employee_id)
);

-- fonte: propria — telas do legado (topicos/transcricaosoftlux.md), mestre da organização
-- tomado: nenhum
-- divergido: OFBiz Product/ProductFeature NÃO foi lido aqui — revisar quando o catálogo crescer
CREATE TABLE products (
  tenant_id        uuid          NOT NULL REFERENCES tenants (id),
  id               uuid          NOT NULL DEFAULT gen_random_uuid(),
  code             varchar(30)   NOT NULL,
  description      varchar(200)  NOT NULL,
  active           boolean       NOT NULL DEFAULT true,
  -- Os TRÊS códigos que a operação usa; unificar quebraria a busca de quem
  -- decorou o outro (`ProductDto` do contrato, campos `specialCode`/`shortCode`).
  special_code     varchar(30),
  short_code       varchar(30),
  -- Quantidade tem 3 casas em todo o sistema. `numeric`, nunca float.
  unit_in          varchar(20),
  unit_in_qty      numeric(18, 3),
  unit_out         varchar(20),
  unit_out_qty     numeric(18, 3),
  product_type_id  uuid          REFERENCES catalog_lookups (id),
  brand_id         uuid          REFERENCES catalog_lookups (id),
  factory_id       uuid          REFERENCES catalog_lookups (id),
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT pk_products PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_products_tenant_code UNIQUE (tenant_id, code)
);

-- Variante = acabamento × tamanho. É nela que preço e estoque penduram.
-- fonte: propria — telas do legado: variante = acabamento × tamanho
-- tomado: nenhum
-- divergido: preço e estoque no produto; o legado prova que vivem na variante
CREATE TABLE product_variants (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  product_id  uuid         NOT NULL,
  finish      varchar(60)  NOT NULL,
  size        varchar(60)  NOT NULL,
  active      boolean      NOT NULL DEFAULT true,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_product_variants PRIMARY KEY (tenant_id, id),
  -- COMPOSTA. Uma FK só em `product_id` deixaria a variante da empresa A apontar
  -- para o produto da empresa B — e nenhum RLS pega isso, porque o RLS filtra
  -- linha, não valida referência.
  CONSTRAINT fk_product_variants_product
    FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT uq_product_variants_tenant_product_finish_size
    UNIQUE (tenant_id, product_id, finish, size)
);

CREATE INDEX ix_product_variants_tenant_product ON product_variants (tenant_id, product_id);

-- Preço, estoque e mínimo da variante NAQUELA empresa.
-- fonte: propria — preço, estoque e mínimo da variante naquela empresa
-- tomado: nenhum
-- divergido: preço com vigência ainda NÃO está aqui (decisão: vigência é linha, não coluna) — dívida conhecida
CREATE TABLE product_tenant (
  tenant_id    uuid           NOT NULL REFERENCES tenants (id),
  variant_id   uuid           NOT NULL,
  -- Dinheiro em CENTAVOS, inteiro. Float em dinheiro é veto do projeto.
  price_cents  bigint,
  stock_qty    numeric(18, 3) NOT NULL DEFAULT 0,
  min_stock    numeric(18, 3) NOT NULL DEFAULT 0,
  created_at   timestamptz    NOT NULL DEFAULT now(),
  updated_at   timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_product_tenant PRIMARY KEY (tenant_id, variant_id),
  CONSTRAINT fk_product_tenant_variant
    FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT ck_product_tenant_price_nao_negativo CHECK (price_cents IS NULL OR price_cents >= 0)
);

-- Append-only. A garantia não é do código: é o `GRANT` da migração seguinte, que
-- dá SELECT e INSERT ao papel de runtime e não dá UPDATE nem DELETE.
-- fonte: propria — append-only garantido por GRANT, não por código
-- tomado: nenhum
-- divergido: supa_audit (Apache-2.0, trigger genérico) está catalogado e não foi usado — avaliar antes do módulo Auditoria
CREATE TABLE audit_log (
  tenant_id    uuid        NOT NULL REFERENCES tenants (id),
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  at           timestamptz NOT NULL DEFAULT now(),
  employee_id  uuid        REFERENCES employees (id),
  table_name   varchar(63) NOT NULL,
  row_id       uuid,
  action       varchar(20) NOT NULL,
  payload      jsonb,
  CONSTRAINT pk_audit_log PRIMARY KEY (tenant_id, id)
);

CREATE INDEX ix_audit_log_tenant_at ON audit_log (tenant_id, at DESC);
