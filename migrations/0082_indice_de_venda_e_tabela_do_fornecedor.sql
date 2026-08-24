-- O preço de venda passa a ter de onde sair: tabela do fornecedor × índice.
--
-- Esta é a metade VENDA do G9 (api#114). A metade CUSTO entra pela `web#335`, que
-- publicou `/api/cost-profiles` no contrato enquanto esta migração era escrita.
--
-- ---------------------------------------------------------------------------
-- A FÓRMULA, E ONDE ELA SE PARTE
--
-- As procs `CalcularProduto`/`CalcularPorProduto` do SoftLux fazem, em ordem:
--
--   liquido   = Pre_Tabela − desc1..desc4 em cascata − créditos ICMS/PIS/COFINS
--   VENDA     = round(liquido × Ipr_Indice, 2)          <- o que ENTRA aqui
--   CUSTO     = liquido + embalagem + ipi + financeiro + frete + icms + outros
--               + simples + cartao + custo_fixo + desc_custo
--   LUCRO     = venda_liq − CUSTO − com_interna − com_externa
--
-- **O preço de venda é o líquido de COMPRA multiplicado pelo índice, aplicado
-- ANTES de qualquer imposto de saída.** Imposto e taxa entram só nas duas linhas
-- de baixo, para apurar lucro — eles não empurram preço. É essa ordem que deixa a
-- venda entrar sem a decisão do contador: `Cus_TributacaoICMS` ramifica o cálculo
-- em SETE caminhos (ST/MVA, DIFAL, crédito) e vale em 317 dos 385 perfis, mas os
-- sete ramos vivem inteiros na linha do CUSTO.
--
-- O contrato publica essa mesma decomposição em `CostSimulationDto`, e é bom
-- reparar no encaixe: o `netPurchaseCents` de lá é EXATAMENTE o `liquido` daqui.
-- As duas metades falam do mesmo número, cada uma pelo seu lado.
--
-- ---------------------------------------------------------------------------
-- TRÊS TABELAS, E POR QUE NÃO DUAS
--
-- 1. `cost_profiles` — as deduções da COMPRA (`Custo` do legado, 385 linhas).
-- 2. `price_indexes`  — o multiplicador de venda (`Indice_preco`, 376 linhas).
-- 3. `variant_table_prices` — o preço de tabela (`Preco_Produto.Pre_Tabela`).
--
-- A tentação era colapsar 1 e 2 numa linha só, já que no legado eles são quase
-- 1:1 (385 × 376) e a venda usa 7 campos do primeiro e 1 do segundo. **Não dá, e
-- o contrato é quem decide:** `CostProfileDto.name` é "único dentro do fornecedor
-- na empresa", ou seja o mesmo fornecedor tem N perfis — uma condição comercial
-- por negociação. O índice é UM por fornecedor e aponta para um deles. É
-- literalmente o que o legado diz: `Indice_preco` é "ligado a um `Custo` e a um
-- fornecedor".
--
-- E mesmo que fossem 1:1, copiar os quatro descontos e os três créditos para
-- dentro de `price_indexes` daria DUAS AUTORIDADES sobre os mesmos sete números.
-- Elas divergiriam na primeira edição — o custo apurado por um caminho e o preço
-- pelo outro —, e o operador não teria como saber em qual acreditar.
--
-- ---------------------------------------------------------------------------
-- `cost_profiles` ENTRA AQUI SEM AS ROTAS DELA, E ISSO É DELIBERADO
--
-- As seis operações de `/api/cost-profiles` continuam respondendo **501**,
-- nomeadas em `AINDA_SEM_HANDLER` com a `web#335` como dona. Este trilho é a
-- metade VENDA; a de CUSTO tem os 33 campos restantes, a árvore fiscal de sete
-- ramos e a simulação de lucro, e nada disso cabe aqui.
--
-- A tabela vem junto assim mesmo porque a alternativa era pior. Se a metade CUSTO
-- criar `cost_profiles` depois, o `CREATE TABLE` dela **falha em voz alta** e
-- alguém decide o que fazer. Se em vez disso os sete campos morassem duplicados
-- no índice, as duas cópias divergiriam **em silêncio** — e defeito silencioso em
-- preço aparece na fatura, não no CI. Falha ruidosa é a barata das duas.
--
-- A forma das colunas também não é aposta: o contrato JÁ as declara, uma a uma,
-- em `CostProfileDto`. Era esse o argumento que a api#114 §6 usava para recusar a
-- tabela ("as colunas são exatamente o que D1 decide"), e ele venceu — D1 foi
-- decidida em 24/08 e a `web#335` escreveu o resto.
--
-- ---------------------------------------------------------------------------
-- A DÍVIDA QUE ESTA MIGRAÇÃO PAGA, E QUEM A DECLAROU
--
-- A `0052` (multi-fornecedor do produto) escreveu no `divergido:` dela:
--
--   "sem `availableFromDate`/`availableThruDate` (vigência é do trilho de PREÇOS,
--    gate D1) e sem `lastPrice`/`minimumOrderQuantity` — preço de compra aqui não
--    tem quem o escreva, e coluna de dinheiro sem dono é convite a lê-la como
--    verdade"
--
-- `lastPrice` ganha dono: vira `variant_table_prices`, com rota própria
-- (`PUT /api/table-prices/{variantId}`) e não coluna solta em `product_suppliers`.
-- **A vigência continua fora, e continua dívida** — agora do trilho de
-- repreçamento (P11/G10), não do gate D1, que já foi decidido.
--
-- ---------------------------------------------------------------------------
-- AS QUATRO DECISÕES DO USER QUE ESTA MIGRAÇÃO CONGELA (D1, 2026-08-24)
--
-- 1. **Escala do índice: inteiro com 4 casas implícitas SOBRE 1.** `2,5600` é
--    `25600`. Repare que NÃO é a escala dos percentuais (4 casas sobre 100%): o
--    índice é MULTIPLICADOR, e escrever 2,56 como 256% seria a mesma informação
--    com um fator 100 de armadilha entre as duas leituras. Float é veto do
--    projeto; `numeric` foi recusado porque o driver `pg` o devolve como STRING, e
--    o cálculo o converteria para número em toda leitura — voltando ao float
--    justamente na única multiplicação que importa.
--
-- 2. **`product_tenant.price_cents` continua sendo o preço GUARDADO.** O cálculo
--    o ALIMENTA; não o substitui. Duas consequências ficam no banco: o item do
--    orçamento lê preço pronto, e repreçar é ação EXPLÍCITA — o "Atualizar
--    Valores" do legado, trilho de outra fase (P11/G10). Sem isso, corrigir um
--    índice mudaria em silêncio o total de todo orçamento em aberto.
--
-- 3. **A tabela de preço é por (variante × fornecedor).** Não por variante só. A
--    tabela é do fornecedor e o índice também; a mesma peça comprada de dois
--    fornecedores rende dois preços. Guardar um preço por variante forçaria
--    escolher um fornecedor no cadastro e jogar a segunda tabela fora — que é
--    exatamente a informação de que o comprador precisa. É o que dá sentido ao
--    multi-fornecedor da `0052`: sem isto, o segundo fornecedor é rótulo.
--
-- 4. **`index_value = 10000` (1,0000) é VÁLIDO.** São 16 assim no legado, 11 de
--    fornecedores REAIS (ALFILUX/FLOS, AMCP, DSGNSELO, FAS, FASA, FILLAMENTO,
--    LIGHT LIGHT, TELAS TENSIONADAS, TENSOFLEX, WENTZ, YPE), e pela fórmula
--    significam vender pelo líquido de compra. Parte é legítima — há fornecedor
--    cuja tabela já sai com margem embutida. O CHECK é `> 0` e não `> 10000`:
--    recusar 1,0000 barraria o cadastro real desses 11 no ETL, e "corrigir" o
--    índice inventaria margem que ninguém decidiu.
--
-- ---------------------------------------------------------------------------
-- O QUE NÃO ENTRA, DE PROPÓSITO
--
-- * **`Ipr_desconto`** (`venda_liq = VENDA − VENDA×Ipr_desconto/100`). Medido:
--   370 de 376 zerados. Coluna morta em 98% — transcrevê-la seria migrar entulho
--   com RLS por cima. O desconto que existe de verdade é o do item do documento,
--   que `quote_items.discount_percent` já carrega.
-- * **`Pre_tp_vl`** (`NORMAL = 100%`): sem variação em 11 anos.
-- * **Margem e lucro**: o item do orçamento publica o preço CALCULADO, não custo
--   nem margem — quem os decompõe é `CostSimulationDto`, e é outro papel.
--   `venda:ver-margem` nasce no MESMO PR dos campos, não antes.

-- ============================================================================
-- 1. o perfil de custo do fornecedor — as deduções da COMPRA
-- ============================================================================

-- fonte: Medusa packages/modules/pricing/src/models/ — PriceRule (MIT)
-- tomado: a REGRA que forma o preço é linha própria, fora do cadastro do item, e resolvida em tempo de cálculo — é o que faz o mesmo produto valer valores diferentes conforme a negociação, sem duplicar catálogo
-- divergido: a regra não tem operador nem `price_set` intermediário — a condição aqui é o par (empresa, fornecedor), e o que a linha carrega são as ALÍQUOTAS da cascata em vez de um preço resolvido; e SEM vigência `starts_at`/`ends_at`, que continua dívida do trilho de repreçamento
CREATE TABLE cost_profiles (
  tenant_id             uuid         NOT NULL REFERENCES tenants (id),
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- O fornecedor é `partners`, cadastro da ORGANIZAÇÃO — mesma escolha de
  -- `product_suppliers` (0052): o mesmo CNPJ é cliente e fornecedor ao mesmo
  -- tempo. FK SIMPLES porque `partners` não tem `tenant_id`; o que é por empresa
  -- é a NEGOCIAÇÃO, não o fornecedor.
  supplier_id           uuid         NOT NULL REFERENCES partners (id),
  -- `Cus_Nome` — o nome da condição comercial. O mesmo fornecedor tem N perfis, e
  -- é por isso que `price_indexes` aponta para UM deles em vez de embutir os
  -- campos.
  name                  varchar(120) NOT NULL,
  -- Os QUATRO descontos da CASCATA da nota de compra, escala de 4 casas
  -- (`100000` = 10%). **Cascata e não soma:** cada um incide sobre o que sobrou
  -- do anterior, então 10% + 10% dá 19%, não 20%. Somá-los daria líquido maior
  -- que o real e preço de venda acima do que o concorrente pratica.
  --
  -- São quatro colunas e não um desconto efetivo porque são quatro no legado: a
  -- separação é o que deixa o comprador ver de qual negociação veio cada ponto.
  discount1_percent     integer      NOT NULL DEFAULT 0,
  discount2_percent     integer      NOT NULL DEFAULT 0,
  discount3_percent     integer      NOT NULL DEFAULT 0,
  discount4_percent     integer      NOT NULL DEFAULT 0,
  -- Créditos de ICMS/PIS/COFINS da COMPRA, abatidos do líquido da cascata.
  --
  -- **São dedução sobre a nota de ENTRADA, não cálculo de imposto de saída.** O
  -- que eles dizem é que aquela parcela do preço pago volta como crédito, logo
  -- não é custo. É por isso que a VENDA pode usá-los sem o contador: a tributação
  -- de SAÍDA — os sete ramos de `Cus_TributacaoICMS` — decide custo e margem, e
  -- não toca no preço de venda.
  icms_credit_percent   integer      NOT NULL DEFAULT 0,
  pis_credit_percent    integer      NOT NULL DEFAULT 0,
  cofins_credit_percent integer      NOT NULL DEFAULT 0,
  -- ---------------------------------------------------------------------
  -- Daqui para baixo é a metade CUSTO, e NENHUMA destas colunas é lida por
  -- código deste repositório hoje. Elas entram porque o contrato as declara em
  -- `CostProfileDto` (web#335) e porque a tabela é uma só: criá-la com metade
  -- das colunas obrigaria a segunda migração a ALTERAR o que esta acabou de
  -- criar, e "migração aplicada é passado".
  --
  -- Quem as ler primeiro é o trilho de CUSTO, com a decisão do contador. Até lá
  -- são zeros declarados, não dados em uso — e o `divergido:` acima é onde essa
  -- dívida fica visível.
  -- ---------------------------------------------------------------------
  ipi_percent           integer      NOT NULL DEFAULT 0,
  packaging_percent     integer      NOT NULL DEFAULT 0,
  financial_percent     integer      NOT NULL DEFAULT 0,
  freight_percent       integer      NOT NULL DEFAULT 0,
  other_percent         integer      NOT NULL DEFAULT 0,
  simples_percent       integer      NOT NULL DEFAULT 0,
  card_percent          integer      NOT NULL DEFAULT 0,
  fixed_cost_percent    integer      NOT NULL DEFAULT 0,
  cost_discount_percent integer      NOT NULL DEFAULT 0,
  -- `Cus_FreteemCompra`: muda a BASE do frete (dentro da compra incide sobre o
  -- líquido; fora, sobre a venda). Booleano e não enum — são dois estados no
  -- legado, e um terceiro que ninguém lê é dívida.
  freight_in_purchase   boolean      NOT NULL DEFAULT false,
  -- `Cus_situacao` (`char(1)`, `A` nos 385). Perfil se DESATIVA, não se apaga: o
  -- índice que aponta para ele e o orçamento que saiu dele guardam a referência.
  active                boolean      NOT NULL DEFAULT true,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_cost_profiles PRIMARY KEY (tenant_id, id),
  -- "Único dentro do fornecedor na empresa", palavra por palavra do contrato.
  -- Tenant na frente: é ele que serve de índice ao recorte.
  CONSTRAINT uq_cost_profiles_nome UNIQUE (tenant_id, supplier_id, name),
  -- Percentual entre 0 e 100 na escala de 4 casas, campo a campo. **Repare no
  -- que este CHECK NÃO pega:** a SOMA dos três créditos passando de 100%, que
  -- daria líquido negativo. Três campos de 40% passam aqui e quebram a fórmula —
  -- quem recusa a soma é a borda, e há caso próprio na bateria.
  CONSTRAINT ck_cost_profiles_percentuais CHECK (
    discount1_percent     BETWEEN 0 AND 1000000 AND
    discount2_percent     BETWEEN 0 AND 1000000 AND
    discount3_percent     BETWEEN 0 AND 1000000 AND
    discount4_percent     BETWEEN 0 AND 1000000 AND
    icms_credit_percent   BETWEEN 0 AND 1000000 AND
    pis_credit_percent    BETWEEN 0 AND 1000000 AND
    cofins_credit_percent BETWEEN 0 AND 1000000 AND
    ipi_percent           BETWEEN 0 AND 1000000 AND
    packaging_percent     BETWEEN 0 AND 1000000 AND
    financial_percent     BETWEEN 0 AND 1000000 AND
    freight_percent       BETWEEN 0 AND 1000000 AND
    other_percent         BETWEEN 0 AND 1000000 AND
    simples_percent       BETWEEN 0 AND 1000000 AND
    card_percent          BETWEEN 0 AND 1000000 AND
    fixed_cost_percent    BETWEEN 0 AND 1000000 AND
    cost_discount_percent BETWEEN 0 AND 1000000
  )
);

-- "Os perfis deste fornecedor" é a consulta da tela e a da precificação.
CREATE INDEX ix_cost_profiles_supplier ON cost_profiles (tenant_id, supplier_id);

ALTER TABLE cost_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_profiles FORCE ROW LEVEL SECURITY;

CREATE POLICY cost_profiles_sel ON cost_profiles FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_profiles_ins ON cost_profiles FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_profiles_upd ON cost_profiles FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_profiles_del ON cost_profiles FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- Sem `DELETE`: ver `active` acima. A regra é do banco, não do handler.
GRANT SELECT, INSERT, UPDATE ON cost_profiles TO cabinet_app;

-- ============================================================================
-- 2. o índice de venda, por fornecedor
-- ============================================================================

-- fonte: propria — `Indice_preco` do SoftLux (376 índices, mediana 2,5600), medido na issue #114 §7
-- tomado: o multiplicador de venda pende do FORNECEDOR e é UM por fornecedor, ligado a um perfil de custo — no legado a mesma peça comprada de dois fornecedores rende dois preços, porque cada um tem seu índice e sua tabela; quem pendura o índice no produto reproduz outra coisa
-- divergido: `Ipr_desconto` fica de fora (370 de 376 zerados — a linha `venda_liq = VENDA − VENDA×Ipr_desconto/100` é morta em 98%, e o desconto real é o do item do documento), e a comissão interna/externa que `Indice_preco` também carrega mora em `commission_tiers` desde a `0044`
CREATE TABLE price_indexes (
  tenant_id       uuid        NOT NULL REFERENCES tenants (id),
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- Idêntico ao de `cost_profiles`, e pelo mesmo motivo. Sem `ON DELETE`: apagar
  -- parceiro que precifica peça é recusado pelo banco em voz alta, não convertido
  -- em nulo silencioso.
  supplier_id     uuid        NOT NULL REFERENCES partners (id),
  -- De onde saem as deduções da compra. **FK COMPOSTA** — `cost_profiles` é por
  -- empresa, e sem `tenant_id` nas duas pontas o índice da empresa A poderia
  -- apontar para o perfil da B: o RLS filtra LINHA e não valida REFERÊNCIA.
  --
  -- **NULÁVEL, e não é pendência.** Fornecedor sem cascata e sem crédito existe
  -- às dezenas no legado, e ali o líquido É o preço de tabela. Um perfil vazio
  -- obrigatório seria linha de zeros que alguém teria de criar para cada
  -- fornecedor simples. Com `NULL` a FK não é cobrada (MATCH SIMPLE), que é o
  -- mesmo mecanismo do `environment_code` de `quote_items`.
  cost_profile_id uuid,
  -- `Ipr_Indice`. Inteiro com QUATRO casas implícitas SOBRE 1: `25600` = 2,5600.
  -- **Não é a escala dos percentuais**, que é 4 casas sobre 100% — ver a decisão
  -- 1 do cabeçalho.
  index_value     integer     NOT NULL,
  -- Índice se DESATIVA, não se apaga: o orçamento já emitido guarda o preço que
  -- saiu dele. Índice inativo não precifica — a variante daquele fornecedor volta
  -- a não ter preço calculado, em vez de sair com índice velho.
  active          boolean     NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_price_indexes PRIMARY KEY (tenant_id, id),
  -- UM índice por fornecedor por empresa. Dois índices ativos para o mesmo
  -- fornecedor deixariam o preço depender de qual linha a consulta encontrasse
  -- primeiro — e o sintoma seria preço que muda sozinho entre dois orçamentos.
  CONSTRAINT uq_price_indexes_supplier UNIQUE (tenant_id, supplier_id),
  CONSTRAINT fk_price_indexes_cost_profile
    FOREIGN KEY (tenant_id, cost_profile_id) REFERENCES cost_profiles (tenant_id, id),
  -- `> 0` e não `>= 0`: índice zero zeraria todo preço daquele fornecedor em
  -- silêncio. `10000` (1,0000) passa de propósito — ver a decisão 4.
  CONSTRAINT ck_price_indexes_valor_positivo CHECK (index_value > 0)
);

ALTER TABLE price_indexes ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_indexes FORCE ROW LEVEL SECURITY;

CREATE POLICY price_indexes_sel ON price_indexes FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY price_indexes_ins ON price_indexes FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY price_indexes_upd ON price_indexes FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY price_indexes_del ON price_indexes FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON price_indexes TO cabinet_app;

-- ============================================================================
-- 3. o preço de tabela do fornecedor, por variante
-- ============================================================================

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml — SupplierProduct (Apache-2.0)
-- tomado: o preço que o fornecedor cobra é LINHA por (item × fornecedor) e não coluna no cadastro do item — é o mesmo `lastPrice` que a `0052` deixou de fora por não ter quem o escrevesse, e é o que permite comparar dois fornecedores da mesma peça em vez de escolher um para sempre
-- divergido: a chave é a VARIANTE e não o produto, porque acabamento e tamanho mudam o preço de lista (é o que `Preco_Produto` faz no legado); e SEM `availableFromDate`/`availableThruDate` — a vigência continua sendo dívida declarada, agora do trilho de repreçamento (P11/G10), e não do gate D1, que já foi decidido
CREATE TABLE variant_table_prices (
  tenant_id         uuid        NOT NULL REFERENCES tenants (id),
  -- Variante é cadastro da ORGANIZAÇÃO desde a `0005` — o que varia por empresa é
  -- o preço, e é por isso que esta tabela existe. `CASCADE` como em
  -- `product_tenant`: variante que some leva junto o preço dela, que sem ela não
  -- quer dizer nada.
  variant_id        uuid        NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  supplier_id       uuid        NOT NULL REFERENCES partners (id),
  -- `Preco_Produto.Pre_Tabela` em CENTAVOS, inteiro. É o preço de LISTA da
  -- COMPRA, antes dos descontos em cascata — não é o que se paga nem o que se
  -- vende. Quem confunde os três acha que a margem é o índice inteiro. É o mesmo
  -- `tablePriceCents` que `CostSimulationRequest` recebe.
  table_price_cents bigint      NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- **PK sem `id` próprio, como `product_tenant`.** A linha não tem identidade
  -- fora do par que a nomeia: o contrato não publica `id` em
  -- `VariantTablePriceDto` justamente porque o `PUT` substitui a lista inteira e
  -- ninguém aponta para uma tabela de preço isolada. Um `id` aqui seria chave que
  -- nada referencia, e um segundo caminho para dizer a mesma coisa.
  CONSTRAINT pk_variant_table_prices PRIMARY KEY (tenant_id, variant_id, supplier_id),
  -- Preço de tabela zero é legítimo (peça em bonificação); negativo não é.
  CONSTRAINT ck_variant_table_prices_nao_negativo CHECK (table_price_cents >= 0)
);

-- "Repreçar tudo deste fornecedor" é a consulta do trilho de repreçamento, e sem
-- este índice ela varre a tabela inteira da empresa. Tenant na frente, como todo
-- índice daqui — a PK já cobre (tenant, variante), e esta cobre o outro lado.
CREATE INDEX ix_variant_table_prices_supplier
  ON variant_table_prices (tenant_id, supplier_id);

ALTER TABLE variant_table_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE variant_table_prices FORCE ROW LEVEL SECURITY;

CREATE POLICY variant_table_prices_sel ON variant_table_prices FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY variant_table_prices_ins ON variant_table_prices FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY variant_table_prices_upd ON variant_table_prices FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY variant_table_prices_del ON variant_table_prices FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- **COM `DELETE`, ao contrário das outras duas.** O `PUT` substitui a lista
-- inteira, e "o fornecedor que não veio no corpo deixa de ter tabela" só se
-- cumpre apagando a linha. Desativação lógica aqui daria uma tabela de preço
-- invisível que ninguém consegue remover e que volta a valer no dia em que alguém
-- reativasse o par sem saber que ela existia.
GRANT SELECT, INSERT, UPDATE, DELETE ON variant_table_prices TO cabinet_app;

-- ============================================================================
-- 4. o eco do preço calculado na linha do orçamento
-- ============================================================================

-- O que a FÓRMULA produziu para a linha, ao lado do que ela de fato cobrou.
--
-- **CONGELADO na emissão, como o resto da linha.** Recalcular na leitura faria
-- todo orçamento antigo parecer descontado no dia seguinte a um ajuste de
-- índice — o operador veria "praticado R$ 100, calculado R$ 130" numa venda que
-- saiu no preço cheio de ontem. A linha já congela descrição, acabamento,
-- tamanho e fornecedor pela mesma razão; o preço sugerido não é diferente.
--
-- **NULO quando a fórmula não tem o que multiplicar:** linha livre (sem
-- `variant_id`), variante sem tabela daquele fornecedor, fornecedor sem índice,
-- ou índice inativo. Nulo e não zero — zero faria a tela desenhar "sugerido
-- R$ 0,00" e sugerir que a peça é de graça.
--
-- Nulável também porque toda linha JÁ GRAVADA nasce sem ele: não há de onde
-- inventar o cálculo de um orçamento emitido antes desta migração, e um DEFAULT
-- 0 escreveria essa mentira em todas elas de uma vez.
ALTER TABLE quote_items
  ADD COLUMN calculated_unit_price_cents bigint,
  ADD CONSTRAINT ck_quote_items_calculado_nao_negativo
    CHECK (calculated_unit_price_cents IS NULL OR calculated_unit_price_cents >= 0);
