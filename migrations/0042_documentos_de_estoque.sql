-- Os documentos que o kardex já sabia nomear e ninguém sabia emitir.
--
-- A `0035` fechou o vocabulário de origem do movimento em
-- `manual|sale|purchase|transfer|return|inventory` e deixou dois deles SEM
-- produtor nenhum: `transfer` (transferência entre depósitos) e `inventory`
-- (balanço). Esta migração cria os dois documentos que os emitem.
--
-- **O documento não é decoração — a `0035` o EXIGE.** O CHECK
-- `ck_stock_movements_origem_completa` diz `(source_type = 'manual') =
-- (source_id IS NULL)`: movimento que se declara `transfer` ou `inventory` e não
-- aponta documento nenhum é recusado pelo banco. Ou seja, não havia como emitir
-- esses movimentos hoje nem escrevendo SQL à mão. As tabelas abaixo são o alvo
-- que faltava para o `source_id`.
--
-- **TUDO passa pelo kardex.** Nenhuma das operações destes documentos escreve
-- saldo por valor absoluto — é a lição nº 2 da extração do binário, gravada no
-- ADR-009 e no cabeçalho da `0018`: o legado fazia `set Epr_estoque = :valor`
-- com log à parte, e duas baixas concorrentes se perdiam sem sinal. Balanço é
-- exatamente onde a tentação volta, porque a contagem CHEGA como valor absoluto
-- ("tem 7 aqui"). O que entra no kardex é a DIFERENÇA (`contado - esperado`), e o
-- saldo anda por delta como todo o resto.
--
-- ---------------------------------------------------------------------------
-- O QUE ESTA MIGRAÇÃO NÃO FAZ, E POR QUÊ (nenhum item é esquecimento)
--
--   · **Transferência entre EMPRESAS do grupo fica FORA.** Ela não é "a mesma
--     coisa com dois tenants": gravar em duas empresas na mesma transação não
--     cabe no ponto único (`comEmpresa` declara UMA empresa; `emCadaEmpresa`, a
--     única que redeclara, abre `BEGIN READ ONLY` de propósito). As formas
--     possíveis e o que cada uma custa estão na **issue #115**, §2, esperando
--     decisão do user ANTES da migração — porque a errada afrouxa a garantia que
--     o `CLAUDE.md` chama de inegociável, e migração aplicada é passado.
--   · **Ajuste em lote e requisição de consumo interno ficam para a `0043`.**
--     Não é escopo cortado por cansaço: os dois precisam de PALAVRA NOVA no
--     `ck_stock_movements_source_type`, que hoje não tem termo para nenhum dos
--     dois (`manual` exige `source_id` nulo, logo não carrega documento). É o
--     "origem nova custa UMA migração de uma linha" que a própria `0035`
--     previu no cabeçalho — e ele merece o arquivo dele, não um apêndice deste.
--   · **Recálculo de mínimo por giro fica fora** por duas faltas medidas: não
--     existe tabela de configuração POR EMPRESA em lugar nenhum do schema (e o
--     escopo exige config por empresa, não constante), e não há runner de job —
--     `pg-boss` não está instalado, e dependência tem dono único do
--     `package.json`. Registrado na #115, §4.
--   · **Nada sai pela API.** O contrato publica 6 operações de estoque e nenhuma
--     casa `transfer|invent|count`. O serializador do Fastify apaga em SILÊNCIO
--     o que não está no schema da resposta, então expor exige PR no
--     `cabinet-erp-web` ANTES. Mesmo precedente da `0030` e da `0035`.
-- ---------------------------------------------------------------------------
--
-- **ESTE ARQUIVO É UM BURACO PREENCHIDO, e a consequência está escrita aqui
-- para não ser descoberta.** Quando o `0042` foi reservado, a `main` ia até a
-- `0035`; enquanto esta branch vivia, entraram `0044`, `0047`-`0049`, `0052`,
-- `0054`-`0057`, `0062` e `0067`. O migrador aplica por ordem de NOME, e guarda
-- o que já aplicou — então num banco LIMPO esta migração roda antes daquelas, e
-- num banco JÁ MIGRADO ela roda depois de todas. As duas ordens existem, e são
-- diferentes.
--
-- Aqui isso é inofensivo, e o motivo é verificável e não uma esperança: as
-- quatro tabelas abaixo dependem só de `tenants`, `product_variants`,
-- `employees` e `stock_locations` — todas de migrações ≤ `0035` —, e nenhuma
-- das migrações entre `0044` e `0067` referencia qualquer uma delas. Não há par
-- de objetos cuja ordem relativa mude.
--
-- `tests/migracoes.test.ts` aceita buraco de propósito ("reserva não é
-- defeito") e reprova número REPETIDO. Ele não tem como julgar dependência
-- entre migrações — quem preenche um buraco confere isso à mão, como está
-- conferido acima.

-- ------------------------------------- a transferência entre depósitos ------

-- A sequência vem ANTES do bloco de procedência de propósito: a guarda exige as
-- três linhas IMEDIATAMENTE acima do `CREATE TABLE`, e qualquer comando no meio
-- corta o bloco. Numeração global entre empresas, como `order_number_seq` da
-- `0016` — o operador diz "transferência 128" e ela é uma só no grupo.
CREATE SEQUENCE stock_transfer_number_seq AS bigint START 1;

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml —
--   InventoryTransfer (Apache-2.0)
-- tomado: a transferência é DOCUMENTO próprio, com origem e destino explícitos,
--   e não um par de lançamentos soltos que alguém correlaciona depois pelo texto
-- divergido: o OFBiz transfere UM item de estoque por linha e separa `sendDate`
--   de `receiveDate` — ou seja, lá a transferência é um TRÂNSITO em dois tempos.
--   Aqui é cabeçalho + linhas e o par sai/entra é ATÔMICO, na mesma transação,
--   porque dentro da MESMA empresa não há segunda autorização a fazer e o
--   trânsito só criaria um estado a mais para a tela cuidar. A assimetria
--   importa e está registrada: entre EMPRESAS a escolha do OFBiz volta a ser a
--   candidata forte, e é a opção 2b da issue #115
CREATE TABLE stock_transfers (
  tenant_id               uuid         NOT NULL REFERENCES tenants (id),
  id                      uuid         NOT NULL DEFAULT gen_random_uuid(),
  number                  bigint       NOT NULL DEFAULT nextval('stock_transfer_number_seq'),
  origin_location_id      uuid         NOT NULL,
  destination_location_id uuid         NOT NULL,
  reason                  varchar(160) NOT NULL,
  -- Nullable como no kardex: movimento de sistema (ETL, rotina) não tem operador.
  employee_id             uuid         REFERENCES employees (id),
  occurred_at             timestamptz  NOT NULL DEFAULT now(),
  created_at              timestamptz  NOT NULL DEFAULT now(),
  -- Sem `updated_at`: transferência lançada é passado, como o kardex que ela
  -- gera. Quem garante é o GRANT lá embaixo, não este comentário.
  CONSTRAINT pk_stock_transfers PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_stock_transfers_number UNIQUE (number),
  -- Compostas as DUAS: depósito é tabela POR EMPRESA, e o RLS filtra LINHA sem
  -- validar REFERÊNCIA. Sem `tenant_id` na chave, a transferência da empresa A
  -- poderia apontar para o galpão da empresa B — que é, literalmente, o
  -- cruzamento que a #115 existe para decidir com cuidado.
  CONSTRAINT fk_stock_transfers_origem
    FOREIGN KEY (tenant_id, origin_location_id) REFERENCES stock_locations (tenant_id, id),
  CONSTRAINT fk_stock_transfers_destino
    FOREIGN KEY (tenant_id, destination_location_id) REFERENCES stock_locations (tenant_id, id),
  -- Origem igual a destino geraria um par de movimentos que se anulam: dois
  -- registros no kardex, saldo nenhum mexido, e uma tela de histórico que mostra
  -- movimento onde não houve. Não é estado do mundo — é engano de digitação.
  CONSTRAINT ck_stock_transfers_locais_distintos
    CHECK (origin_location_id <> destination_location_id)
);

-- fonte: propria — cabeçalho + linhas, o mesmo formato de `order_items` (0016)
-- tomado: nenhum
-- divergido: nenhum
CREATE TABLE stock_transfer_items (
  tenant_id   uuid          NOT NULL REFERENCES tenants (id),
  transfer_id uuid          NOT NULL,
  line_number integer       NOT NULL,
  variant_id  uuid          NOT NULL REFERENCES product_variants (id),
  quantity    numeric(18,3) NOT NULL,
  CONSTRAINT pk_stock_transfer_items PRIMARY KEY (tenant_id, transfer_id, line_number),
  CONSTRAINT fk_stock_transfer_items_transfer
    FOREIGN KEY (tenant_id, transfer_id) REFERENCES stock_transfers (tenant_id, id),
  -- Aqui a quantidade É positiva, e a regra NÃO contradiz a decisão do ADR-009
  -- de aceitar `delta = 0` no kardex: o sinal da transferência está no LADO
  -- (sai da origem, entra no destino), não no número. Linha de quantidade zero
  -- move nada de lugar nenhum, e negativa seria transferir ao contrário sem
  -- dizer — as duas são engano, não operação.
  CONSTRAINT ck_stock_transfer_items_quantidade_positiva CHECK (quantity > 0)
);

-- --------------------------------------------------------- o balanço --------

-- Sequência antes do bloco pela mesma razão da transferência: comando entre o
-- cabeçalho de procedência e o `CREATE TABLE` corta o bloco, e a guarda reprova.
CREATE SEQUENCE inventory_count_number_seq AS bigint START 1;

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml —
--   PhysicalInventory (Apache-2.0)
-- tomado: a contagem é um EVENTO datado com dono, e as diferenças penduram nele
--   — não é uma coluna "última contagem" no cadastro do produto, que perderia
--   toda contagem anterior a cada nova
-- divergido: o OFBiz não tem máquina de estados no `PhysicalInventory` (é um
--   carimbo de data); aqui há `status`, porque a contagem precisa CONGELAR o
--   esperado antes de alguém contar — sem o congelamento, a diferença é medida
--   contra um saldo que andou durante a contagem, e o ajuste "corrige" o que a
--   venda já tinha corrigido
CREATE TABLE inventory_counts (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  number      bigint       NOT NULL DEFAULT nextval('inventory_count_number_seq'),
  location_id uuid         NOT NULL,
  -- Balanço é POR DEPÓSITO desde que o depósito existe (`0030`): contar "a
  -- empresa" somaria galpões que ninguém percorreu no mesmo dia.
  status      varchar(10)  NOT NULL DEFAULT 'open',
  notes       varchar(160),
  employee_id uuid         REFERENCES employees (id),
  opened_at   timestamptz  NOT NULL DEFAULT now(),
  frozen_at   timestamptz,
  posted_at   timestamptz,
  closed_at   timestamptz,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_inventory_counts PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_inventory_counts_number UNIQUE (number),
  CONSTRAINT fk_inventory_counts_location
    FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id),
  -- Vocabulário FECHADO, em inglês como todo enumerado do repo. abrir →
  -- congelar → lançar → fechar.
  CONSTRAINT ck_inventory_counts_status
    CHECK (status IN ('open', 'frozen', 'posted', 'closed')),
  -- **Os carimbos são a prova do estado, e o CHECK do PAR é o que impede que se
  -- soltem um do outro** — mesma forma do `ck_stock_movements_origem_completa`
  -- da `0035`. Contagem `frozen` sem `frozen_at` seria uma contagem que se diz
  -- congelada sem dizer QUANDO, e a data do congelamento é o que dá sentido ao
  -- `expected_qty` da linha.
  CONSTRAINT ck_inventory_counts_congelada
    CHECK ((status = 'open') = (frozen_at IS NULL)),
  CONSTRAINT ck_inventory_counts_lancada
    CHECK ((status IN ('posted', 'closed')) = (posted_at IS NOT NULL)),
  CONSTRAINT ck_inventory_counts_fechada
    CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml —
--   InventoryItemVariance (Apache-2.0)
-- tomado: a DIFERENÇA mora em linha própria pendurada na contagem, com o
--   esperado e o contado lado a lado — é o que permite auditar a contagem depois
--   de o saldo já ter andado
-- divergido: o OFBiz guarda a variância JÁ CALCULADA (`quantityOnHandVar`); aqui
--   guardam-se os dois lados e a diferença é DERIVADA (`counted_qty -
--   expected_qty`). Guardar o resultado criaria um terceiro cache para manter
--   honesto, e o repo já mantém dois (`stock_balances.qty` e
--   `product_tenant.stock_qty`) com a conta de reconciliação escrita
CREATE TABLE inventory_count_items (
  tenant_id    uuid          NOT NULL REFERENCES tenants (id),
  count_id     uuid          NOT NULL,
  variant_id   uuid          NOT NULL REFERENCES product_variants (id),
  -- O saldo do depósito no instante do CONGELAMENTO. Não é nulável porque a
  -- linha só nasce no congelamento: enquanto a contagem está `open` ela não tem
  -- linha nenhuma, e é isso que faz o esperado ser sempre uma foto datada em vez
  -- de um número que alguém preencheu antes e viu envelhecer.
  expected_qty numeric(18,3) NOT NULL,
  -- Nulável, e o nulo é INFORMAÇÃO: "esta linha entrou no escopo e ninguém
  -- contou". Zero é outra coisa — é "fui lá e não achei nenhum", que vira ajuste
  -- de baixa. Trocar nulo por zero no lançamento zeraria o estoque de tudo o que
  -- a equipe não alcançou.
  counted_qty  numeric(18,3),
  counted_at   timestamptz,
  CONSTRAINT pk_inventory_count_items PRIMARY KEY (tenant_id, count_id, variant_id),
  CONSTRAINT fk_inventory_count_items_count
    FOREIGN KEY (tenant_id, count_id) REFERENCES inventory_counts (tenant_id, id),
  -- **Assimetria deliberada, na mesma linha de raciocínio da `0035`:** o
  -- ESPERADO pode ser negativo (saldo negativo é estado legítimo — a venda sai
  -- antes de a nota entrar, e a carga do legado chega como está), mas o CONTADO
  -- não pode. Ninguém conta menos que zero peça na prateleira: contagem negativa
  -- é sempre erro de digitação, e o banco recusa o que não tem leitura no mundo.
  CONSTRAINT ck_inventory_count_items_contagem_nao_negativa
    CHECK (counted_qty IS NULL OR counted_qty >= 0),
  CONSTRAINT ck_inventory_count_items_contagem_datada
    CHECK ((counted_qty IS NULL) = (counted_at IS NULL))
);

-- ------------------------------------------------------------ índices -------

-- `tenant_id` na frente, como manda o pacote. Cada um serve a uma pergunta de
-- tela que já existe no desenho, e nenhum é preventivo.

-- "as transferências desta empresa, mais recentes primeiro" — a listagem.
CREATE INDEX ix_stock_transfers_ocorrencia
  ON stock_transfers (tenant_id, occurred_at DESC);
-- "o que saiu/entrou NESTE depósito" — a tela do galpão.
CREATE INDEX ix_stock_transfers_origem
  ON stock_transfers (tenant_id, origin_location_id, occurred_at DESC);
CREATE INDEX ix_stock_transfers_destino
  ON stock_transfers (tenant_id, destination_location_id, occurred_at DESC);
-- "quais variantes andaram nesta transferência" já é servido pela PK
-- (`tenant_id, transfer_id, line_number`); o índice aqui é o CAMINHO INVERSO,
-- "onde esta variante foi transferida", que a ficha do produto pergunta.
CREATE INDEX ix_stock_transfer_items_variante
  ON stock_transfer_items (tenant_id, variant_id);

-- "as contagens deste depósito" e "as contagens abertas", que é a pergunta que
-- impede a segunda contagem simultânea no mesmo galpão.
CREATE INDEX ix_inventory_counts_local
  ON inventory_counts (tenant_id, location_id, opened_at DESC);
CREATE INDEX ix_inventory_counts_abertas
  ON inventory_counts (tenant_id, location_id)
  WHERE status IN ('open', 'frozen');
CREATE INDEX ix_inventory_count_items_variante
  ON inventory_count_items (tenant_id, variant_id);

-- ------------------------------------------------------------- GRANTs -------

-- **A transferência é APPEND-ONLY por GRANT, como o kardex e o `audit_log`.**
-- Ela nasce completa (o par sai/entra é atômico), então não há segundo momento
-- em que ela mudaria — e "corrigir transferência depois" é exatamente o que se
-- quer impossível: o efeito físico já foi para o kardex, que não se edita.
-- Corrigir se faz com transferência NOVA no sentido contrário, que é o que
-- deixa rastro dos dois lados. Privilégio ausente não se contorna; trigger e
-- política de UPDATE, sim, por quem tem a credencial que as executa.
GRANT SELECT, INSERT ON stock_transfers      TO cabinet_app;
GRANT SELECT, INSERT ON stock_transfer_items TO cabinet_app;
GRANT USAGE ON SEQUENCE stock_transfer_number_seq TO cabinet_app;

-- A contagem PRECISA de UPDATE: a máquina de estados anda, e `counted_qty` é
-- preenchido durante a contagem. **E não recebe DELETE** — por isso a linha do
-- item só nasce no congelamento, já com o escopo definido: se o escopo se
-- acumulasse durante a fase `open`, tirar uma variante de dentro dele exigiria
-- DELETE, e o mesmo privilégio apagaria a contagem já lançada. O desenho da
-- máquina de estados é o que dispensa o privilégio, não uma regra no código.
GRANT SELECT, INSERT, UPDATE ON inventory_counts      TO cabinet_app;
GRANT SELECT, INSERT, UPDATE ON inventory_count_items TO cabinet_app;
GRANT USAGE ON SEQUENCE inventory_count_number_seq TO cabinet_app;

-- ---------------------------------------------------------------- RLS -------

-- As mesmas quatro políticas sobre o mesmo predicado da `0002`, repetidas e não
-- fatoradas: migração é foto do schema num instante do tempo. A garantia de que
-- nenhuma tabela por empresa escapa não está na repetição — está no teste que
-- pergunta ao catálogo do Postgres quem tem `tenant_id`.
--
-- As quatro entram MESMO onde o GRANT não dá o comando (não há UPDATE nem DELETE
-- em `stock_transfers`): política sem privilégio não faz mal nenhum, e política
-- FALTANDO no dia em que o privilégio for concedido é um buraco que ninguém
-- revisa. O teste do catálogo cobra as quatro, e cobra bem.

ALTER TABLE stock_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_transfers_sel ON stock_transfers FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_transfers_ins ON stock_transfers FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_transfers_upd ON stock_transfers FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_transfers_del ON stock_transfers FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_transfer_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfer_items FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_transfer_items_sel ON stock_transfer_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_transfer_items_ins ON stock_transfer_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_transfer_items_upd ON stock_transfer_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_transfer_items_del ON stock_transfer_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE inventory_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_counts FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_counts_sel ON inventory_counts FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_counts_ins ON inventory_counts FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_counts_upd ON inventory_counts FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_counts_del ON inventory_counts FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE inventory_count_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_count_items FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_count_items_sel ON inventory_count_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_count_items_ins ON inventory_count_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_count_items_upd ON inventory_count_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_count_items_del ON inventory_count_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
