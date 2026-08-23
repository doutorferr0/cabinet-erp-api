-- Participação e comissão: quem ganha da venda, quanto, e quando isso vira dinheiro.
--
-- Até aqui o documento de venda tinha UM `salesperson_id` e UM `professional_id`,
-- os dois como referência solta no cabeçalho. O legado Softlux não cabe nisso, e
-- não é opinião: `VendaAtendente` tem **37.707 linhas para 34.136 vendas** — N
-- atendentes por documento é o caso COMUM de lá, não a exceção. E a participação
-- do profissional externo não é um percentual: `VendaIndicacaoGrupProd` tem
-- **232.415 linhas**, 6,7 por (documento × profissional), porque o percentual é
-- por GRUPO DE PRODUTO e, dentro do grupo, por FAIXA DE DESCONTO.
--
-- ---------------------------------------------------------------------------
-- POR QUE ESTA MIGRAÇÃO ENTRA SEM ROTA NENHUMA
--
-- O contrato (`contracts/openapi-v1.json`, cópia da `main` do `cabinet-erp-web`)
-- não declara participação, comissão, apuração nem fechamento: medido em
-- 22/08/2026 sobre os 90 caminhos da `main` do web — zero caminhos casando
-- `commission|participation|attendant|closing|earning|payout`, e `salespersonId`
-- aparece 7 vezes, sempre singular. Pela REGRA DA FASE, rota que não está no
-- contrato não existe.
--
-- O bloqueio do contrato impede a ROTA. Não impede o schema, o isolamento nem a
-- bateria — que é onde mora o risco terminal. Precedente no repositório: a `0034`
-- (serviço) entrou assim, com a dívida na issue #101. Aqui a dívida está na
-- **#118**, e a FASE A (contrato, no `cabinet-erp-web`) está atrás da web#300 na
-- fila serial do contrato.
-- ---------------------------------------------------------------------------
--
-- ## O QUE A FASE 0 (issue #118) DECIDIU, E AQUI É LEI
--
-- 1. **Não existe flag de "RT automática" para portar.** `Ven_RtAutomatico` e
--    `Ven_RtCalcular` aparecem ZERO vezes no corpus completo de SQL do executável
--    (2.137 SELECT · 857 UPDATE · 666 INSERT · 129 DELETE): são colunas que o
--    programa só sabe LER. O parâmetro `Par_RTautomatico` liga o CÁLCULO da
--    participação (o rótulo do checkbox é `Calcular Automaticamente a Part.`),
--    nunca prometeu carimbar a venda. Por isso nenhuma coluna daqui guarda
--    "automático": o automático é propriedade do cálculo, que mora no servidor.
--
-- 2. **O `operador` não é sinal aritmético — é comparação contra o DESCONTO da
--    venda.** Três evidências, todas medidas: a PK das três tabelas de faixa
--    inclui o PRÓPRIO percentual (várias faixas por grupo, não uma);
--    `sql-por-tela.sql:169` casa `VendaIndicacaoGrupProd.*` com
--    `Venda.Ven_DescontoPorc` na mesma consulta; e o irmão explícito
--    `ComissaoPremiacaoCond.ComPreCond_SimbDesc char(2)` ao lado de
--    `ComPreCond_Desconto`. Leitura: **quanto mais desconto o vendedor dá, menor
--    a participação.** Confiança MÉDIA — vem da forma, não do dado —, e é por
--    isso que `operator` é coluna e não regra fixa em código: o dia em que o caso
--    real do user (item do DoD da #118) disser outra coisa, muda linha, não DDL.
--
-- 3. **A chave da idempotência já existe no legado, e não se inventa outra.** O
--    título de RT é `contas_apagar` com `Tpd_codigo = 1004` (tipo RESERVADO do
--    sistema: 1001–1007 são excluídos da lista escolhível) e
--    `Ctp_cod_documento = Reserva_tecnica.Ret_codigo`. O par (tipo reservado, id
--    do lançamento) vira aqui `(source_type, source_id)` em
--    `commission_closing_entries`, com índice único POR EMPRESA.
--
-- 4. **A participação é registrada em quase todo documento; o pagamento, em um
--    décimo.** 34.666 `VendaIndicacao` para 34.136 vendas, mas só 1.212
--    `Reserva_tecnica` contra 11.103 pedidos (10,9%). Mesmo com o checkbox
--    ligado, o passo que gera título foi decisão humana, uma a uma. Daí o
--    desenho: participação nasce COM o documento, `technical_reserves` é
--    lançamento SEPARADO, e o fechamento é ato próprio.
--
-- 5. **`CreditoIndicacao` (1 linha contra 1.212 RTs) não entra.** Tela existe,
--    operação não. Portar seria repetir o `Ven_RtAutomatico`.
--
-- ## AS ESCALAS, que são as MESMAS de `src/modules/orcamento/calculo.ts`
--
--   dinheiro    centavos, `bigint`. Float em dinheiro é veto do projeto.
--   percentual  inteiro com QUATRO casas implícitas: `10000` = 1%, `1000000` = 100%
--
-- Percentual em `numeric` seria tentador e está errado pelo mesmo motivo que o
-- dinheiro: a conta anda em `BigInt` no servidor, e trocar de tipo no meio do
-- caminho é onde o centavo some. `order_items.discount_percent` já é essa escala
-- desde a `0007` — a comparação do operador é entre DOIS inteiros da mesma
-- escala, sem conversão nenhuma.

-- ------------------------------------------- o perfil: faixas de comissão ---

-- fonte: Medusa packages/modules/pricing/src/models/ — PriceRule (MIT)
-- tomado: a condição é LINHA própria com OPERADOR (`operator` + valor comparado),
--   não coluna de faixa fixa no cadastro — várias regras para o mesmo alvo, e
--   quem escolhe é a comparação em tempo de cálculo
-- divergido: o alvo aqui é (pessoa, grupo de produto) e o valor comparado é o
--   DESCONTO da venda, não atributo de carrinho; sem o `price_set` intermediário
--   do Medusa, que só ganha sentido com moeda e canal. Fica a dívida: vigência
--   (`valid_from`/`valid_to`) NÃO existe nesta tabela, e o legado tem
--   (`IndicacaoGrupProd` não, mas `ComissaoPremiacao` sim) — perfil trocado hoje
--   valeria para apuração de ontem, e é por isso que o documento CONGELA a sua
--   cópia em `order_participant_tiers`. Sem o congelamento, isto seria defeito.
CREATE TABLE commission_tiers (
  tenant_id         uuid         NOT NULL REFERENCES tenants (id),
  id                uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- Exatamente UM dos dois. Colaborador (`ComissaoPremiacaoGrup`) e profissional
  -- externo (`IndicacaoGrupProd`) são tabelas separadas no legado e carregam o
  -- MESMO trio percentual/desconto/operador — separar aqui duplicaria o motor de
  -- cálculo, que é a única parte onde errar custa dinheiro. `employees` e
  -- `partners` são cadastro da ORGANIZAÇÃO (sem `tenant_id`), então a FK é
  -- simples nos dois casos; o que é POR EMPRESA é o percentual, e é esta linha.
  employee_id       uuid         REFERENCES employees (id) ON DELETE CASCADE,
  partner_id        uuid         REFERENCES partners (id) ON DELETE CASCADE,
  -- O grupo do produto é TEXTO, e não FK, porque é assim que ele já vive no
  -- documento: `order_items.product_group varchar(60)`, congelado na linha desde
  -- a `0016`. Uma FK aqui casaria com um cadastro que o item não guarda, e o
  -- cálculo teria de adivinhar o grupo de um item vendido há dois anos.
  -- NULO = faixa GERAL, a que vale para grupo sem linha própria.
  product_group     varchar(60),
  -- Percentual da participação, 4 casas implícitas (`1000000` = 100%).
  percent           integer      NOT NULL,
  -- O desconto CONTRA o qual o operador compara — a metade que dá sentido ao
  -- `percent`. Mesma escala de `order_items.discount_percent`.
  discount_percent  integer      NOT NULL DEFAULT 0,
  -- `ComPreCond_SimbDesc char(2)` do legado, com o vocabulário fechado. Texto
  -- livre aqui produziria `=>` num cadastro e faixa que nunca casa em produção,
  -- sem erro nenhum na hora de gravar.
  operator          varchar(2)   NOT NULL DEFAULT '<=',
  active            boolean      NOT NULL DEFAULT true,
  created_at        timestamptz  NOT NULL DEFAULT now(),
  updated_at        timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_commission_tiers PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_commission_tiers_uma_pessoa
    CHECK (num_nonnulls(employee_id, partner_id) = 1),
  CONSTRAINT ck_commission_tiers_percent
    CHECK (percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_commission_tiers_desconto
    CHECK (discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_commission_tiers_operator
    CHECK (operator IN ('>=', '<=', '>', '<', '='))
);

-- `NULLS NOT DISTINCT` é o ponto: `product_group` e a pessoa não escolhida são
-- NULOS, e o UNIQUE clássico deixaria passar a MESMA faixa duas vezes — duas
-- linhas idênticas com percentuais diferentes fazem o cálculo depender da ordem
-- de leitura, que é o defeito que ninguém reproduz.
CREATE UNIQUE INDEX ux_commission_tiers_condicao
  ON commission_tiers (tenant_id, employee_id, partner_id, product_group, operator, discount_percent)
  NULLS NOT DISTINCT;
CREATE INDEX ix_commission_tiers_colaborador
  ON commission_tiers (tenant_id, employee_id) WHERE employee_id IS NOT NULL;
CREATE INDEX ix_commission_tiers_profissional
  ON commission_tiers (tenant_id, partner_id) WHERE partner_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON commission_tiers TO cabinet_app;

ALTER TABLE commission_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_tiers FORCE ROW LEVEL SECURITY;

CREATE POLICY commission_tiers_sel ON commission_tiers FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_tiers_ins ON commission_tiers FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_tiers_upd ON commission_tiers FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_tiers_del ON commission_tiers FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- --------------------------------- quem participa da venda (N, congelado) ---

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — OrderRole (Apache-2.0)
-- tomado: quem participa do pedido é LINHA por (pedido, papel, pessoa) — N
--   pessoas no mesmo papel sem nenhuma coluna nova no cabeçalho, que é
--   exatamente o que `orders.salesperson_id` singular não sabe fazer
-- divergido: `roleTypeId` aberto de lá vira vocabulário FECHADO de dois valores
--   (`attendant`, `professional`), porque o percentual só tem leitura para esses
--   dois; e a linha carrega `percent`/`is_principal`, que o OrderRole não tem —
--   vêm de `VendaAtendente`/`VendaIndicacao`, o par medido do legado
--   (`Porcentagem`, `Principal`, `DtVigencia`), que têm o MESMO formato nas duas.
--   Fica a dívida: só o PEDIDO ganha participantes, não o orçamento. O legado
--   carrega a participação desde o `ORC` (`TpDoc` ∈ ORC/PRO/AUT/DEM/PST), e a
--   conversão orçamento→pedido daqui NÃO copia participante nenhum — quando o
--   contrato publicar a aba, é isto que precisa entrar junto.
CREATE TABLE order_participants (
  tenant_id     uuid         NOT NULL REFERENCES tenants (id),
  id            uuid         NOT NULL DEFAULT gen_random_uuid(),
  order_id      uuid         NOT NULL,
  role          varchar(12)  NOT NULL,
  employee_id   uuid         REFERENCES employees (id),
  partner_id    uuid         REFERENCES partners (id),
  -- Percentual GERAL da pessoa neste documento — o `Porcentagem` de
  -- `VendaAtendente`/`VendaIndicacao`. As faixas por grupo, quando existem,
  -- ganham dele em `order_participant_tiers`; sem faixa, é este que vale.
  percent       integer      NOT NULL,
  -- `Principal` do legado: entre N atendentes, um responde pela venda. Não é o
  -- que paga mais — é o que aparece na consulta e nos relatórios.
  is_principal  boolean      NOT NULL DEFAULT false,
  -- `DtVigencia`. Vive aqui, e não no perfil, porque é a data em que ESTA
  -- participação passou a valer neste documento — a transferência de profissional
  -- (`TransfIndicacao`, e o contrato do web já tem
  -- `POST /api/orders/{id}/professional`) é o caso que a usa.
  valid_from    date,
  created_at    timestamptz  NOT NULL DEFAULT now(),
  updated_at    timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_order_participants PRIMARY KEY (tenant_id, id),
  -- FK COMPOSTA: o participante da empresa A não pende do pedido da empresa B.
  -- O RLS filtra LINHA e não valida REFERÊNCIA — sem o `tenant_id` na chave
  -- estrangeira este é exatamente o buraco que sobra.
  CONSTRAINT fk_order_participants_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_order_participants_role
    CHECK (role IN ('attendant', 'professional')),
  -- Atendente é COLABORADOR, profissional é PARCEIRO. O par é o que impede um
  -- atendente externo de aparecer no relatório de vendedor, e vice-versa.
  CONSTRAINT ck_order_participants_pessoa_do_papel
    CHECK (
      (role = 'attendant'    AND employee_id IS NOT NULL AND partner_id IS NULL) OR
      (role = 'professional' AND partner_id  IS NOT NULL AND employee_id IS NULL)
    ),
  CONSTRAINT ck_order_participants_percent
    CHECK (percent BETWEEN 0 AND 1000000)
);

-- A mesma pessoa não entra duas vezes no mesmo papel do mesmo documento.
CREATE UNIQUE INDEX ux_order_participants_pessoa
  ON order_participants (tenant_id, order_id, role, employee_id, partner_id)
  NULLS NOT DISTINCT;
-- Um principal por papel, por documento — índice PARCIAL, que é a regra e não a
-- convenção (precedente: `ux_stock_locations_default`, da `0030`).
CREATE UNIQUE INDEX ux_order_participants_principal
  ON order_participants (tenant_id, order_id, role) WHERE is_principal;
CREATE INDEX ix_order_participants_documento
  ON order_participants (tenant_id, order_id);
-- A pergunta da apuração: "o que esta pessoa ganhou no período?" — sem estes
-- índices ela varre a tabela inteira por pessoa.
CREATE INDEX ix_order_participants_colaborador
  ON order_participants (tenant_id, employee_id) WHERE employee_id IS NOT NULL;
CREATE INDEX ix_order_participants_profissional
  ON order_participants (tenant_id, partner_id) WHERE partner_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON order_participants TO cabinet_app;

ALTER TABLE order_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_participants FORCE ROW LEVEL SECURITY;

CREATE POLICY order_participants_sel ON order_participants FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_participants_ins ON order_participants FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_participants_upd ON order_participants FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_participants_del ON order_participants FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------ a faixa congelada dentro do documento -------

-- fonte: Medusa packages/modules/pricing/src/models/ — PriceRule (MIT)
-- tomado: a mesma forma condição-com-operador da `commission_tiers`, agora
--   COPIADA para dentro do documento — regra que decide dinheiro tem de ser
--   legível depois, e o perfil de amanhã não pode reescrever a apuração de ontem
-- divergido: sem `price_set`, sem prioridade explícita — o desempate aqui é a
--   faixa MAIS RESTRITIVA que casa, decidido em `src/modules/comissoes/faixas.ts`
--   e não numa coluna de ordem que alguém mantém à mão
CREATE TABLE order_participant_tiers (
  tenant_id         uuid         NOT NULL REFERENCES tenants (id),
  participant_id    uuid         NOT NULL,
  -- NOT NULL, ao contrário de `commission_tiers`: aqui a faixa é SEMPRE por
  -- grupo, porque o percentual geral já mora em `order_participants.percent`.
  -- Nulo em coluna de chave primária não existe, e inventar `''` para "geral"
  -- faria a comparação com `order_items.product_group` casar por acidente.
  product_group     varchar(60)  NOT NULL,
  operator          varchar(2)   NOT NULL,
  discount_percent  integer      NOT NULL,
  percent           integer      NOT NULL,
  created_at        timestamptz  NOT NULL DEFAULT now(),
  -- A PK inclui a CONDIÇÃO inteira (grupo + operador + desconto), e não o
  -- percentual como no legado (`Ret_codigo, GrupoProduto_Codigo, RetGProd_PorcRT`).
  -- Lá, duas faixas com a mesma condição e percentuais diferentes eram legais e o
  -- resultado dependia da ordem de leitura. Aqui a condição é única e o
  -- percentual é o que ela devolve — que é o que uma faixa é.
  CONSTRAINT pk_order_participant_tiers
    PRIMARY KEY (tenant_id, participant_id, product_group, operator, discount_percent),
  CONSTRAINT fk_order_participant_tiers_participant
    FOREIGN KEY (tenant_id, participant_id) REFERENCES order_participants (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT ck_order_participant_tiers_operator
    CHECK (operator IN ('>=', '<=', '>', '<', '=')),
  CONSTRAINT ck_order_participant_tiers_percent
    CHECK (percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_order_participant_tiers_desconto
    CHECK (discount_percent BETWEEN 0 AND 1000000)
);

CREATE INDEX ix_order_participant_tiers_participante
  ON order_participant_tiers (tenant_id, participant_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON order_participant_tiers TO cabinet_app;

ALTER TABLE order_participant_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_participant_tiers FORCE ROW LEVEL SECURITY;

CREATE POLICY order_participant_tiers_sel ON order_participant_tiers FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_participant_tiers_ins ON order_participant_tiers FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_participant_tiers_upd ON order_participant_tiers FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_participant_tiers_del ON order_participant_tiers FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------ o lançamento de Reserva Técnica --

-- fonte: propria — `Reserva_tecnica` do Softlux, medida na issue #118 (1.212
--   linhas contra 11.103 pedidos)
-- tomado: nenhum — não há projeto de referência com Reserva Técnica; é instituto
--   do mercado de iluminação brasileiro (o profissional que especifica ganha
--   participação sobre a venda), e o que existe de forma externa é o título a
--   pagar que ele gera, que é o G6
-- divergido: nenhum
CREATE TABLE technical_reserves (
  tenant_id      uuid         NOT NULL REFERENCES tenants (id),
  id             uuid         NOT NULL DEFAULT gen_random_uuid(),
  order_id       uuid         NOT NULL,
  -- O profissional externo. É PARCEIRO (`is_professional`), nunca colaborador:
  -- comissão de colaborador é o outro trilho do legado (`FechamentoComissao`), e
  -- ele não gera RT.
  partner_id     uuid         NOT NULL REFERENCES partners (id),
  -- `Ret_tipo` do legado, que o próprio SQL de lá discrimina em dois:
  -- `update … ParSV_serie='1' where Ret_tipo='PROJETO'` / `'2' where <> 'PROJETO'`.
  kind           varchar(12)  NOT NULL DEFAULT 'project',
  -- `Ret_situacao = 'ATIVO'`. Cancelado fica na tabela: lançamento que virou (ou
  -- quase virou) dinheiro não se apaga — some do relatório e sobra na auditoria.
  status         varchar(10)  NOT NULL DEFAULT 'active',
  -- **Os valores vêm QUEBRADOS por natureza, e é achado medido:**
  -- `Ret_tec_luminaria` / `_materiais` / `_servico` / `_total`. A participação é
  -- apurada por natureza de item, não sobre um total só — um total único aqui
  -- perderia a informação que o legado guardou em quatro colunas. Aqui são duas,
  -- porque é o que o documento do Cabinet sabe separar hoje: `order_items`
  -- (produto) e `order_service_items` (serviço, `0034`). Luminária × material é
  -- distinção de GRUPO de produto, e mora em `product_group`.
  product_cents  bigint       NOT NULL DEFAULT 0,
  service_cents  bigint       NOT NULL DEFAULT 0,
  total_cents    bigint       NOT NULL DEFAULT 0,
  issued_at      date         NOT NULL DEFAULT CURRENT_DATE,
  note           varchar(200),
  created_at     timestamptz  NOT NULL DEFAULT now(),
  updated_at     timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_technical_reserves PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_technical_reserves_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT ck_technical_reserves_kind
    CHECK (kind IN ('project', 'standalone')),
  CONSTRAINT ck_technical_reserves_status
    CHECK (status IN ('active', 'cancelled')),
  CONSTRAINT ck_technical_reserves_nao_negativo
    CHECK (product_cents >= 0 AND service_cents >= 0 AND total_cents >= 0),
  -- O total é a SOMA, conferida pelo banco. O legado guardava as quatro colunas
  -- independentes e nada garantia que fechassem; divergência ali aparece como
  -- título a pagar com valor que ninguém consegue explicar a partir do relatório.
  CONSTRAINT ck_technical_reserves_total
    CHECK (total_cents = product_cents + service_cents)
);

-- **Um lançamento ATIVO por (venda, profissional)** — parcial de propósito: o
-- cancelado sai da unicidade, senão cancelar um lançamento errado deixaria o
-- documento sem caminho de volta.
CREATE UNIQUE INDEX ux_technical_reserves_ativa
  ON technical_reserves (tenant_id, order_id, partner_id) WHERE status = 'active';
CREATE INDEX ix_technical_reserves_documento
  ON technical_reserves (tenant_id, order_id);
-- A consulta da apuração: por profissional, no período.
CREATE INDEX ix_technical_reserves_profissional
  ON technical_reserves (tenant_id, partner_id, issued_at);

-- Sem DELETE: RT se CANCELA (`status`), não se apaga.
GRANT SELECT, INSERT, UPDATE ON technical_reserves TO cabinet_app;

ALTER TABLE technical_reserves ENABLE ROW LEVEL SECURITY;
ALTER TABLE technical_reserves FORCE ROW LEVEL SECURITY;

CREATE POLICY technical_reserves_sel ON technical_reserves FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY technical_reserves_ins ON technical_reserves FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY technical_reserves_upd ON technical_reserves FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY technical_reserves_del ON technical_reserves FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------------- o fechamento do período --

-- fonte: propria — `FechamentoComissao(MesAno, dataInicial, dataFinal, Situacao,
--   ContaUnica)` do Softlux, 7 linhas medidas na issue #118
-- tomado: nenhum
-- divergido: nenhum
CREATE TABLE commission_closings (
  tenant_id     uuid         NOT NULL REFERENCES tenants (id),
  id            uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- `dataInicial`/`dataFinal`. O `MesAno` do legado NÃO entra: mês é um caso
  -- particular de período, e guardar os dois deixaria a pergunta "qual manda?"
  -- para quem lê o relatório.
  period_start  date         NOT NULL,
  period_end    date         NOT NULL,
  -- `Situacao`. **É este campo que o refechamento consulta**: fechar duas vezes o
  -- mesmo período tem de responder Problem Details, nunca duplicar título.
  status        varchar(10)  NOT NULL DEFAULT 'open',
  closed_at     timestamptz,
  closed_by     uuid         REFERENCES employees (id),
  created_at    timestamptz  NOT NULL DEFAULT now(),
  updated_at    timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_commission_closings PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_commission_closings_status
    CHECK (status IN ('open', 'closed')),
  CONSTRAINT ck_commission_closings_periodo
    CHECK (period_end >= period_start),
  -- Fechado sem data de fechamento é estado que não existe no mundo.
  CONSTRAINT ck_commission_closings_carimbo
    CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);

-- **Um fechamento por período, por empresa.** É a primeira das duas guardas de
-- idempotência: a segunda, mais forte, está em `commission_closing_entries`.
CREATE UNIQUE INDEX ux_commission_closings_periodo
  ON commission_closings (tenant_id, period_start, period_end);
CREATE INDEX ix_commission_closings_situacao
  ON commission_closings (tenant_id, status, period_end);

-- Sem DELETE: período fechado é passado.
GRANT SELECT, INSERT, UPDATE ON commission_closings TO cabinet_app;

ALTER TABLE commission_closings ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_closings FORCE ROW LEVEL SECURITY;

CREATE POLICY commission_closings_sel ON commission_closings FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_closings_ins ON commission_closings FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_closings_upd ON commission_closings FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_closings_del ON commission_closings FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- --------------------------------------- a linha do fechamento (o que paga) --

-- fonte: propria — `contas_apagar` com `Tpd_codigo = 1004` e
--   `Ctp_cod_documento = Reserva_tecnica.Ret_codigo`, medido na issue #118
--   (`sql-do-codigo.sql:2747`, `sql-por-tela.sql:10193`)
-- tomado: nenhum
-- divergido: nenhum
CREATE TABLE commission_closing_entries (
  tenant_id     uuid         NOT NULL REFERENCES tenants (id),
  id            uuid         NOT NULL DEFAULT gen_random_uuid(),
  closing_id    uuid         NOT NULL,
  employee_id   uuid         REFERENCES employees (id),
  partner_id    uuid         REFERENCES partners (id),
  -- **A chave natural do legado, transportada.** Lá o par era (tipo de documento
  -- RESERVADO do sistema, id do lançamento); aqui é (`source_type`,`source_id`),
  -- com o mesmo papel: dizer QUAL fato gerou este pagamento, de um jeito que a
  -- segunda tentativa reconheça. Mesma forma de `stock_movements.source_type` /
  -- `source_id` (`0035`) — o vínculo é tipado, e o par anda junto.
  source_type   varchar(20)  NOT NULL,
  source_id     uuid         NOT NULL,
  -- A base sobre a qual o percentual incidiu, e o percentual aplicado. Guardar os
  -- três (base, percentual, valor) é o que permite conferir a conta um ano
  -- depois sem reprocessar nada — e é o que o relatório do legado não tinha.
  base_cents    bigint       NOT NULL,
  percent       integer      NOT NULL,
  amount_cents  bigint       NOT NULL,
  created_at    timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_commission_closing_entries PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_commission_closing_entries_closing
    FOREIGN KEY (tenant_id, closing_id) REFERENCES commission_closings (tenant_id, id),
  CONSTRAINT ck_commission_closing_entries_uma_pessoa
    CHECK (num_nonnulls(employee_id, partner_id) = 1),
  CONSTRAINT ck_commission_closing_entries_source
    CHECK (source_type IN ('order', 'technical_reserve')),
  CONSTRAINT ck_commission_closing_entries_valores
    CHECK (base_cents >= 0 AND amount_cents >= 0 AND percent BETWEEN 0 AND 1000000)
);

-- **A GUARDA DA IDEMPOTÊNCIA, e ela é do BANCO.** O mesmo fato não paga a mesma
-- pessoa duas vezes, nem em outro fechamento: o índice NÃO inclui `closing_id`,
-- de propósito. Fosse por fechamento, refechar um período com datas ligeiramente
-- diferentes pagaria tudo de novo — que é exatamente o acidente que a #118 mandou
-- prevenir. Quem tenta recebe erro de unicidade, e o handler transforma em
-- Problem Details.
CREATE UNIQUE INDEX ux_commission_closing_entries_origem
  ON commission_closing_entries (tenant_id, source_type, source_id, employee_id, partner_id)
  NULLS NOT DISTINCT;
CREATE INDEX ix_commission_closing_entries_fechamento
  ON commission_closing_entries (tenant_id, closing_id);

-- **Append-only por GRANT**, como `audit_log`: linha de fechamento é o registro
-- de que alguém foi pago. Correção se faz com fechamento novo, nunca reescrevendo
-- o que já foi apurado.
GRANT SELECT, INSERT ON commission_closing_entries TO cabinet_app;

ALTER TABLE commission_closing_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_closing_entries FORCE ROW LEVEL SECURITY;

CREATE POLICY commission_closing_entries_sel ON commission_closing_entries FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_closing_entries_ins ON commission_closing_entries FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_closing_entries_upd ON commission_closing_entries FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY commission_closing_entries_del ON commission_closing_entries FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
