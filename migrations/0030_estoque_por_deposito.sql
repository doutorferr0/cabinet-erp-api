-- Estoque ganha a dimensão DEPÓSITO.
--
-- Até aqui o saldo era por variante × EMPRESA (`product_tenant.stock_qty`), e o
-- kardex da `0018` explicava esse número. O legado Softlux não cabe nisso: a PK
-- de `Estoque_produto` é (Codnosso, Acabamento, EstTp, Tam, Emp_codigo) — a
-- variante, o DEPÓSITO (`EstTp`, 4 locais) e a empresa. Carregar aquele estoque
-- sem a dimensão soma os quatro depósitos num saldo só, e essa soma não se
-- desfaz: é perda irreversível na carga, não dívida de tela. Decisão do user
-- (2026-08-22, item 1): entra agora.
--
-- As outras quatro decisões da mesma conversa, e onde cada uma aparece:
--
--   2. `balance_after` do kardex passa a ser o saldo do DEPÓSITO depois do
--      movimento, não o total da empresa. Coerente com o backfill abaixo — tudo
--      o que existe hoje vai para um local só, então local == total até o
--      segundo depósito nascer. O contrato não muda de tipo.
--   3. Depósito padrão criado sob demanda no primeiro movimento. É o mesmo
--      precedente da linha de `product_tenant` (decisão de 2026-08-18): o kardex
--      não pode depender de alguém ter lembrado de cadastrar depósito antes de
--      movimentar. Esta migração cria o `PRINCIPAL` das empresas que JÁ existem;
--      a criação sob demanda no handler cobre as que vierem depois.
--   4. Gerenciar depósito é `admin` por ora, e vira a permissão nomeada
--      `depositos:gerenciar` quando a #84 entregar. Não há linha nova na matriz
--      de `classificacao.ts` nesta migração porque não há rota: o contrato é
--      quem as declara, e `/api/stock-locations` ainda não nasceu lá.
--   5. Os dois CHECKs do ADR-009 (`delta <> 0` e `balance_after >= 0`) seguem
--      FORA, e a divergência fica registrada — ver o bloco abaixo.
--
-- ---------------------------------------------------------------------------
-- DIVERGÊNCIA DA `0018` vs ADR-009, registrada aqui e não lá (decisão 5).
--
-- O ADR-009 previa dois CHECKs em `stock_movements` que a `0018` não replicou:
-- `delta <> 0` e `balance_after >= 0`. Nenhum dos dois entra, e é decisão do
-- user, não esquecimento: delta zero é aceito de propósito pelo handler (o
-- contrato não o proíbe, e inventar a regra aqui recusaria pedido que o front
-- tem o direito de mandar), e saldo negativo é estado legítimo — a venda sai
-- antes de a nota de entrada ser lançada, e um CHECK ali transformaria rotina de
-- loja em erro 500.
--
-- **Por que o registro mora nesta migração e não no cabeçalho da `0018`:** o
-- migrador guarda o sha256 do arquivo e recusa migração já aplicada com outro
-- conteúdo — inclusive quando o que mudou é comentário, porque o hash é do
-- arquivo inteiro. Editar a `0018` derrubaria `pnpm migrate` no banco de dev de
-- quem já a aplicou, com a mensagem "migração aplicada é passado". A regra do
-- repo é essa e ela vale também para prosa; correção se faz em arquivo NOVO, e
-- este é o arquivo novo que toca `stock_movements`.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------- o depósito ------

-- fonte: InvenTree src/backend/InvenTree/stock/models.py — StockLocation (MIT)
-- tomado: localização em ÁRVORE (`parent`), não cinco colunas de texto no
--   cadastro do produto — os cinco níveis do legado (Estoque/Prédio/Rua/Número/
--   Apto) viram PROFUNDIDADE, e o dia em que aparecer um sexto não pede DDL
-- divergido: sem `pathstring` materializado nem MPTT (`lft`/`rght`/`level`) — o
--   caminho se monta por `WITH RECURSIVE`; materializar custa manutenção em toda
--   escrita e só se paga quando a consulta pedir, o que ainda não aconteceu
CREATE TABLE stock_locations (
  tenant_id  uuid         NOT NULL REFERENCES tenants (id),
  id         uuid         NOT NULL DEFAULT gen_random_uuid(),
  parent_id  uuid,
  code       varchar(40)  NOT NULL,
  name       varchar(120) NOT NULL,
  is_default boolean      NOT NULL DEFAULT false,
  active     boolean      NOT NULL DEFAULT true,
  created_at timestamptz  NOT NULL DEFAULT now(),
  updated_at timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_stock_locations PRIMARY KEY (tenant_id, id),
  -- A PRIMEIRA tabela por empresa que aponta para SI MESMA, e é por isso que a
  -- FK é composta: sem `tenant_id` nas duas pontas, a rua da empresa A poderia
  -- pender do prédio da empresa B. O RLS não pega isso — ele filtra LINHA e não
  -- valida REFERÊNCIA, e integridade referencial ignora política SEMPRE.
  -- `parent_id` nulo passa por `MATCH SIMPLE`, então a raiz não precisa de
  -- exceção nenhuma.
  CONSTRAINT fk_stock_locations_parent
    FOREIGN KEY (tenant_id, parent_id) REFERENCES stock_locations (tenant_id, id),
  CONSTRAINT uq_stock_locations_code UNIQUE (tenant_id, code),
  -- Pega só a auto-referência de UM nível. Ciclo A→B→A não é pegável por
  -- constraint, e dizer isso por escrito é mais honesto do que deixar a leitura
  -- supor que está coberto: quem monta o caminho usa `WITH RECURSIVE ... CYCLE`
  -- e quem escreve confere o ancestral.
  CONSTRAINT ck_stock_locations_pai CHECK (parent_id IS NULL OR parent_id <> id)
);

-- Uma empresa, UM padrão. O índice parcial é a regra, não a convenção.
CREATE UNIQUE INDEX ux_stock_locations_default
  ON stock_locations (tenant_id) WHERE is_default;
CREATE INDEX ix_stock_locations_pai ON stock_locations (tenant_id, parent_id);

-- Sem DELETE, e por motivo: depósito se DESATIVA (`active`), não se apaga —
-- apagar deixaria saldo e kardex apontando para um local que não existe mais, e
-- o histórico do estoque não pode perder o "onde".
GRANT SELECT, INSERT, UPDATE ON stock_locations TO cabinet_app;

ALTER TABLE stock_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_locations FORCE ROW LEVEL SECURITY;

CREATE POLICY stock_locations_sel ON stock_locations FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_locations_ins ON stock_locations FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_locations_upd ON stock_locations FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_locations_del ON stock_locations FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------------- o saldo por depósito -----

-- fonte: Saleor saleor/warehouse/models.py — Stock (BSD-3)
-- tomado: o saldo é UMA linha por (local, variante), separado da reserva —
--   `Allocation` é tabela própria lá, e é o que permite reservar sem mexer no
--   saldo físico
-- divergido: `quantity_allocated` NÃO existe aqui — reserva só ganha sentido com
--   a separação de venda (F3), e até lá disponível == `qty`. Esta linha é o
--   inventário da dívida, não decoração. Precisão `numeric(18,3)` acompanha
--   `product_tenant.stock_qty`, e não os `numeric(14,3)` do kardex da `0018` —
--   a soma entre as duas o Postgres resolve sem perda, e a divergência fica
--   registrada aqui em vez de descoberta depois
CREATE TABLE stock_balances (
  tenant_id   uuid          NOT NULL REFERENCES tenants (id),
  location_id uuid          NOT NULL,
  variant_id  uuid          NOT NULL REFERENCES product_variants (id),
  qty         numeric(18,3) NOT NULL DEFAULT 0,
  updated_at  timestamptz   NOT NULL DEFAULT now(),
  -- A PK já é tenant-first e é ela que serve ao `ON CONFLICT` do UPSERT.
  CONSTRAINT pk_stock_balances PRIMARY KEY (tenant_id, location_id, variant_id),
  -- Composta pela mesma razão de sempre: saldo da empresa A num depósito da
  -- empresa B é exatamente o que o RLS não recusa sozinho.
  CONSTRAINT fk_stock_balances_location
    FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id)
);

-- Serve à soma dos locais de uma variante — que é como `product_tenant.stock_qty`
-- se reconcilia.
CREATE INDEX ix_stock_balances_variante ON stock_balances (tenant_id, variant_id);

-- Cache que anda por delta: nasce e é atualizado, nunca apagado. Apagar a linha
-- faria o saldo zero virar saldo AUSENTE, e os dois não são a mesma coisa.
GRANT SELECT, INSERT, UPDATE ON stock_balances TO cabinet_app;

ALTER TABLE stock_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_balances FORCE ROW LEVEL SECURITY;

CREATE POLICY stock_balances_sel ON stock_balances FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_balances_ins ON stock_balances FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_balances_upd ON stock_balances FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_balances_del ON stock_balances FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- --------------------------------------------- o kardex ganha o "onde" ------

ALTER TABLE stock_movements ADD COLUMN location_id uuid;

-- ============================ ARMADILHA MEDIDA =============================
-- `FORCE ROW LEVEL SECURITY` vale TAMBÉM PARA O DONO, e esta migração roda como
-- `cabinet_owner` sem `app.current_tenant` declarado. Sob as políticas acima, o
-- INSERT do depósito padrão seria recusado pelo `WITH CHECK` e o UPDATE do
-- backfill não estouraria coisa nenhuma: ele veria zero linhas e devolveria
-- `UPDATE 0`, em silêncio. A coluna ficaria toda nula e quem reprovaria seria o
-- `SET NOT NULL` lá embaixo — no MELHOR caso, porque num banco vazio ele
-- passaria e o defeito viajaria.
--
-- Daí o `NO FORCE` explícito em volta do bloco, com o `FORCE` de volta na linha
-- seguinte. Precedente no repositório: `0005`, linhas 47 e 54.
-- ===========================================================================

ALTER TABLE stock_locations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_balances  NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_movements NO FORCE ROW LEVEL SECURITY;

-- O nome vem do legado (`EstoqueTipo`: PRINCIPAL, CASA HELIO/SILVANIA, PEÇAS
-- USADAS AUTOMAÇÃO, SHOWROOM). Toda empresa que já existe ganha o seu; as que
-- nascerem depois ganham no primeiro movimento (decisão 3).
INSERT INTO stock_locations (tenant_id, code, name, is_default)
SELECT id, 'PRINCIPAL', 'Depósito Principal', true FROM tenants;

-- Tudo o que existe hoje foi movimentado no depósito único da empresa.
UPDATE stock_movements m
   SET location_id = (SELECT l.id
                        FROM stock_locations l
                       WHERE l.tenant_id = m.tenant_id AND l.is_default);

-- O saldo por depósito nasce do saldo que a empresa já tinha — um local só, logo
-- `stock_balances.qty` == `product_tenant.stock_qty` no instante desta migração.
-- É a reconciliação do ADR-009 começando de um estado provado, e não de zero:
-- começar de zero faria a primeira conferência acusar divergência em toda linha.
INSERT INTO stock_balances (tenant_id, location_id, variant_id, qty)
SELECT pt.tenant_id, l.id, pt.variant_id, pt.stock_qty
  FROM product_tenant pt
  JOIN stock_locations l ON l.tenant_id = pt.tenant_id AND l.is_default;

ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_balances  FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_locations FORCE ROW LEVEL SECURITY;

ALTER TABLE stock_movements ALTER COLUMN location_id SET NOT NULL;
ALTER TABLE stock_movements ADD CONSTRAINT fk_stock_movements_location
  FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id);

-- O índice da `0018` continua servindo à tela por variante; este serve à leitura
-- por DEPÓSITO, que é a pergunta nova.
CREATE INDEX ix_stock_movements_local
  ON stock_movements (tenant_id, location_id, variant_id, occurred_at);
