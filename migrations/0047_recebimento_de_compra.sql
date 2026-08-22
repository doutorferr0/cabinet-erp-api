-- O RECEBIMENTO: a nota do fornecedor vira entrada no kardex.
--
-- É a maior tela do legado (`comparativo-softlux/03-compras.md` §3.3) decomposta
-- em fluxo. O que entra aqui é a metade FÍSICA — quem entregou, o que veio, o
-- que veio a MENOS do que se pediu, e o efeito disso no estoque. A metade
-- FISCAL (XML da NF-e, manifestação do destinatário) fica de fora de propósito:
-- ela é o G14, e misturar as duas faria a entrada de mercadoria depender de a
-- SEFAZ estar no ar.
--
-- ## Os três estados, e por que o meio não é decoração
--
--   `draft`   — conferindo. A grade muda o tempo todo, e nada disso tocou estoque.
--   `checked` — a conferência acabou: as divergências têm motivo declarado.
--   `posted`  — lançado. Cada linha com quantidade recebida virou movimento de
--               entrada no kardex, com `source_type = 'purchase'` apontando para
--               ESTE documento (`0035`).
--
-- O estado do meio existe porque conferir e lançar são decisões de pessoas
-- diferentes em horas diferentes: quem descarrega o caminhão conta, quem
-- responde pelo estoque lança. Um fluxo de dois estados obrigaria quem conta a
-- também lançar, e é assim que divergência vira "depois eu ajusto".
--
-- ## O que esta migração NÃO faz, e é decisão, não esquecimento
--
--   · **Não cria rota nenhuma.** `GoodsReceipt` não existe no
--     `contracts/openapi-v1.json`, e o contrato é quem declara rota. A FASE A do
--     G3 é PR no `cabinet-erp-web` e ela mesma espera a fase A do G2 (a ordem de
--     compra). O precedente é a `0034` (serviço) e a `0031`: migração e
--     isolamento entram, rotas esperam o contrato.
--   · **Não aponta para a ORDEM DE COMPRA**, porque ela ainda não existe neste
--     banco — ver `quantity_ordered` no item, que é como a divergência fica
--     mensurável hoje sem inventar a tabela do vizinho.
--   · **Não mexe em `stock_balances.quantity_allocated`.** O prompt do trilho
--     diz "baixa a reserva", e a única reserva que existe neste schema é a da
--     `0035`, que é reserva de VENDA — peça física prometida a um cliente.
--     Entrada de compra não desfaz promessa de venda: ela é o que TORNA a
--     promessa cumprível. Decrementá-la aqui liberaria, em silêncio, peça que
--     alguém já vendeu. A reserva que o recebimento de fato baixa é a de
--     CHEGADA FUTURA — o `CompraEstoque` do legado, "ordem aberta − reserva −
--     entrada por nota" —, e ela mora na ordem de compra, que é o G2. Fica
--     declarada aqui como dívida, e não adivinhada como coluna.
--   · **Não guarda dinheiro.** Custo de compra é a entrada da decisão D1
--     (Custo+Índice, pendente do user) e a coluna errada sai por migração de
--     correção, enquanto a coluna que falta entra por `ADD COLUMN`. O legado
--     guarda muito (`Ned_vl_compra`, `Ned_vl_custo`, ICMS/IPI linha a linha) e
--     quase tudo ali é FISCAL — G14 —, não custo de reposição.
--   · **Não tem o "não gera estoque".** `Nota_entrada.Nen_NaoGeraEstoque` existe
--     no legado: nota que entra no sistema e NÃO mexe no saldo. Aqui lançar é,
--     por definição, mexer no saldo — um `posted` que não move estoque seria um
--     estado que a palavra não descreve. Quando o caso real aparecer (e ele
--     aparece: remessa em consignação, retorno de conserto), ele entra como
--     TIPO de recebimento, não como flag negativa no cabeçalho. Fica declarado
--     para não ser redescoberto como defeito.

-- ------------------------------------------------------- o cabeçalho --------

-- fonte: OFBiz applications/datamodel/entitydef/shipment-entitymodel.xml — Shipment (Apache-2.0)
-- tomado: o cabeçalho é o EVENTO de chegada — quem mandou (`partyIdFrom`), onde
--   descarregou (`destinationFacilityId`), em que estado está (`statusId`) — e
--   não a nota fiscal; a nota é um dado DELE, não a identidade dele
-- divergido: `carrier_id` mora aqui e no OFBiz mora em `ShipmentRouteSegment`,
--   uma linha por trecho da viagem. Trecho de viagem é dado de logística que
--   ninguém desta operação digita; a transportadora, sim — e o legado concorda,
--   com `Nota_entrada.Nen_transportadora` no cabeçalho. E `primary_order_id` não
--   entra: a ordem de origem é POR LINHA (ver o item), que é o que permite uma
--   nota fechar duas ordens
CREATE TABLE goods_receipts (
  tenant_id      uuid         NOT NULL REFERENCES tenants (id),
  id             uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- Fornecedor e transportadora são os dois `partners`, que é da ORGANIZAÇÃO
  -- desde a `0004` — FK SIMPLES, porque não há `tenant_id` do outro lado para
  -- levar junto. O papel (fornecedor × transportadora) é a COLUNA em que o id
  -- aparece, e não uma flag no cadastro: é o padrão Party/PartyRole do OFBiz,
  -- o mesmo pelo qual o mesmo CNPJ é cliente e fornecedor ao mesmo tempo.
  supplier_id    uuid         NOT NULL REFERENCES partners (id),
  carrier_id     uuid         REFERENCES partners (id),
  -- ONDE a mercadoria descarregou. NOT NULL de propósito: entrada sem depósito
  -- é entrada que o kardex não sabe explicar desde a `0030`, e o handler resolve
  -- o padrão da empresa quando a tela não escolhe (ver `deposito.ts`).
  location_id    uuid         NOT NULL,
  -- **TEXTO, e por enquanto.** A nota fiscal de verdade é chave de 44 dígitos,
  -- série, modelo e XML — o G14. Até lá isto é o que o operador lê no papel, e
  -- guardar o papel como papel é mais honesto do que um `varchar(44)` que
  -- promete validação que ninguém faz. Nulo é caso real: remessa chega antes da
  -- nota.
  --
  -- O legado guarda `Nen_numero_nota` como `int`, e não é isso que se porta:
  -- número de nota tem série, tem zero à esquerda e tem letra em regime
  -- especial. `int` é a forma que já perdeu informação.
  invoice_number varchar(60),
  -- Emissão da nota × chegada da mercadoria. São datas diferentes e a diferença
  -- entre elas é o que a operação chama de trânsito — o legado tem as duas
  -- (`Nen_dt_emissao`, `Nen_dt_nota`).
  issued_at      timestamptz,
  received_at    timestamptz  NOT NULL DEFAULT now(),
  status         varchar(20)  NOT NULL DEFAULT 'draft',
  posted_at      timestamptz,
  notes          text,
  -- Quem respondeu pelo recebimento. Mesma forma de `stock_movements`
  -- (`0018`): `employees` é da ORGANIZAÇÃO, FK simples, e nulo cobre a carga
  -- do legado, que não tem a pessoa.
  employee_id    uuid         REFERENCES employees (id),
  created_at     timestamptz  NOT NULL DEFAULT now(),
  updated_at     timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_goods_receipts PRIMARY KEY (tenant_id, id),
  -- Composta, como toda referência entre tabelas por empresa desde a `0007`: o
  -- RLS filtra LINHA e não valida REFERÊNCIA, então sem o `tenant_id` nas duas
  -- pontas a nota da empresa A poderia descarregar no galpão da empresa B.
  CONSTRAINT fk_goods_receipts_location
    FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id),
  -- Vocabulário FECHADO, em inglês como todo enumerado do repo (`quotes.status`,
  -- `stock_movements.source_type`). O preço de abrir é uma migração de uma
  -- linha; o preço de não fechar é `status = 'conferidoo'` numa linha, e a tela
  -- que filtra por estado devolvendo lista curta demais meses depois.
  CONSTRAINT ck_goods_receipts_status CHECK (status IN ('draft', 'checked', 'posted')),
  -- Estado e carimbo andam juntos, nos DOIS sentidos. `posted` sem `posted_at`
  -- é um lançamento sem hora — e um `posted_at` preenchido num rascunho diria
  -- que o estoque já se mexeu quando ele não se mexeu. É a mesma forma do
  -- `ck_stock_movements_origem_completa` da `0035`: o par incoerente não é
  -- representável.
  CONSTRAINT ck_goods_receipts_lancado CHECK ((status = 'posted') = (posted_at IS NOT NULL))
);

-- "O que este fornecedor me entregou" é a pergunta da tela de compras, e
-- `received_at DESC` é a ordem em que ela sempre é feita.
CREATE INDEX ix_goods_receipts_fornecedor
  ON goods_receipts (tenant_id, supplier_id, received_at DESC);
-- "O que ainda não lancei" — a fila de trabalho de quem responde pelo estoque.
CREATE INDEX ix_goods_receipts_status ON goods_receipts (tenant_id, status, received_at DESC);

-- Rascunho se APAGA: nota digitada errada, fornecedor trocado, caminhão que era
-- de outra empresa. O que não se apaga é recebimento LANÇADO, e quem recusa
-- isso é o módulo, não o GRANT — retirar `DELETE` fecharia também o rascunho, e
-- a alternativa (política de DELETE com `status <> 'posted'`) faria a recusa
-- depender do GUC estar declarado, que é o mesmo lugar de onde o append-only do
-- kardex não depende. A linha lançada é rastreável pelo kardex, que é
-- append-only por privilégio: apagar a nota não apaga o movimento que ela gerou.
GRANT SELECT, INSERT, UPDATE, DELETE ON goods_receipts TO cabinet_app;

ALTER TABLE goods_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE goods_receipts FORCE ROW LEVEL SECURITY;

CREATE POLICY goods_receipts_sel ON goods_receipts FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY goods_receipts_ins ON goods_receipts FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY goods_receipts_upd ON goods_receipts FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY goods_receipts_del ON goods_receipts FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------------------- a linha conferida --

-- fonte: OFBiz applications/datamodel/entitydef/shipment-entitymodel.xml — ShipmentReceipt (Apache-2.0)
-- tomado: a linha do recebimento aponta para a LINHA DA ORDEM (`orderId` +
--   `orderItemSeqId`) e guarda a quantidade ACEITA separada da REJEITADA — é
--   por isso que uma nota fecha duas ordens: o vínculo é por linha, não por
--   cabeçalho
-- divergido: a coluna que aponta para a ordem NÃO existe ainda — a ordem de
--   compra é o G2 e não está neste banco. No lugar dela entra
--   `quantity_ordered`, o SNAPSHOT do que a ordem pedia, que é o que torna a
--   divergência mensurável hoje; e a rejeição vira `quantity_received` menor com
--   `divergence_reason`, em vez de duas colunas de quantidade. Esta linha é o
--   inventário da dívida: quando o G2 entrar, entram `purchase_order_id` e
--   `purchase_order_line` por `ADD COLUMN`, com a FK composta que a tabela nova
--   permitir — e o legado confirma o par, em `nota_entrada_det.Ned_cod_ordem` +
--   `Ned_item_ordem`, que é vínculo por LINHA como o do OFBiz
CREATE TABLE goods_receipt_items (
  tenant_id         uuid           NOT NULL REFERENCES tenants (id),
  receipt_id        uuid           NOT NULL,
  -- Numeração é DO documento, e faz parte da chave — mesma decisão de
  -- `quote_items` (`0007`): duas linhas 3 no mesmo recebimento é a grade
  -- mentindo sobre si mesma.
  line_number       integer        NOT NULL,
  -- NOT NULL, ao contrário de `quote_items`: recebimento move ESTOQUE, e
  -- estoque é de variante. Item digitado à mão — que o orçamento permite — não
  -- tem saldo a mexer, e uma linha dessas aqui seria uma entrada que o kardex
  -- não sabe onde lançar.
  variant_id        uuid           NOT NULL REFERENCES product_variants (id),
  -- Snapshot do que estava escrito, pela mesma razão de `quote_items`: quem lê a
  -- conferência de ontem lê o que o fornecedor mandou, não o cadastro de hoje.
  description       varchar(200)   NOT NULL,
  -- **Nulo é o recebimento AVULSO** — mercadoria que chegou sem ordem, que
  -- existe na operação e é o estado normal enquanto o G2 não entrar. Nulo aqui
  -- quer dizer "não havia o que comparar", e é diferente de zero, que diria
  -- "pediram nada".
  quantity_ordered  numeric(18, 3),
  quantity_received numeric(18, 3) NOT NULL DEFAULT 0,
  -- **Por que veio diferente — e esta coluna é ADIÇÃO, não porte.** O prompt do
  -- trilho a atribuía ao `Nota_Entrada_Dif` do legado, e o catálogo
  -- (`cabinet-erp-web/docs/legado/schema/bdprincipal-colunas.csv`) diz que são
  -- coisas diferentes: aquela tabela é por NOTA e guarda divergência de VALOR
  -- (`NenDf_DifProd`, `NenDf_DifFinc`) com trilha de desbloqueio
  -- (`NenDf_DesbUsuario`, `NenDf_DesbData`) — 86 linhas em 6.343 notas, e assunto
  -- do trilho financeiro. A divergência de QUANTIDADE mora em
  -- `nota_entrada_det`, no par `Ned_quantidade_solicit` × `Ned_quantidade_recebida`,
  -- e ali **não há coluna de motivo nenhuma**. Ou seja: o legado registra que
  -- veio diferente e não registra por quê, e quem precisava saber perguntava por
  -- telefone. A coluna entra porque a informação se perde em horas; ela é
  -- decisão de produto, e é por isso que está escrita como tal.
  --
  -- Texto, e não vocabulário fechado, justamente porque não há enumerado a
  -- portar: fechar aqui seria inventá-lo. Enumerado errado sai por migração de
  -- correção; texto vira enumerado por `ADD CONSTRAINT` quando a operação disser
  -- quais são os motivos de verdade.
  divergence_reason varchar(160),
  created_at        timestamptz    NOT NULL DEFAULT now(),
  updated_at        timestamptz    NOT NULL DEFAULT now(),
  CONSTRAINT pk_goods_receipt_items PRIMARY KEY (tenant_id, receipt_id, line_number),
  -- `CASCADE` porque a linha não existe fora do documento: apagar o rascunho
  -- apaga a grade dele. Recebimento LANÇADO não é apagável, e quem recusa isso
  -- é o módulo — ver o GRANT do cabeçalho.
  CONSTRAINT fk_goods_receipt_items_receipt
    FOREIGN KEY (tenant_id, receipt_id) REFERENCES goods_receipts (tenant_id, id) ON DELETE CASCADE,
  -- Recebido é sempre não-negativo: devolução ao fornecedor é `return` no
  -- kardex (`0035`), documento próprio, e não um recebimento com sinal
  -- trocado. Um recebimento negativo passaria por aqui e sairia como baixa de
  -- estoque rotulada de compra.
  CONSTRAINT ck_goods_receipt_items_recebido CHECK (quantity_received >= 0),
  -- Pedido, quando existe, é positivo. Zero seria "a ordem pedia nada", que não
  -- é linha de ordem nenhuma; quem não tem ordem usa NULL.
  CONSTRAINT ck_goods_receipt_items_pedido CHECK (quantity_ordered IS NULL OR quantity_ordered > 0)
  -- **Repare no CHECK que NÃO está aqui: "divergência exige motivo".** Ele
  -- parece pertencer ao banco e não pertence. Durante a conferência a grade
  -- passa por todos os estados intermediários — a linha nasce com recebido zero
  -- e vai subindo enquanto alguém conta a caixa —, e nesse intervalo divergir
  -- sem motivo é o estado NORMAL, não um defeito. A regra é da TRANSIÇÃO
  -- (`draft` → `checked`), e mora onde a transição mora: em
  -- `src/modules/recebimento/`. O banco recusa o que não tem leitura no mundo em
  -- instante nenhum; isto tem.
);

-- "O que já recebi desta variante" — a consulta do estorno e a da conferência
-- contra a ordem. `receipt_id` já está na PK e não precisa de índice próprio.
CREATE INDEX ix_goods_receipt_items_variante ON goods_receipt_items (tenant_id, variant_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON goods_receipt_items TO cabinet_app;

ALTER TABLE goods_receipt_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE goods_receipt_items FORCE ROW LEVEL SECURITY;

CREATE POLICY goods_receipt_items_sel ON goods_receipt_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY goods_receipt_items_ins ON goods_receipt_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY goods_receipt_items_upd ON goods_receipt_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY goods_receipt_items_del ON goods_receipt_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
