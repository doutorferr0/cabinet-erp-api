-- O que sobra do ciclo pós-entrega: o CRÉDITO do cliente e a COMPLEMENTAÇÃO.
--
-- A `0063` (api#151) entregou a devolução inteira — documento, itens, serviço,
-- deságio por grupo — e parou onde a medição da api#116 mandava parar: no
-- `credit_cents` por linha e na flag `create_financial_credit`. O crédito em si
-- ficou declarado como dívida, com o motivo escrito: "razão em duas tabelas é
-- saldo em dois lugares", e o Financeiro (G6) era trilho vivo.
--
-- **O G6 mergeou** (`0070`/`0071`, api#127): `financial_titles`,
-- `financial_installments`, `financial_settlements` estão na `main`. A zona
-- existe, e o crédito entra NELA — não numa terceira.
--
-- ---------------------------------------------------------------------------
-- O CRÉDITO É RAZÃO, E ISSO É MEDIÇÃO, NÃO ESTILO
--
-- `Credito` no legado tem 19 colunas e 7.477 linhas, e **nenhuma delas é
-- saldo**. Tem `Credito_Operacao char(1)` e `Credito_Valor`: cada linha é um
-- LANÇAMENTO, e saldo é `SUM`. Consumir crédito numa venda é outra linha, nunca
-- um `UPDATE` num número.
--
-- Guardar saldo materializado seria mais rápido de ler e é exatamente o que não
-- se faz aqui: saldo é a única coluna do sistema que pode ficar errada sem que
-- nada a contradiga. Um `UPDATE` perdido, um estorno aplicado duas vezes, e o
-- número passa a ser a verdade sobre si mesmo — não há de onde recalculá-lo.
-- Somando os lançamentos, um lançamento perdido some da soma E do extrato, e o
-- cliente que confere reclama no mesmo dia.
--
-- **`GRANT` sem `UPDATE` e sem `DELETE`, como `audit_log` (`0002`),
-- `cash_transfers` e `treasury_closings` (`0065`):** o razão é append-only por
-- PRIVILÉGIO e não por convenção. Lançamento errado se ESTORNA — linha nova, em
-- sentido contrário, apontando a que ela corrige. Corrigir apagando deixaria o
-- extrato do cliente diferente do que ele viu ontem, sem nada dizendo por quê.
-- As quatro políticas continuam lá: a lista de `tabelas.ts` é sobre quem tem
-- `tenant_id`, não sobre quem pode escrever.
--
-- **O que o banco NÃO consegue garantir, e por isso está no módulo:** que o
-- saldo não fique negativo. É invariante de AGREGADO — `CHECK` enxerga a linha
-- proposta e não a soma das outras. Quem a mantém é
-- `src/modules/financeiro/credito.ts`, dentro da transação do request e sob
-- `pg_advisory_xact_lock`, porque dois abates simultâneos leriam a mesma soma
-- antes de qualquer um gravar e os dois passariam. Está escrito lá, com caso
-- próprio na bateria.
--
-- ---------------------------------------------------------------------------
-- A COMPLEMENTAÇÃO ENTRA COMO PRODUTO, E ISSO ESTÁ DECLARADO
--
-- `Saida_complementacao` tem **ZERO linhas em 11 anos** (api#116, §1). A tela
-- existe no legado e nunca recebeu um registro. A própria issue escreveu a
-- condição: "se elas entrarem, entram como decisão de produto, nunca como
-- paridade" — e a decisão foi tomada pelo user nesta sessão.
--
-- A consequência prática de ser produto e não paridade é que **o legado não
-- decide nada aqui**: não há coluna medida para copiar, não há volume para
-- justificar índice, e cada escolha abaixo é argumentada por si. Onde o legado
-- calaria, esta migração toma a forma da IRMÃ dela — a devolução — porque
-- complementar é a mesma operação com o sinal trocado, e duas telas simétricas
-- que se comportam diferente é o que faz o operador errar as duas.
--
-- ---------------------------------------------------------------------------
-- POR QUE ENTRA SEM ROTA NENHUMA
--
-- O contrato (`contracts/openapi-v1.json`, cópia da `main` do `cabinet-erp-web`)
-- não declara crédito nem complementação — medido na api#116 e reconferido
-- nesta sessão: ZERO caminhos casando `return|refund|credit|complement`. Pela
-- REGRA DA FASE, rota que não está no contrato não existe, e campo que ele não
-- declara o serializador do Fastify apaga em SILÊNCIO.
--
-- O bloqueio do contrato impede a ROTA. Não impede o schema, o isolamento nem a
-- bateria — que é onde mora o risco terminal. Mesmo caminho da `0034`
-- (serviço), da `0044` (comissão), da `0048` (financeiro) e da `0063`
-- (devolução), com o precedente do user de 2026-08-20.

-- ============================================================ o RAZÃO ========

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — FinAccount/FinAccountTrans (Apache-2.0)
-- tomado: o crédito do cliente é um RAZÃO de lançamentos datados e tipados
--   (`FinAccountTrans` com `finAccountTransTypeId` DEPOSIT/WITHDRAWAL), e cada
--   lançamento aponta o documento que o causou — extrato é a leitura natural, e
--   estorno é lançamento contrário e não correção da linha
-- divergido: sem a `FinAccount` como conta própria carregando `actualBalance` e
--   `availableBalance` ARMAZENADOS. É a divergência central: no OFBiz o saldo é
--   coluna que o código mantém em dia; aqui saldo é sempre `SUM` sobre esta
--   tabela, e conta do cliente não é entidade — é o `customer_id` na linha.
--   Também sem `finAccountTypeId` (a conta de crédito é a única que existe) e
--   sem `FinAccountAuth` (a pré-autorização é de cartão, não de crédito de
--   devolução)
CREATE TABLE customer_credits (
  tenant_id     uuid         NOT NULL REFERENCES tenants (id),
  id            uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- O cadastro é da ORGANIZAÇÃO desde a `0005` — FK simples, não há empresa a
  -- cruzar. **Mas o crédito é POR EMPRESA:** `tenant_id` está na PK, e crédito
  -- gerado por devolução na Vertz não abate venda da Via HF. O mesmo CNPJ é
  -- cliente das duas e tem duas relações de conta, como tem dois históricos.
  customer_id   uuid         NOT NULL REFERENCES partners (id),
  -- `Credito_Operacao char(1)`. Duas palavras, vocabulário FECHADO:
  --   credit  o cliente ganhou crédito (devolução, acerto a favor dele);
  --   debit   o crédito foi usado (abatido numa venda) ou cancelado.
  --
  -- **O SINAL mora aqui e o valor é sempre POSITIVO** — ver o CHECK abaixo. A
  -- alternativa (valor com sinal, sem `entry_type`) parece mais enxuta e perde
  -- a distinção entre "estorno de um crédito" e "uso de um crédito": os dois
  -- são -100, e só o tipo diz qual foi. Perder isso é perder o extrato.
  entry_type    varchar(10)  NOT NULL,
  -- Centavos, `bigint`. Float em dinheiro é veto do projeto — e o legado guarda
  -- `Credito_Valor` em `float`, que é o defeito que não se replica.
  amount_cents  bigint       NOT NULL,
  -- **O vínculo POLIMÓRFICO** (`Credito_TipoVinculo` + `Credito_CodigoVinculo`),
  -- a mesma forma que `stock_movements` usa desde a `0035` e `financial_titles`
  -- desde a `0071`. Vocabulário fechado, e cada palavra responde a uma pergunta
  -- de tela:
  --   sales_return  nasceu de uma devolução com `create_financial_credit`;
  --   sales_order   foi abatido numa venda — é o consumo;
  --   manual        acerto lançado por gente, sem documento atrás.
  --
  -- **Sem FK, e por escrito:** a coluna aponta para tabelas DIFERENTES conforme
  -- o tipo, e não há chave estrangeira que faça isso. É a mesma decisão da
  -- `0035`, com o mesmo preço: quem apaga um documento tem de saber que o
  -- lançamento fica. Aqui o preço é baixo porque nenhum dos dois se apaga —
  -- devolução e pedido CANCELAM.
  source_type   varchar(20)  NOT NULL,
  source_id     uuid,
  -- Instante e não dia: extrato é ordenado por `timestamptz`, e dois lançamentos
  -- no mesmo dia têm ordem — a do relógio.
  issued_at     timestamptz  NOT NULL DEFAULT now(),
  -- O que o operador combinou com o cliente. Não é `payload` de auditoria: aqui
  -- pode haver texto, porque esta tabela não é append-only por privilégio para
  -- guardar dado pessoal — é para guardar dinheiro.
  notes         text,
  -- Quem lançou. **`NOT NULL`, e é o que faz esta tabela ser trilha:** razão
  -- append-only sem autor responde "quanto" e não responde "quem", e num acerto
  -- de crédito a segunda pergunta é a que se faz.
  created_by    uuid         NOT NULL REFERENCES employees (id),
  created_at    timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_customer_credits PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_customer_credits_entry_type
    CHECK (entry_type IN ('credit', 'debit')),
  -- **Valor sempre POSITIVO.** Sem isto, um `debit` de -100 somaria +100 na
  -- direção errada e o saldo cresceria a cada uso — o defeito que só aparece
  -- quando o cliente gasta mais do que tinha.
  CONSTRAINT ck_customer_credits_valor_positivo CHECK (amount_cents > 0),
  CONSTRAINT ck_customer_credits_source_type
    CHECK (source_type IN ('sales_return', 'sales_order', 'manual')),
  -- O par é completo ou não existe, como `ck_stock_movements_origem_completa`
  -- (`0035`): `manual` é definida pela AUSÊNCIA do documento, e as outras duas
  -- pela presença. Tipo com documento faltando é lançamento que ninguém
  -- reconstitui; `manual` com documento é a origem mentindo sobre si mesma.
  CONSTRAINT ck_customer_credits_vinculo_completo
    CHECK ((source_type = 'manual') = (source_id IS NULL))
);

-- O EXTRATO, e é a única pergunta que esta tabela responde todo dia: "quanto
-- este cliente tem, e de onde veio". Tenant-first, cliente, e o instante
-- descendente — a mesma ordem da tela.
CREATE INDEX ix_customer_credits_tenant_customer
  ON customer_credits (tenant_id, customer_id, issued_at DESC);
-- "Esta devolução já virou crédito?" — a pergunta que o gerador faz antes de
-- lançar, e é ela que torna a geração idempotente sem coluna de controle.
CREATE INDEX ix_customer_credits_tenant_origem
  ON customer_credits (tenant_id, source_type, source_id)
  WHERE source_id IS NOT NULL;

-- ==================================================== a COMPLEMENTAÇÃO =======

-- Numeração do GRUPO e não da empresa, como o orçamento (`0007`), o pedido
-- (`0016`) e a devolução (`0063`). Duas empresas com a complementação número 1 é
-- o que faz o telefonema sobre "a complementação 12" precisar perguntar de qual
-- empresa antes de responder.
CREATE SEQUENCE sales_complement_number_seq AS bigint START 1;

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — ItemIssuance (Apache-2.0)
-- tomado: a saída de estoque referencia a LINHA do pedido que a motivou
--   (`orderId` + `orderItemSeqId`), e não só o pedido — é o que permite
--   responder "o que foi mandado a mais nesta linha" sem reabrir o documento
-- divergido: no OFBiz `ItemIssuance` é a emissão NORMAL de todo pedido, uma
--   linha por entrega, e não tem cabeçalho. Aqui é documento PRÓPRIO com
--   cabeçalho e grade, porque a complementação é excepcional e precisa de
--   motivo, numeração e cancelamento — coisas que uma linha de emissão não tem.
--   Também sem `shipmentId`: a complementação daqui não gera remessa
CREATE TABLE sales_complements (
  tenant_id       uuid         NOT NULL REFERENCES tenants (id),
  id              uuid         NOT NULL DEFAULT gen_random_uuid(),
  number          bigint       NOT NULL DEFAULT nextval('sales_complement_number_seq'),
  -- **`NOT NULL`, e é aqui que a complementação se separa da devolução.** A
  -- `0063` deixou `order_id` NULÁVEL porque `Devolucao.ven_codigopre` é nulável
  -- no legado: peça trocada no balcão volta sem venda de origem. Complementar é
  -- o contrário — complementa-se ALGO, e "mandei uma peça a mais, não sei de
  -- qual pedido" é uma saída de estoque sem causa, que já tem nome e é
  -- `requisition` (`0069`).
  --
  -- FK COMPOSTA: `orders` é tabela POR EMPRESA, e sem `tenant_id` na chave a
  -- complementação da empresa A apontaria para a venda da B. O RLS não pega
  -- isso — ele filtra LINHA e não valida REFERÊNCIA.
  order_id        uuid         NOT NULL,
  customer_id     uuid         NOT NULL REFERENCES partners (id),
  -- CONGELADO, como em `orders` e `sales_returns`: renomear a razão social não
  -- pode reescrever o documento que já foi para o cliente.
  customer_name   varchar(160) NOT NULL,
  issued_at       timestamptz  NOT NULL DEFAULT now(),
  description     varchar(100),
  notes           text,
  -- Documento CANCELA, não desativa — mesmo vocabulário de duas palavras de
  -- `quotes`, `orders` e `sales_returns`.
  status          varchar(10)  NOT NULL DEFAULT 'active',
  -- **O motivo é do DOCUMENTO aqui, e na devolução é do ITEM.** Não é
  -- inconsistência: na devolução o legado mede `DevPro_motivodev` por linha
  -- (11.557 linhas, a tela `FrmSelDevProd` confirma) porque devolver duas peças
  -- de uma linha de dez, uma por defeito e outra por arrependimento, é o caso
  -- normal. Complementar é UMA decisão — "faltou peça nesta entrega" — e o
  -- motivo por linha prometeria um controle que nenhuma tela dá.
  --
  -- Reusa o kind do motivo (api#119). A ressalva já estava escrita lá: no legado
  -- `Motivo_devolucao` não recebe FK de `DevolucaoProduto` e recebe de nota de
  -- entrada, nota fiscal e transferência — **o catálogo sempre foi mais largo
  -- que o nome dele**, e esta é a segunda tabela a confirmá-lo. Ser a segunda é
  -- o que fechou a decisão nº 3 da api#116: o kind se chama `MOTIVO_MOVIMENTO`
  -- desde a `0085`, e é para lá que este `reason_id` aponta.
  reason_id       uuid         REFERENCES catalog_lookups (id),
  created_at      timestamptz  NOT NULL DEFAULT now(),
  updated_at      timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_sales_complements PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_sales_complements_number UNIQUE (number),
  CONSTRAINT fk_sales_complements_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT ck_sales_complements_status CHECK (status IN ('active', 'cancelled'))
);

CREATE INDEX ix_sales_complements_tenant_number
  ON sales_complements (tenant_id, number DESC);
-- "O que já foi complementado nesta venda" — a pergunta que a própria
-- complementação faz antes de aceitar mais uma, e a que o pós-venda faz quando
-- o cliente liga de novo.
CREATE INDEX ix_sales_complements_tenant_order ON sales_complements (tenant_id, order_id);
CREATE INDEX ix_sales_complements_tenant_customer ON sales_complements (tenant_id, customer_id);

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — ItemIssuance (Apache-2.0)
-- tomado: a linha carrega a quantidade emitida e aponta a linha do pedido
--   (`orderItemSeqId`), que é o elo que responde "desta linha de dez, quantas
--   foram mandadas a mais"
-- divergido: sem `inventoryItemId` — o Cabinet não individualiza a peça em
--   estoque (não há lote nem serial), e o que sai é quantidade sobre a variante.
--   E com o par CARIMBO de saída, que o `ItemIssuance` não tem porque lá a
--   emissão JÁ é o evento de saída
CREATE TABLE sales_complement_items (
  tenant_id         uuid           NOT NULL REFERENCES tenants (id),
  complement_id     uuid           NOT NULL,
  -- Numeração DO documento, e ela faz parte da chave: duas linhas 3 na mesma
  -- complementação é a grade mentindo sobre si mesma.
  line_number       integer        NOT NULL,
  -- **A linha do PEDIDO que está sendo complementada.** Nula quando a peça
  -- mandada não estava na venda (o cliente recebeu a errada e vai a certa).
  --
  -- Sem FK, pela MESMA razão escrita em `sales_return_items` (`0063`): a chave
  -- composta exigiria `order_id` repetido aqui, e o pedido já está no cabeçalho.
  -- Duas cópias do mesmo elo é o item podendo apontar para um pedido e o
  -- documento para outro. Quem casa a linha é a leitura, com o `order_id` do
  -- cabeçalho.
  order_line_number integer,
  -- `ON DELETE SET NULL`: apagar a variante do catálogo não pode apagar a linha
  -- de um documento emitido. FK simples porque `product_variants` é da
  -- ORGANIZAÇÃO desde a `0005`.
  variant_id        uuid           REFERENCES product_variants (id) ON DELETE SET NULL,
  -- Daqui para baixo é SNAPSHOT do que valia quando a complementação saiu.
  description       varchar(200)   NOT NULL,
  finish            varchar(60),
  size              varchar(60),
  unit              varchar(20),
  quantity          numeric(18, 3) NOT NULL,
  -- **CUSTO, e não preço — a diferença é o ponto da tabela.** A complementação
  -- não fatura: nada é cobrado do cliente. O que ela produz é PREJUÍZO, e
  -- prejuízo se mede pelo que a peça custou, não pelo que ela valeria na
  -- vitrine. Guardar `unit_price_cents` aqui faria o relatório de complementação
  -- somar receita que ninguém recebeu.
  --
  -- Snapshot e não junção: o custo de hoje não é o de quando a peça saiu, e um
  -- relatório que muda de resposta a cada reprecificação não é relatório.
  unit_cost_cents   bigint         NOT NULL DEFAULT 0,
  -- **O CARIMBO de saída — simétrico ao de entrada da `0063`, de propósito.**
  -- Lá o par `stock_entry_by`/`stock_entry_at` distingue "voltou no papel" de
  -- "voltou na prateleira". Aqui distingue "prometido ao cliente" de "saiu do
  -- almoxarifado", e enquanto for nulo o saldo não mexeu.
  --
  -- Duas telas simétricas que se comportam diferente é o que faz o operador
  -- errar as duas: quem aprendeu que a devolução precisa de conferência não
  -- reaprende que a complementação baixa sozinha.
  stock_exit_by     uuid           REFERENCES employees (id),
  stock_exit_at     timestamptz,
  created_at        timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_sales_complement_items PRIMARY KEY (tenant_id, complement_id, line_number),
  -- COMPOSTA: sem `tenant_id` nas duas pontas, o item da empresa A poderia
  -- pender da complementação da empresa B — e o `WITH CHECK` da política
  -- APROVARIA, porque a linha é legitimamente dela. Quem recusa é a chave.
  CONSTRAINT fk_sales_complement_items_complement
    FOREIGN KEY (tenant_id, complement_id) REFERENCES sales_complements (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT ck_sales_complement_items_quantidade_positiva CHECK (quantity > 0),
  CONSTRAINT ck_sales_complement_items_custo_nao_negativo CHECK (unit_cost_cents >= 0),
  -- O carimbo é completo ou não existe: quem, sem quando, não diz se a peça saiu
  -- hoje ou em março; quando, sem quem, não tem a quem perguntar.
  CONSTRAINT ck_sales_complement_items_carimbo_completo
    CHECK ((stock_exit_by IS NULL) = (stock_exit_at IS NULL))
);

CREATE INDEX ix_sales_complement_items_tenant_variant
  ON sales_complement_items (tenant_id, variant_id)
  WHERE variant_id IS NOT NULL;
-- "O que foi prometido e ainda não saiu" — a fila de separação do almoxarifado,
-- e o espelho exato da fila de conferência da devolução (`0063`).
CREATE INDEX ix_sales_complement_items_sem_saida
  ON sales_complement_items (tenant_id, complement_id)
  WHERE stock_exit_at IS NULL;

-- ================================== a palavra nova no vocabulário de ORIGEM ==

-- `complement` é a décima origem de `stock_movements`, e ela existe pela mesma
-- razão que `demo` (`0060`), `adjustment` e `requisition` (`0069`) existem: sem
-- palavra própria, a saída da complementação seria `sale` — e toda apuração de
-- faturamento passaria a contar como receita a peça que a empresa mandou de
-- graça. O erro apareceria meses depois, como margem boa demais.
--
-- Nem `requisition` serve: consumo interno é peça que a empresa GASTA, e esta a
-- empresa ENTREGA — o cliente recebe, e é dele. Estornar uma complementação
-- procurando por `requisition` acharia também a amostra e o material de obra.
--
-- O `DROP` + `ADD` é a forma que a `0060` e a `0069` já usaram: `CHECK` não se
-- estende, se substitui.
ALTER TABLE stock_movements DROP CONSTRAINT ck_stock_movements_source_type;
ALTER TABLE stock_movements ADD  CONSTRAINT ck_stock_movements_source_type
  CHECK (source_type IN ('manual', 'sale', 'purchase', 'transfer', 'return',
                         'inventory', 'demo', 'adjustment', 'requisition',
                         'complement'));

-- ------------------------------------------------------------ RLS + grants ---

-- **`customer_credits` sem `UPDATE` e sem `DELETE`:** o razão é append-only por
-- PRIVILÉGIO, como `audit_log` (`0002`), `cash_transfers` e `treasury_closings`
-- (`0065`). Nem a aplicação nem uma credencial de runtime vazada corrigem uma
-- linha daqui. Erro se estorna.
GRANT SELECT, INSERT                 ON customer_credits        TO cabinet_app;
-- `DELETE` na GRADE porque **PUT substitui o registro INTEIRO** (semântica do
-- contrato): a escrita do documento apaga as linhas e reinsere. No CABEÇALHO
-- não: complementação se CANCELA, e apagá-la levaria junto o rastro da peça que
-- saiu do estoque.
GRANT SELECT, INSERT, UPDATE         ON sales_complements       TO cabinet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_complement_items  TO cabinet_app;

-- Sem isto o `nextval` do DEFAULT falha para o papel de runtime e a criação
-- morre com "permission denied for sequence": a sequência é objeto próprio, e o
-- GRANT da tabela não a alcança. Foi a armadilha da `0007`.
GRANT USAGE ON SEQUENCE sales_complement_number_seq TO cabinet_app;

ALTER TABLE customer_credits       ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_credits       FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales_complements      ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_complements      FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales_complement_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_complement_items FORCE  ROW LEVEL SECURITY;

CREATE POLICY customer_credits_sel ON customer_credits FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY customer_credits_ins ON customer_credits FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY customer_credits_upd ON customer_credits FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY customer_credits_del ON customer_credits FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY sales_complements_sel ON sales_complements FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_complements_ins ON sales_complements FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_complements_upd ON sales_complements FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_complements_del ON sales_complements FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY sales_complement_items_sel ON sales_complement_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_complement_items_ins ON sales_complement_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_complement_items_upd ON sales_complement_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY sales_complement_items_del ON sales_complement_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
