-- FINANCEIRO nasce: TÍTULO ──< PARCELA ──< BAIXA.
--
-- Trilho G6, FASE B (issue #110). Depende da `0063`, que criou os cadastros de
-- apoio que o título referencia.
--
-- **Uma tabela para os dois lados, não duas em espelho.** O legado tem
-- `contas_apagar`/`contas_receber` com 31 colunas quase idênticas, prefixo
-- `Ctp_`/`Ctr_`, e três tabelas de cada lado — seis no total, e todo relatório
-- que soma os dois mundos faz `UNION`. A colheita mediu a diferença real entre
-- elas: o lado a receber acrescenta recibo, duplicata e a marca de remessa CNAB;
-- o lado a pagar, nada que o outro não tenha. Isso é uma COLUNA de direção, não
-- um esquema paralelo. Uma tabela também é o que faz o fluxo de caixa ser uma
-- consulta em vez de duas, e o que impede as duas metades de divergirem no dia em
-- que uma ganhar campo e a outra não.
--
-- **O que fica de fora, e é dívida declarada, não esquecimento:**
--   - conta bancária, caixa e os lançamentos de `Movimentos`/`Movimento_bancario`
--     (61.046 linhas no legado) — a baixa aqui registra o MODO, não a conta em
--     que o dinheiro caiu. Sem isso não há conciliação bancária nem fluxo de
--     caixa realizado, e os dois são fase própria.
--   - cheque, factoring, crédito de cliente e reserva técnica — satélites do
--     módulo, cada um com tabela e tela próprias no legado.
--   - `TipoContaFinanceira` (OFICIAL × SIMULAÇÃO × APROVISIONAMENTO): o legado
--     guarda título que vale e título que é ensaio na mesma tabela, e TODO
--     relatório filtra por isso. Aqui não existe ainda — tudo que entra é oficial.
--     É a peça que mais barato custa agora e mais caro custa depois.
--   - juros/multa/desconto em PERCENTUAL. O legado tem os seis campos (`_vl` e
--     `_por`) repetidos no título, na parcela E na baixa — três cópias da mesma
--     informação. Aqui o encargo é registrado em VALOR, na baixa, que é o único
--     lugar onde ele é fato e não previsão.

-- Duas sequências, e não uma. O operador conta "CP nº 1" e "CR nº 1" como dois
-- livros — são numerações que não se cruzam na fala de quem usa. Únicas no GRUPO
-- pelo mesmo motivo do pedido e do orçamento: recortadas por empresa, duas
-- empresas teriam o título número 1.
CREATE SEQUENCE financial_payable_number_seq AS bigint START 1;
CREATE SEQUENCE financial_receivable_number_seq AS bigint START 1;

-- ------------------------------------------------------------- o título -----

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — Invoice (Apache-2.0)
-- tomado: um documento a liquidar é UM cabeçalho com partes, tipo e status, e o
--   MESMO desenho serve a pagar e a receber — no OFBiz é `invoiceTypeId` que
--   separa `SALES_INVOICE` de `PURCHASE_INVOICE`, e não duas entidades
-- divergido: sem `InvoiceItem` (a linha de produto da fatura) — o título aqui
--   NASCE do pedido de venda ou do recebimento, e as linhas ficam no documento de
--   origem, que é quem as tem; duplicá-las aqui criaria duas verdades sobre o que
--   foi vendido. `source_type`/`source_id` são o ponteiro para lá
CREATE TABLE financial_titles (
  tenant_id       uuid         NOT NULL REFERENCES tenants (id),
  id              uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- O lado. `payable` = conta a pagar, `receivable` = conta a receber.
  direction       varchar(12)  NOT NULL,
  -- `bigint` porque é contagem; o DTO o publicará como STRING, como o do pedido:
  -- número de documento se lê e se digita, não se soma.
  number          bigint       NOT NULL,
  -- O número do documento de ORIGEM (NF, contrato, recibo) — `Ctp_cod_documento`.
  -- Diferente de `number`, que é a numeração interna do próprio título.
  document_number varchar(40),
  -- **O contraparte, e aqui o legado é o contraexemplo.** Lá o vínculo é
  -- polimórfico por STRING (`Ctp_vinculo` com oito rótulos de texto livre) e o id
  -- não tem FK; um dos ramos junta `funcionario.fun_cpf` — CPF guardado como
  -- FLOAT — contra a coluna do id. Aqui é FK de verdade para `partners`, e os
  -- quatro rótulos que o legado usa para cliente, fornecedor, indicação e
  -- profissional externo são um cadastro só, com flags de papel.
  --
  -- FK SIMPLES: `partners` é da ORGANIZAÇÃO e não tem `tenant_id` a levar junto.
  partner_id      uuid         NOT NULL REFERENCES partners (id),
  -- CONGELADO na emissão, como `orders.customer_name`: renomear a razão social
  -- não pode reescrever o título que já foi cobrado.
  partner_name    varchar(160) NOT NULL,
  -- Os quatro do apoio. FK COMPOSTA nos quatro: são tabelas POR EMPRESA, e sem
  -- `tenant_id` na chave o título da empresa A apontaria para o plano de contas
  -- da B. O RLS filtra LINHA e não valida REFERÊNCIA.
  document_type_id  uuid,
  chart_account_id  uuid,
  cost_center_id    uuid,
  payment_term_id   uuid,
  -- **Origem TIPADA, o mesmo desenho de `stock_movements.source_type` (0035).**
  -- `manual` é lançamento avulso; `sale_order` é o CR que nasce do pedido de
  -- venda; `goods_receipt` é o CP que nasce do recebimento de mercadoria — o
  -- movimento de estoque de compra.
  source_type     varchar(20)  NOT NULL DEFAULT 'manual',
  source_id       uuid,
  issued_at       date         NOT NULL DEFAULT CURRENT_DATE,
  -- **Competência como DATA, não como texto.** `Ctp_MesAnoRef` é `varchar(10)` no
  -- legado, e mês/ano em texto não ordena, não compara e não fecha período.
  -- Sempre o dia 1 do mês de competência, e o CHECK cobra isso.
  competence_month date,
  total_cents     bigint       NOT NULL DEFAULT 0,
  -- `Ctp_status` do legado (A/Q), mais o cancelamento. Documento CANCELA, não se
  -- apaga — é a mesma regra do pedido.
  status          varchar(12)  NOT NULL DEFAULT 'open',
  notes           text,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  updated_at      timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_financial_titles PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_financial_titles_document_type
    FOREIGN KEY (tenant_id, document_type_id) REFERENCES document_types (tenant_id, id),
  CONSTRAINT fk_financial_titles_chart_account
    FOREIGN KEY (tenant_id, chart_account_id) REFERENCES chart_of_accounts (tenant_id, id),
  CONSTRAINT fk_financial_titles_cost_center
    FOREIGN KEY (tenant_id, cost_center_id) REFERENCES cost_centers (tenant_id, id),
  CONSTRAINT fk_financial_titles_payment_term
    FOREIGN KEY (tenant_id, payment_term_id) REFERENCES payment_terms (tenant_id, id),
  CONSTRAINT uq_financial_titles_number UNIQUE (direction, number),
  CONSTRAINT ck_financial_titles_direction
    CHECK (direction IN ('payable', 'receivable')),
  CONSTRAINT ck_financial_titles_status
    CHECK (status IN ('open', 'settled', 'cancelled')),
  CONSTRAINT ck_financial_titles_source_type
    CHECK (source_type IN ('manual', 'sale_order', 'goods_receipt')),
  -- **Tipo e id andam JUNTOS** — o mesmo CHECK da `0035`, e é ele que faz a
  -- origem ser tipada em vez de decorativa: sem ele, `source_type = 'sale_order'`
  -- com `source_id` nulo passaria, e a rastreabilidade viraria rótulo.
  CONSTRAINT ck_financial_titles_source_id
    CHECK ((source_type = 'manual') = (source_id IS NULL)),
  CONSTRAINT ck_financial_titles_total CHECK (total_cents >= 0),
  CONSTRAINT ck_financial_titles_competencia
    CHECK (competence_month IS NULL OR EXTRACT(DAY FROM competence_month) = 1)
);

-- A pergunta que a tela faz: os títulos deste lado, deste status, desta empresa.
CREATE INDEX ix_financial_titles_direcao
  ON financial_titles (tenant_id, direction, status, issued_at);
-- A pergunta do extrato do parceiro.
CREATE INDEX ix_financial_titles_parceiro
  ON financial_titles (tenant_id, partner_id, direction);
-- **"Este pedido já gerou financeiro?" — e a resposta é uma TRAVA, não um índice
-- de consulta.** Gerar o CR duas vezes do mesmo pedido cobra o cliente em dobro,
-- e o segundo título é indistinguível do primeiro para quem olha a tela. Um
-- `SELECT` antes do `INSERT` no código não fecha isso: duas requisições
-- simultâneas passam pelo `SELECT` juntas. O índice único fecha no banco.
--
-- Parcial em `status <> 'cancelled'` porque título CANCELADO libera a origem: o
-- pedido cujo financeiro foi cancelado por engano tem de poder gerar de novo. E
-- parcial em `source_id IS NOT NULL` porque `manual` não tem origem para travar —
-- lançamento avulso pode repetir à vontade, é o operador quem sabe.
CREATE UNIQUE INDEX ux_financial_titles_origem
  ON financial_titles (tenant_id, source_type, source_id)
  WHERE source_id IS NOT NULL AND status <> 'cancelled';

GRANT SELECT, INSERT, UPDATE ON financial_titles TO cabinet_app;
-- Sequência tem GRANT PRÓPRIO, e o da tabela não a alcança. Foi a armadilha da
-- `0007`, e a `0016` a documenta.
GRANT USAGE ON SEQUENCE financial_payable_number_seq TO cabinet_app;
GRANT USAGE ON SEQUENCE financial_receivable_number_seq TO cabinet_app;

ALTER TABLE financial_titles ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_titles FORCE ROW LEVEL SECURITY;

CREATE POLICY financial_titles_sel ON financial_titles FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_titles_ins ON financial_titles FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_titles_upd ON financial_titles FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_titles_del ON financial_titles FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------------------------ a parcela -----

-- fonte: propria — `contas_apagar_det`/`contas_receber_det` do legado (42.161 e
--   18.555 linhas); o OFBiz não parcela a fatura, ele emite N faturas, e isso
--   perderia o título como unidade que o operador enxerga
-- tomado: nenhum
-- divergido: nenhum
CREATE TABLE financial_installments (
  tenant_id       uuid        NOT NULL REFERENCES tenants (id),
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  title_id        uuid        NOT NULL,
  -- 1-based. É o "2/3" que aparece no boleto.
  sequence        smallint    NOT NULL,
  -- **A data que manda em tudo**: filtro de tela, fluxo de caixa e o previsto do
  -- DRE. É por ela que o índice principal desta tabela existe.
  due_date        date        NOT NULL,
  amount_cents    bigint      NOT NULL,
  -- Quanto do PRINCIPAL já foi amortizado. Juros, multa e desconto não entram
  -- aqui — eles são da baixa, e somá-los ao principal faria a parcela parecer
  -- quitada por um valor que não é o dela.
  settled_cents   bigint      NOT NULL DEFAULT 0,
  -- O modo PREVISTO desta parcela (`Mdo_codigo` na parcela do legado). O modo
  -- REALIZADO é o da baixa, e os dois divergem o tempo todo — previsto é boleto,
  -- realizado é PIX.
  payment_mode_id uuid,
  document_number varchar(40),
  -- **Coluna GERADA, e é por isso que ela não pode divergir.** Manter o status
  -- por UPDATE no código significa que um caminho que esqueça de atualizá-lo
  -- deixa parcela paga aparecendo como aberta — e o sintoma é uma cobrança
  -- indevida, não um erro. Aqui o banco calcula, e não há caminho que escape.
  status          varchar(10) GENERATED ALWAYS AS (
                    CASE WHEN settled_cents >= amount_cents THEN 'settled' ELSE 'open' END
                  ) STORED,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_financial_installments PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_financial_installments_title
    FOREIGN KEY (tenant_id, title_id) REFERENCES financial_titles (tenant_id, id),
  CONSTRAINT fk_financial_installments_mode
    FOREIGN KEY (tenant_id, payment_mode_id) REFERENCES payment_modes (tenant_id, id),
  CONSTRAINT uq_financial_installments_seq UNIQUE (tenant_id, title_id, sequence),
  CONSTRAINT ck_financial_installments_seq CHECK (sequence >= 1),
  -- Parcela de valor zero não é parcela.
  CONSTRAINT ck_financial_installments_valor CHECK (amount_cents > 0),
  -- **A trava que torna a baixa parcial segura no BANCO, não no código.** Sem o
  -- teto, duas baixas concorrentes sobre a mesma parcela amortizariam mais do que
  -- ela vale, e a diferença apareceria como saldo negativo num relatório meses
  -- depois. Com ele, a segunda estoura.
  CONSTRAINT ck_financial_installments_baixado
    CHECK (settled_cents >= 0 AND settled_cents <= amount_cents)
);

-- **O índice do módulo.** "O que vence entre estas duas datas" é a consulta de
-- toda tela de financeiro, dos dois relatórios básicos e do fluxo de caixa.
CREATE INDEX ix_financial_installments_vencimento
  ON financial_installments (tenant_id, due_date, status);
CREATE INDEX ix_financial_installments_titulo
  ON financial_installments (tenant_id, title_id, sequence);

GRANT SELECT, INSERT, UPDATE, DELETE ON financial_installments TO cabinet_app;

ALTER TABLE financial_installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_installments FORCE ROW LEVEL SECURITY;

CREATE POLICY financial_installments_sel ON financial_installments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_installments_ins ON financial_installments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_installments_upd ON financial_installments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_installments_del ON financial_installments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- -------------------------------------------------------------- a baixa -----

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — PaymentApplication (Apache-2.0)
-- tomado: a liquidação é LINHA PRÓPRIA ligando dinheiro a documento, e não uma
--   coluna `pago_em` na parcela — é isso que permite N baixas na mesma parcela
--   (pagamento parcial) sem mudar o esquema, e é o que o legado também faz
--   (41.981 baixas para 42.161 parcelas: o modelo suporta, a operação quase não
--   usa)
-- divergido: sem `Payment` como entidade separada do `PaymentApplication` — no
--   OFBiz um pagamento pode ser rateado entre várias faturas, e aqui a baixa
--   pertence a UMA parcela. O lote (`batch_id`) agrupa baixas para o operador,
--   não rateia valor entre elas
CREATE TABLE financial_settlements (
  tenant_id       uuid        NOT NULL REFERENCES tenants (id),
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  installment_id  uuid        NOT NULL,
  settled_on      date        NOT NULL DEFAULT CURRENT_DATE,
  -- Quanto do PRINCIPAL esta baixa amortiza. Os três encargos abaixo NÃO entram
  -- neste número, e é essa separação que faz o saldo da parcela continuar sendo
  -- o que se deve, e não o que se pagou.
  amount_cents    bigint      NOT NULL,
  -- Juros e multa AUMENTAM o desembolso; desconto o reduz. Todos em centavos,
  -- todos fato consumado — o legado guarda os seis campos (valor e percentual) em
  -- três níveis, e o percentual é sempre recomputável a partir do valor.
  interest_cents  bigint      NOT NULL DEFAULT 0,
  fine_cents      bigint      NOT NULL DEFAULT 0,
  discount_cents  bigint      NOT NULL DEFAULT 0,
  -- O que de fato saiu (ou entrou) do caixa. GERADA porque é a soma dos quatro
  -- acima e nada mais — mantê-la por código criaria uma quinta coluna capaz de
  -- discordar das outras quatro.
  paid_cents      bigint      GENERATED ALWAYS AS
                    (amount_cents + interest_cents + fine_cents - discount_cents) STORED,
  -- O modo REALIZADO. Obrigatório: baixa sem dizer por onde o dinheiro andou não
  -- concilia com nada.
  payment_mode_id uuid        NOT NULL,
  -- **A quitação em lote.** `LotePagCtPag` no legado. Todas as baixas de uma
  -- mesma operação em lote compartilham o id, e é por ele que a operação se
  -- enxerga inteira depois — inclusive para estornar.
  batch_id        uuid,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_financial_settlements PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_financial_settlements_installment
    FOREIGN KEY (tenant_id, installment_id) REFERENCES financial_installments (tenant_id, id),
  CONSTRAINT fk_financial_settlements_mode
    FOREIGN KEY (tenant_id, payment_mode_id) REFERENCES payment_modes (tenant_id, id),
  CONSTRAINT ck_financial_settlements_valor CHECK (amount_cents > 0),
  CONSTRAINT ck_financial_settlements_encargos
    CHECK (interest_cents >= 0 AND fine_cents >= 0 AND discount_cents >= 0)
);

-- "O que foi pago no período" — os dois relatórios básicos e o caixa realizado.
CREATE INDEX ix_financial_settlements_data
  ON financial_settlements (tenant_id, settled_on);
CREATE INDEX ix_financial_settlements_parcela
  ON financial_settlements (tenant_id, installment_id);
-- Parcial: a maioria das baixas é individual e não tem lote. Índice cheio aqui
-- indexaria NULL em quase toda linha.
CREATE INDEX ix_financial_settlements_lote
  ON financial_settlements (tenant_id, batch_id) WHERE batch_id IS NOT NULL;

-- **Append-only por GRANT, o mesmo padrão de `stock_movements` e `audit_log`.**
-- Baixa é fato consumado: o dinheiro andou. Corrigir uma baixa errada é ESTORNAR
-- — uma linha nova que a desfaz —, não reescrever a que existe, porque reescrever
-- apaga a evidência de que o erro aconteceu. Sem `UPDATE` e sem `DELETE` no
-- GRANT, o caminho errado nem existe; o estorno entra quando o contrato o
-- declarar, e não pode ser inventado antes.
GRANT SELECT, INSERT ON financial_settlements TO cabinet_app;

ALTER TABLE financial_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_settlements FORCE ROW LEVEL SECURITY;

CREATE POLICY financial_settlements_sel ON financial_settlements FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_settlements_ins ON financial_settlements FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_settlements_upd ON financial_settlements FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY financial_settlements_del ON financial_settlements FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------- o pedido passa a dizer COMO se paga --------

-- **Sem esta coluna o DoD não tem sujeito.** "Pedido com 3 parcelas → CR com 3
-- parcelas nas datas certas" exige que o PEDIDO carregue a condição; recebê-la
-- por parâmetro na hora de gerar o financeiro faria a mesma venda produzir
-- planos diferentes conforme quem chamasse, e a origem do número deixaria de
-- ser auditável.
--
-- `NULL` é caso REAL e não ausência de dado: pedido à vista não tem condição, e
-- a geração o trata como parcela única vencendo na emissão.
--
-- FK COMPOSTA porque as duas são tabelas por empresa — sem `tenant_id` na chave,
-- o pedido da empresa A parcelaria pela condição da B.
--
-- **A coluna JÁ EXISTE, e não é reescrita aqui.** A `0048` (pagamento do
-- documento) a criou com o MESMO nome, o MESMO tipo e a MESMA constraint
-- (`fk_orders_payment_term`, composta por `(tenant_id, payment_term_id)`) — os
-- dois trilhos chegaram à mesma coluna a partir do mesmo `PaymentTermDto`, e o
-- `ADD COLUMN` repetido falha em `column already exists`.
--
-- O parágrafo acima continua valendo palavra por palavra: o pedido carrega a
-- condição, `NULL` é o à vista, e a FK é composta porque as duas tabelas são por
-- empresa. O que mudou é só quem escreveu a linha primeiro.
--
-- Este trilho a LÊ (`lerPedidoDoTitulo`, em `titulos.ts`) para gerar as parcelas
-- do contas a receber — que é a metade que a `0048` não fez.
--
-- **Ainda não sai nem entra pela API.** `OrderDto` não declara `paymentTermId`, e
-- o serializador do Fastify apaga em silêncio o que não está no schema da
-- resposta. Expor exige PR no `cabinet-erp-web` — registrado na issue #110.
