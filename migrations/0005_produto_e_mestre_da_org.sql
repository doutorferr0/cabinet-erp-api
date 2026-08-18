-- Produto vira mestre da ORGANIZAÇÃO — corrige a divergência com `@arquitetura`.
--
-- A migração `0001` criou `products` e `product_variants` POR EMPRESA, copiando o
-- repo de referência. Estava errado, e o contrato diz onde: `ProductWriteRequest`
-- não tem um único campo de empresa, e `VariantWriteRequest` leva `priceCents` e
-- `minStock` — os DOIS níveis no mesmo corpo, exatamente como
-- `PartnerWriteRequest`. Catálogo é da organização; preço e estoque são da empresa.
--
--   antes   products(tenant_id, id) · product_variants(tenant_id, id) · product_tenant
--   agora   products(id) · product_variants(id) · product_tenant(tenant_id, variant_id)
--
-- É a mesma forma de parceiro: cadastro no grupo, vínculo na empresa. Duas
-- empresas do mesmo grupo vendem o mesmo pendente com preços diferentes, e o
-- catálogo não é digitado duas vezes.
--
-- ## O que esta migração CUSTA, e é preciso dizer
--
-- `products` e `product_variants` perdem `tenant_id`, e com ele o RLS. Não é
-- afrouxamento: passam a ser dado de ORGANIZAÇÃO, como `employees`,
-- `catalog_lookups` e `partners`. Quem isola organização é o nível 1 (schema
-- dedicado), hoje adiado com UMA organização por schema — e é
-- `src/core/tenancy/organizacao.ts` que falha alto se aparecer uma segunda.
--
-- **Consequência real: depois daqui o schema não tem MAIS NENHUMA chave
-- estrangeira composta.** As tabelas por empresa que sobram (`employee_company`,
-- `product_tenant`, `partner_tenant`, `audit_log`) não referenciam umas às
-- outras — todas apontam para cadastro global. A regra "FK composta entre todas
-- as tabelas com tenant" passa a ser verdadeira por vacuidade, e a garantia que
-- resta é o RLS. Quem acrescentar tabela por empresa que referencie outra tabela
-- por empresa tem de trazer a chave composta de volta.
--
-- ## A visibilidade muda
--
-- `GET /api/products` deixa de ser recortado por empresa: as empresas do grupo
-- veem o MESMO catálogo. O que continua por empresa é preço, estoque e mínimo,
-- em `product_tenant`, que é o que `ProductVariantDto` carrega.

-- ------------------------------------------------------ solta as amarras ----

ALTER TABLE product_tenant DROP CONSTRAINT fk_product_tenant_variant;
ALTER TABLE product_variants DROP CONSTRAINT fk_product_variants_product;

DROP POLICY products_sel ON products;
DROP POLICY products_ins ON products;
DROP POLICY products_upd ON products;
DROP POLICY products_del ON products;
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
ALTER TABLE products DISABLE ROW LEVEL SECURITY;

DROP POLICY product_variants_sel ON product_variants;
DROP POLICY product_variants_ins ON product_variants;
DROP POLICY product_variants_upd ON product_variants;
DROP POLICY product_variants_del ON product_variants;
ALTER TABLE product_variants NO FORCE ROW LEVEL SECURITY;
ALTER TABLE product_variants DISABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------- guarda ----

-- Promover para o grupo exige código único no GRUPO. Duas empresas com o mesmo
-- código hoje são dois cadastros que viram um — e escolher qual sobrevive não é
-- decisão de migração. Falha alto em vez de fundir por conta própria.
--
-- **A guarda vem DEPOIS de desligar o RLS, e a ordem é o ponto.** Antes disso ela
-- roda sob a política, sem empresa declarada, e enxerga ZERO linhas: passaria
-- sempre, e quem reprovaria seria o `CREATE UNIQUE INDEX` lá embaixo, com a
-- mensagem genérica do Postgres em vez desta. Medido — a primeira versão deste
-- arquivo tinha a guarda no topo e era decorativa.
DO $$
DECLARE
  repetidos text;
BEGIN
  SELECT string_agg(DISTINCT code, ', ') INTO repetidos
    FROM (SELECT code FROM products GROUP BY code HAVING count(*) > 1) d;
  IF repetidos IS NOT NULL THEN
    RAISE EXCEPTION
      'Código de produto repetido entre empresas: %. Promover o catálogo para a organização exige código único no grupo — decida qual cadastro sobrevive antes de migrar.',
      repetidos;
  END IF;
END
$$;

-- --------------------------------------------- variante: identidade da org --

DROP INDEX ix_product_variants_tenant_product;
ALTER TABLE product_variants DROP CONSTRAINT uq_product_variants_tenant_product_finish_size;
ALTER TABLE product_variants DROP CONSTRAINT pk_product_variants;
ALTER TABLE product_variants DROP COLUMN tenant_id;

ALTER TABLE product_variants ADD CONSTRAINT pk_product_variants PRIMARY KEY (id);
ALTER TABLE product_variants ADD CONSTRAINT uq_product_variants_produto_acabamento_tamanho
  UNIQUE (product_id, finish, size);
CREATE INDEX ix_product_variants_product ON product_variants (product_id);

-- ---------------------------------------------- produto: mestre da org ------

ALTER TABLE products DROP CONSTRAINT uq_products_tenant_code;
ALTER TABLE products DROP CONSTRAINT pk_products;
ALTER TABLE products DROP COLUMN tenant_id;

ALTER TABLE products ADD CONSTRAINT pk_products PRIMARY KEY (id);
ALTER TABLE products ADD CONSTRAINT uq_products_code UNIQUE (code);
CREATE INDEX ix_products_description ON products (sem_acento(description));

-- ------------------------------------------------- religa as referências ----

ALTER TABLE product_variants ADD CONSTRAINT fk_product_variants_product
  FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE;

-- Simples, e não composta, porque não há mais o que cruzar: a variante não
-- pertence a empresa nenhuma. O que `product_tenant` guarda — preço, estoque,
-- mínimo — continua recortado pela política, que não mudou.
ALTER TABLE product_tenant ADD CONSTRAINT fk_product_tenant_variant
  FOREIGN KEY (variant_id) REFERENCES product_variants (id) ON DELETE CASCADE;
