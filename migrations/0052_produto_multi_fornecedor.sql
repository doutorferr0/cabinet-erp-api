-- O produto passa a saber DE QUEM se compra, e o cadastro do fornecedor fecha o
-- que faltava do vol. 01 (Cadastros). Trilho G11, issue #117.
--
-- ## O buraco que esta migração fecha, e ele já estava aberto na tela
--
-- `quote_items` (`0007:169`) e `order_items` (`0016:157`) têm, desde sempre,
-- quatro colunas de fornecedor carimbadas na linha do documento:
--
--   supplier_id · supplier_name · supplier_code · supplier_description
--
-- e o servidor já as emite (`paraDtoDoDocumento`, em orçamento e vendas). O que
-- nunca existiu é a FONTE delas: não há produto × fornecedor em lugar nenhum, de
-- modo que `supplier_code` e `supplier_description` ou são digitados a cada
-- linha, ou ficam vazios para sempre. A grade daqui é exatamente essa fonte, e o
-- fornecedor PADRÃO é o que decide qual delas o documento carimba sem perguntar.
--
-- **O carimbo fica.** A linha do documento continua guardando o código e a
-- descrição como VALOR, nunca como FK — mesmo princípio de `unit_price_cents` e
-- `total_cents`: o código do produto no fornecedor muda, e o documento do ano
-- passado tem de continuar dizendo o que dizia. Esta grade é a origem no momento
-- da digitação, não a verdade retroativa.
--
-- ## A camada: ORGANIZAÇÃO, e a leitura que quase inverteu isso
--
-- Nenhuma tabela daqui leva `tenant_id`, e nenhuma ganha RLS. `products` e
-- `product_variants` perderam `tenant_id` na `0005` — o catálogo é do grupo, e o
-- que varia por empresa mora em `product_tenant` (preço, estoque, mínimo).
-- Código do produto no fornecedor não varia entre as empresas do grupo: é o
-- mesmo argumento da `0005`, aplicado a uma tabela nova.
--
-- Registro a leitura errada porque ela é fácil de repetir: a `0001` cria
-- `products` COM `tenant_id` e PK composta, e quem ler só a fundação conclui
-- "por empresa" com o arquivo aberto na frente. Migração é foto de um instante;
-- a camada de HOJE está em `src/core/db/schema.gerado.ts` e no cabeçalho de
-- `src/core/tenancy/tabelas.ts`, não na migração que criou a tabela.
--
-- Consequência prática: as FKs são SIMPLES, como `works.customer_id` e
-- `service_tenant.service_id`. Não há `tenant_id` do outro lado para levar junto,
-- e a regra da FK COMPOSTA vale entre tabelas que TÊM a coluna.

-- ============================================================================
-- 1. a grade multi-fornecedor do produto
-- ============================================================================

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml — SupplierProduct (Apache-2.0)
-- tomado: produto × fornecedor é LINHA própria, com o código e o nome que AQUELE fornecedor usa (supplierProductId/supplierProductName) — o código do fabricante não serve para pedir, e guardar um só no produto obriga a escolher um fornecedor para sempre
-- divergido: sem `availableFromDate`/`availableThruDate` (vigência é do trilho de PREÇOS, gate D1) e sem `lastPrice`/`minimumOrderQuantity` — preço de compra aqui não tem quem o escreva, e coluna de dinheiro sem dono é convite a lê-la como verdade
CREATE TABLE product_suppliers (
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  product_id            uuid         NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  -- O fornecedor é `partners`, não entidade separada: `is_supplier` existe desde
  -- a `0004` e o mesmo CNPJ é cliente e fornecedor ao mesmo tempo. Sem
  -- `ON DELETE`: apagar parceiro que é fornecedor de alguma peça é recusado pelo
  -- banco, não convertido em nulo silencioso — mesma escolha de `works.customer_id`.
  supplier_id           uuid         NOT NULL REFERENCES partners (id),
  -- O código da peça NO FORNECEDOR — o que se digita no pedido de compra dele.
  -- Tamanhos iguais aos de `quote_items`/`order_items`, que é para onde estes
  -- dois viajam: divergir faria a origem truncar de um lado e não do outro.
  supplier_code         varchar(60),
  supplier_description  varchar(200),
  -- Qual deles o documento carimba sem perguntar. Boolean e não uma coluna
  -- `default_supplier_id` em `products`: a segunda forma daria duas verdades
  -- (a coluna lá e a linha aqui) e nada impediria de divergirem.
  is_default            boolean      NOT NULL DEFAULT false,
  active                boolean      NOT NULL DEFAULT true,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_product_suppliers PRIMARY KEY (id),
  -- O mesmo fornecedor duas vezes no mesmo produto seria duas respostas para
  -- "qual o código desta peça nele".
  CONSTRAINT uq_product_suppliers_produto_fornecedor UNIQUE (product_id, supplier_id)
);

-- UM padrão por produto, garantido pelo BANCO e não pelo handler.
--
-- Parcial, sobre `is_default`: sem o `WHERE`, o índice recusaria o segundo
-- fornecedor NÃO-padrão, que é o caso normal. Com ele, N linhas convivem e só a
-- segunda marcada como padrão reprova.
--
-- Por que no banco: trocar o padrão são duas escritas (desmarca uma, marca
-- outra), e duas escritas sem trava fazem dois operadores marcarem fornecedores
-- diferentes na mesma janela e o documento carimbar um ou outro conforme a
-- ordem do `SELECT`. Aqui a segunda transação reprova no COMMIT.
CREATE UNIQUE INDEX uq_product_suppliers_padrao
  ON product_suppliers (product_id) WHERE is_default;

-- A pergunta que o cadastro do fornecedor faz: "quais peças eu compro dele".
CREATE INDEX ix_product_suppliers_fornecedor ON product_suppliers (supplier_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON product_suppliers TO cabinet_app;

-- ============================================================================
-- 2. produtos relacionados — kit e sugestão na MESMA tabela
-- ============================================================================

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml — ProductAssoc (Apache-2.0)
-- tomado: a relação entre dois produtos é linha própria, com quantidade, e não coluna no produto — o mesmo par serve a leituras diferentes e a lista cresce sem migração
-- divergido: sem `productAssocTypeId`. O legado não tem vocabulário de tipo aqui, e a distinção que a tela faz é a QUANTIDADE: preenchida = kit (leva junto, nesta quantidade), vazia = sugestão (o vendedor decide). Um enum de dois valores duplicaria o que a quantidade já diz, e os dois podiam divergir
CREATE TABLE product_related (
  id                  uuid           NOT NULL DEFAULT gen_random_uuid(),
  product_id          uuid           NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  related_product_id  uuid           NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  -- **A quantidade É o discriminador.** Preenchida: kit — o item entra no
  -- documento junto, nesta quantidade por unidade do pai. Nula: sugestão — a
  -- tela oferece, o vendedor decide. Quantidade tem 3 casas em todo o sistema.
  quantity            numeric(18, 3),
  -- A ordem em que a tela mostra. Do legado, onde todo combo tem a sua.
  sort_order          int            NOT NULL DEFAULT 0,
  created_at          timestamptz    NOT NULL DEFAULT now(),
  updated_at          timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_product_related PRIMARY KEY (id),
  CONSTRAINT uq_product_related_par UNIQUE (product_id, related_product_id),
  -- Produto que se relaciona consigo mesmo é kit infinito de um item só.
  CONSTRAINT ck_product_related_nao_e_ele_mesmo CHECK (product_id <> related_product_id),
  -- Zero é o valor que engana: um kit "de zero unidades" passaria na tela e
  -- levaria nada para o documento. Nulo é a sugestão; zero não é nada.
  CONSTRAINT ck_product_related_quantidade_positiva
    CHECK (quantity IS NULL OR quantity > 0)
);

CREATE INDEX ix_product_related_produto ON product_related (product_id, sort_order);

GRANT SELECT, INSERT, UPDATE, DELETE ON product_related TO cabinet_app;

-- ============================================================================
-- 3. o que faltava no PRODUTO (vol. 01, bloco do cadastro de peças)
-- ============================================================================

-- Sem bloco de procedência: não há `CREATE TABLE` aqui — a guarda
-- (`pnpm check:procedencia`) olha `CREATE TABLE`, e `products` é da `0001`.
-- Nenhuma política, `FORCE` ou `GRANT` é tocada: `ADD COLUMN` é da TABELA, e
-- `products` não tem RLS desde a `0005`.
ALTER TABLE products
  -- **As três flags são três perguntas diferentes, e por isso são três colunas.**
  -- Fora de linha: o fabricante parou de fazer — some da busca de quem digita,
  -- e continua nos documentos antigos. Não é `active`: inativo é decisão da
  -- casa, fora de linha é fato do mundo, e a peça fora de linha ainda é vendida
  -- enquanto houver saldo.
  ADD COLUMN discontinued      boolean NOT NULL DEFAULT false,
  -- Consultar valor: a peça não tem preço de tabela; quem vende pergunta. É
  -- diferente de `price_cents IS NULL` em `product_tenant`, que é preço que
  -- ninguém cadastrou ainda — aqui a ausência é INTENCIONAL, e a tela precisa
  -- saber a diferença para não pedir "cadastre o preço".
  ADD COLUMN quote_on_request  boolean NOT NULL DEFAULT false,
  -- Sob medida: o tamanho vem do projeto, não da variante. Quem marca isto está
  -- dizendo que `product_variants.size` não responde por esta peça.
  ADD COLUMN made_to_measure   boolean NOT NULL DEFAULT false,
  -- O texto longo que a ficha mostra abaixo da descrição. `text` e não
  -- `varchar(N)`: é campo de prosa, e todo teto aqui seria arbitrário.
  ADD COLUMN extra_description text,
  -- A URL da foto, exatamente como `employees.photo_url` (`0014`). **Guardar URL
  -- não é ter upload:** nenhuma operação `multipart` existe no contrato e a
  -- decisão de ONDE os bytes ficam (R2, disco da VPS, volume) não foi tomada por
  -- ninguém. A coluna entra porque a migração do legado traz caminho de imagem e
  -- descartá-lo seria perder dado; o upload entra quando houver decisão.
  ADD COLUMN photo_url         varchar(300),
  -- Os três lookups do vol. 01 que faltavam. `catalog_lookups` é global e sem
  -- RLS, como `product_type_id`/`brand_id`/`factory_id` da `0001` — e sem
  -- `ON DELETE`: apagar uma linha de lista em uso é recusado pelo banco.
  ADD COLUMN line_type_id      uuid REFERENCES catalog_lookups (id),
  ADD COLUMN classification_id uuid REFERENCES catalog_lookups (id),
  ADD COLUMN designer_id       uuid REFERENCES catalog_lookups (id);

-- ============================================================================
-- 4. o que faltava no FORNECEDOR (vol. 01, §2)
-- ============================================================================

-- Sem bloco de procedência, mesmo motivo do §3: `partners` é da `0004`.
--
-- O "fornecedor completo" do vol. 01 ENCOLHEU enquanto este trilho esperava a
-- fila: `delivery_days` e `minimum_billing_cents` entram pela `0037` (G2,
-- compras), junto com a empresa compradora e o mínimo por grupo. Sobraram estes
-- cinco — e a transportadora padrão, que NÃO entra: no legado ela é um
-- `Con_tpcadastro` de `Contatos`, não entidade, e escolher a modelagem aqui
-- congelaria numa migração uma decisão que ninguém tomou.
ALTER TABLE partners
  -- A terceira rede, ao lado de `facebook`/`instagram` da `0023`.
  ADD COLUMN website         varchar(160),
  -- A SIGLA. Curta de propósito: é o que cabe na coluna da grade e nos rótulos
  -- de impressão, onde `legal_name` não cabe.
  ADD COLUMN short_name      varchar(30),
  -- O NOME ESPECIAL, e ele não é `trade_name`. Fantasia é como a empresa se
  -- apresenta ao mundo; este é como a CASA a chama internamente — os dois
  -- convivem no legado, em colunas distintas, e unificá-los perderia um dos dois
  -- na migração.
  ADD COLUMN special_name    varchar(160),
  -- As duas naturezas do que se compra dele. Duas flags e não um lookup: o
  -- legado tem exatamente estas duas, marcáveis JUNTAS — o mesmo fornecedor
  -- vende peça de revenda e material de consumo.
  ADD COLUMN sells_resale    boolean NOT NULL DEFAULT false,
  ADD COLUMN sells_materials boolean NOT NULL DEFAULT false;
