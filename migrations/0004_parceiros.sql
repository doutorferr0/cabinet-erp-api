-- Parceiro: UM cadastro, três papéis, DOIS níveis.
--
-- Cliente, Fornecedor e Profissional Externo são três telas do MESMO registro —
-- `is_customer`/`is_supplier`/`is_professional`, e o contrato filtra por `role`.
-- Isso vem do padrão Party/Role (OFBiz, Apache-2.0) e é o que o legado não tem.
--
-- Os dois níveis são a parte que a modelagem exige e que o `PartnerDto` já
-- reflete, campo a campo:
--
--   `partners`        — cadastro da ORGANIZAÇÃO. Razão social, documento, e-mail,
--                       papéis, registro profissional, conta de comissão,
--                       hierarquia. Vale para o grupo inteiro. **Sem `tenant_id`**,
--                       como `employees` e `catalog_lookups`.
--   `partner_tenant`  — VÍNCULO com a empresa. Código, prazo de pagamento e o
--                       `Ativo` que o operador enxerga. Vale só naquela empresa.
--
-- É por isso que o DTO tem dois booleanos de ativo: `active` é o do VÍNCULO (a
-- pergunta do operador é "esta empresa trabalha com este fornecedor?") e
-- `registrationActive` é o do cadastro no grupo. Colapsar os dois num só faria
-- desativar o fornecedor numa empresa apagá-lo da outra.
--
-- E é por isso que existe `POST /api/partners/{id}/link`: o cadastro já existe no
-- grupo, e a empresa que ainda não trabalha com ele ganha o vínculo em vez de um
-- segundo cadastro com o mesmo CNPJ.

-- ------------------------------------------------------- busca sem acento ----

-- A extensão `unaccent` é criada no passo de superusuário
-- (`scripts/preparar-banco.sql`): extensão é objeto do BANCO, e o papel que
-- aplica migração é dono do SCHEMA. Se ela faltar, a criação abaixo falha alto —
-- o corpo de uma função SQL é validado na hora.
--
-- `unaccent` de um argumento é STABLE, não IMMUTABLE — não serve em índice nem em
-- coluna gerada. A forma de dois argumentos, com o dicionário fixado, é
-- IMMUTABLE, e é o que este embrulho oferece.
--
-- Existe porque o contrato diz que `iLike` compara "ignorando caixa e acento":
-- sem isto, procurar `lumin` não acha `Luminária` e o operador conclui que o
-- cadastro sumiu.
-- Tudo qualificado por schema, e `search_path` fixado na própria função: ela é
-- usada em ÍNDICE, e função de índice cujo significado dependa do `search_path`
-- de quem consulta é índice que pode responder errado para uma sessão e certo
-- para outra. `'public.unaccent'::regdictionary` pelo mesmo motivo — sem o
-- schema, o cast resolve pelo caminho de busca da sessão que criou a função.
CREATE FUNCTION sem_acento(texto text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  SET search_path = pg_catalog, public
  AS $$ SELECT lower(public.unaccent('public.unaccent'::regdictionary, texto)) $$;

-- ------------------------------------------ cadastro da organização ----------

-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — Party/PartyRole (Apache-2.0)
-- tomado: um cadastro, N papéis — o mesmo CNPJ é cliente e fornecedor ao mesmo tempo
-- divergido: papel como flag (`is_customer`/`is_supplier`/`is_professional`) em vez de linha em PartyRole: são três papéis fixos do contrato, não vocabulário aberto
CREATE TABLE partners (
  id                     uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- CNPJ (14) ou CPF (11), SEM máscara. Quem tira a pontuação do que o operador
  -- digitou é o front, na saída — o dado guardado é só dígito.
  document               varchar(20),
  legal_name             varchar(160) NOT NULL,
  trade_name             varchar(160),
  email                  varchar(160),
  is_customer            boolean      NOT NULL DEFAULT false,
  is_supplier            boolean      NOT NULL DEFAULT false,
  is_professional        boolean      NOT NULL DEFAULT false,
  -- Registro Profissional (CREA/CAU/CFT). Vive AQUI e não no vínculo: o conselho
  -- é do profissional, não da empresa que o contrata.
  registration           varchar(40),
  -- Conta para pagamento de comissão. Quatro colunas e não um jsonb: são quatro
  -- campos com tamanho e significado próprios. O DTO os agrupa num objeto — quem
  -- compõe é o mapeador, e parceiro sem conta manda o objeto inteiro em `null`.
  payout_bank_number     varchar(10),
  payout_bank_name       varchar(120),
  payout_branch_number   varchar(20),
  payout_account_number  varchar(30),
  -- Hierarquia pai/filho: escritório de arquitetura ↔ profissionais dele.
  parent_id              uuid         REFERENCES partners (id) ON DELETE SET NULL,
  -- `registrationActive` do DTO: o cadastro está ativo NO GRUPO.
  active                 boolean      NOT NULL DEFAULT true,
  created_at             timestamptz  NOT NULL DEFAULT now(),
  updated_at             timestamptz  NOT NULL DEFAULT now(),
  -- O nome deste CHECK é citado pelo front (`corpoDeInclusao`): cadastro sem
  -- papel nenhum não apareceria em tela alguma e viraria órfão silencioso.
  CONSTRAINT partners_papel_check
    CHECK (is_customer OR is_supplier OR is_professional),
  -- Laço de um nó só, barrado no banco. Os laços maiores (A→B→C→A) o banco não
  -- vê — quem recusa é o servidor, com 400, antes de gravar.
  CONSTRAINT ck_partners_pai_nao_e_ele_mesmo CHECK (parent_id IS NULL OR parent_id <> id)
);

-- Documento é único NO GRUPO, não por empresa — é o que faz o 409 de
-- `POST /api/partners` poder devolver `existingPartnerId` e a tela oferecer
-- "vincular esta empresa ao cadastro existente" em vez de duplicar o CNPJ.
-- Parcial: parceiro sem documento é caso real (pessoa física sem CPF no cadastro).
CREATE UNIQUE INDEX uq_partners_document ON partners (document) WHERE document IS NOT NULL;

CREATE INDEX ix_partners_parent ON partners (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX ix_partners_legal_name ON partners (sem_acento(legal_name));

-- ------------------------------------------------ vínculo com a empresa ------

-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — PartyRole (Apache-2.0)
-- tomado: o vínculo do parceiro com a empresa é registro próprio, não coluna no cadastro
-- divergido: nome e forma seguem `product_tenant` deste repo, não o esquema do OFBiz
CREATE TABLE partner_tenant (
  tenant_id      uuid        NOT NULL REFERENCES tenants (id),
  partner_id     uuid        NOT NULL REFERENCES partners (id) ON DELETE CASCADE,
  code           varchar(30),
  payment_terms  varchar(60),
  -- O `Ativo` que o operador vê na listagem. Desativar aqui não toca no cadastro
  -- do grupo — padrão 8: a UI de cadastro nunca exclui de verdade.
  active         boolean     NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_partner_tenant PRIMARY KEY (tenant_id, partner_id)
);

-- Índice com `tenant_id` na frente, como manda o pacote obrigatório. Serve à
-- ordenação por `code`, que é a coluna que a listagem ordena por padrão.
CREATE INDEX ix_partner_tenant_code ON partner_tenant (tenant_id, code);

-- ------------------------------------------------------------- RLS + grants --

GRANT SELECT, INSERT, UPDATE, DELETE ON partners TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON partner_tenant TO cabinet_app;

ALTER TABLE partner_tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_tenant FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado da migração 0002. Repetidas
-- e não fatoradas numa função: migração é foto do schema num instante do tempo,
-- e uma função compartilhada faria a 0002 mudar de significado quando esta
-- mudasse. A garantia de que nenhuma tabela por empresa escapa não está na
-- repetição — está no teste que pergunta ao catálogo quem tem `tenant_id`.
CREATE POLICY partner_tenant_sel ON partner_tenant FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY partner_tenant_ins ON partner_tenant FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY partner_tenant_upd ON partner_tenant FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY partner_tenant_del ON partner_tenant FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
