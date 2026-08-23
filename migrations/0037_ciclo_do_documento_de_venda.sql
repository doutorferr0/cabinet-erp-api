-- O documento de venda ganha FIM, MOTIVO, TIPO e TRILHA.
--
-- Até aqui o pedido tinha dois estados (`active`/`cancelled`) e o legado tem os
-- mesmos dois em `Ven_Situacao` — mas o legado tem também o `FrmFecha_projeto`,
-- a "Conclusão do Pedido de Venda" do menu, que carimba `Ven_DataFechaVenda`.
-- Quem lê `Venda` não distingue pedido em andamento de pedido encerrado sem
-- interpretar uma data, e "interpretar uma data" é o que cada relatório fazia à
-- sua maneira. Aqui a conclusão é ESTADO, porque é ela que fecha o documento
-- para escrita.
--
-- Quatro dívidas fechadas de uma vez, e são a mesma pergunta vista de quatro
-- lados — "o que aconteceu com este documento?":
--
--   1. **Fim.** `orders.status` ganha `concluded`, terminal como `cancelled`.
--   2. **Motivo.** Cancelar gravava só a letra. O legado grava `Mod_codigo`
--      junto (o motivo), e sem ele os 3.354 cancelamentos de lá são um número
--      sem explicação. Entra nos DOIS documentos.
--   3. **Tipo.** `Ven_Tipo` discrimina orçamento, pedido, pré-venda e
--      demonstração no MESMO registro físico. Orçamento e pedido já são
--      agregados separados aqui (0016); o que sobra é a distinção que muda o
--      comportamento: demonstração sai do estoque como EMPRÉSTIMO e volta.
--   4. **Trilha.** A indicação do profissional decide comissão. Trocá-la por
--      `UPDATE` na coluna apaga quem estava antes — e comissão paga sobre um
--      dado que não guarda quando mudou não se audita.
--
-- **`presale` NÃO entra, e é medição e não esquecimento.** O menu do legado tem
-- "Pré-venda"; o dado real tem `Ven_Tipo` em `O`=23.033 e `P`=11.103 — soma
-- 34.136, que é o total de `Ven_Situacao`. Zero pré-vendas em 34 mil documentos.
-- O CHECK abaixo tem duas letras porque a operação tem duas.

-- ------------------------------------------------------- 1. o fim do pedido ---

-- `DROP` + `ADD` do CHECK, e não `ALTER ... ADD` de um segundo: dois CHECKs
-- sobre a mesma coluna passariam a valer JUNTOS, e o antigo (que só conhece
-- dois valores) recusaria o terceiro. O nome se mantém para o catálogo
-- continuar contando a mesma história.
ALTER TABLE orders DROP CONSTRAINT ck_orders_status;
ALTER TABLE orders ADD  CONSTRAINT ck_orders_status
  CHECK (status IN ('active', 'concluded', 'cancelled'));

-- --------------------------------------------- 2. o motivo do cancelamento ---

-- O motivo é lista de apoio (`catalog_lookups`, kind `MOTIVO_CANCELAMENTO`), e a
-- FK é SIMPLES — não por descuido, e a diferença custou uma migração que não
-- aplicava: **`catalog_lookups` é tabela da ORGANIZAÇÃO, sem `tenant_id`**
-- (`0001`), como `products` e `services`. As listas de apoio são digitadas uma
-- vez para o grupo inteiro; o que varia por empresa é o documento que as usa. É
-- o mesmo desenho de `employee_company.sector_id` (`0014`), e o comentário de lá
-- já dizia isto por extenso.
--
-- A consequência para quem lê: **não existe "motivo de outra empresa"**. Quem
-- recorta é o `kind`, não a política — e é por isso que a conferência do handler
-- pergunta pelos dois (id + kind), como em `orcamento/cancelamento.ts`.
--
-- `cancel_note` é `varchar(200)` como o contrato declara. Texto livre ao lado do
-- id não é redundância: o id diz a CLASSE do cancelamento, a nota diz o caso.
ALTER TABLE quotes
  ADD COLUMN cancelled_at     timestamptz,
  ADD COLUMN cancel_reason_id uuid,
  ADD COLUMN cancel_note      varchar(200);

ALTER TABLE orders
  ADD COLUMN cancelled_at     timestamptz,
  ADD COLUMN cancel_reason_id uuid,
  ADD COLUMN cancel_note      varchar(200);

ALTER TABLE quotes ADD CONSTRAINT fk_quotes_cancel_reason
  FOREIGN KEY (cancel_reason_id) REFERENCES catalog_lookups (id);
ALTER TABLE orders ADD CONSTRAINT fk_orders_cancel_reason
  FOREIGN KEY (cancel_reason_id) REFERENCES catalog_lookups (id);

-- **Motivo e nota só existem em documento cancelado.** Sem este CHECK, um
-- `UPDATE` que gravasse motivo sem mudar a situação deixaria a linha dizendo
-- duas coisas — e a listagem, que lê `status`, mostraria ativo um documento com
-- motivo de cancelamento escrito.
ALTER TABLE quotes ADD CONSTRAINT ck_quotes_cancelamento_coerente
  CHECK (status = 'cancelled'
         OR (cancelled_at IS NULL AND cancel_reason_id IS NULL AND cancel_note IS NULL));
ALTER TABLE orders ADD CONSTRAINT ck_orders_cancelamento_coerente
  CHECK (status = 'cancelled'
         OR (cancelled_at IS NULL AND cancel_reason_id IS NULL AND cancel_note IS NULL));

-- --------------------------------------------- 3. o tipo, e a demonstração ---

ALTER TABLE orders
  ADD COLUMN type             varchar(10) NOT NULL DEFAULT 'sale',
  ADD COLUMN demo_due_date    date,
  ADD COLUMN demo_returned_at timestamptz;

ALTER TABLE orders ADD CONSTRAINT ck_orders_type
  CHECK (type IN ('sale', 'demo'));

-- **Prazo é OBRIGATÓRIO na demonstração e PROIBIDO na venda.** Sem prazo,
-- "emprestado" e "perdido" são a mesma linha, e a consulta de pendências não
-- tem por onde cortar. Do outro lado, prazo em pedido de venda seria coluna com
-- significado que só metade das linhas honra — o `NULL` de duas caras que a
-- 0016 recusou em `expires_at`.
ALTER TABLE orders ADD CONSTRAINT ck_orders_demo_prazo
  CHECK ((type = 'demo') = (demo_due_date IS NOT NULL));

-- Retorno só existe onde houve saída de empréstimo.
ALTER TABLE orders ADD CONSTRAINT ck_orders_demo_retorno
  CHECK (demo_returned_at IS NULL OR type = 'demo');

-- A consulta que a demonstração cria: "o que está na rua e venceu". Índice
-- PARCIAL porque `demo` é a minoria dos pedidos — varrer a tabela inteira para
-- achar dez empréstimos é o plano que o volume torna caro, e o parcial mantém o
-- índice do tamanho do problema.
CREATE INDEX ix_orders_tenant_demo_em_aberto
  ON orders (tenant_id, demo_due_date)
  WHERE type = 'demo' AND demo_returned_at IS NULL;

-- O recorte por situação, que a listagem passou a publicar em `filters`.
CREATE INDEX ix_orders_tenant_status ON orders (tenant_id, status);

-- Vocabulário de ORIGEM do kardex (0035) ganha a letra do empréstimo. Mesma
-- razão do CHECK de `status` acima: DROP + ADD, senão os dois valeriam juntos.
-- **`demo` é origem PRÓPRIA e não `sale`:** a saída de demonstração volta, e
-- estorná-la procurando por `sale` acharia também as vendas do mesmo dia.
ALTER TABLE stock_movements DROP CONSTRAINT ck_stock_movements_source_type;
ALTER TABLE stock_movements ADD  CONSTRAINT ck_stock_movements_source_type
  CHECK (source_type IN ('manual', 'sale', 'purchase', 'transfer', 'return', 'inventory', 'demo'));

-- ------------------------------------------------ 4. a revisão do orçamento ---

ALTER TABLE quotes
  ADD COLUMN revision       integer NOT NULL DEFAULT 1,
  ADD COLUMN revision_of_id uuid;

ALTER TABLE quotes ADD CONSTRAINT ck_quotes_revision CHECK (revision >= 1);

-- FK COMPOSTA e para a PRÓPRIA tabela — a revisão do orçamento de uma empresa
-- não pende do orçamento da outra. Mesmo desenho da árvore de `stock_locations`
-- (0030), pela mesma razão.
ALTER TABLE quotes ADD CONSTRAINT fk_quotes_revision_of
  FOREIGN KEY (tenant_id, revision_of_id) REFERENCES quotes (tenant_id, id);

-- **UM filho por pai.** É o que impede a cadeia de virar árvore: com dois
-- orçamentos apontando o mesmo anterior, "qual é a versão vigente" deixa de ter
-- resposta — que é exatamente o problema dos dois orçamentos do mesmo dia que a
-- revisão veio resolver. Índice único PARCIAL porque `NULL` é a maioria (todo
-- orçamento original), e `UNIQUE` cru deixaria os nulos passarem mas carregaria
-- a tabela inteira.
CREATE UNIQUE INDEX uq_quotes_revision_of
  ON quotes (tenant_id, revision_of_id)
  WHERE revision_of_id IS NOT NULL;

-- ------------------------------------------------ 5. a trilha da indicação ---

-- fonte: OFBiz applications/datamodel/entitydef/order-entitymodel.xml — OrderRole (Apache-2.0)
-- tomado: o PAPEL de uma parte no documento é linha própria, e não coluna no
--   cabeçalho — mesmo princípio de Party/PartyRole que a `partners` já seguiu,
--   aplicado ao documento
-- divergido: uma linha por VIGÊNCIA do profissional (com `ended_at`) no lugar do
--   par (orderId, partyId, roleTypeId) sem tempo do OFBiz — aqui a pergunta é
--   "quem indicava em QUE DATA", porque é ela que a comissão faz, e o legado já
--   a respondia em `VendaIndicacao` (percentual + principal + vigência)
CREATE TABLE order_professional_assignments (
  tenant_id              uuid        NOT NULL REFERENCES tenants (id),
  id                     uuid        NOT NULL DEFAULT gen_random_uuid(),
  order_id               uuid        NOT NULL,
  -- `partners.id` com papel `professional`. FK SIMPLES porque o cadastro é da
  -- ORGANIZAÇÃO e não tem `tenant_id` para levar junto — a mesma leitura que
  -- `orders.professional_id` já faz.
  professional_id        uuid        REFERENCES partners (id),
  started_at             timestamptz NOT NULL DEFAULT now(),
  ended_at               timestamptz,
  changed_by_employee_id uuid        REFERENCES employees (id),
  note                   varchar(200),
  created_at             timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT pk_order_professional_assignments PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_order_professional_assignments_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  -- Vigência que termina antes de começar é linha que nenhuma leitura ordena.
  CONSTRAINT ck_order_professional_assignments_vigencia
    CHECK (ended_at IS NULL OR ended_at >= started_at)
);

-- **UMA vigência aberta por pedido.** Duas linhas com `ended_at` nulo fariam a
-- trilha responder dois profissionais correntes para o mesmo documento, e a
-- comissão escolheria pela ordem do plano — que muda sem aviso.
CREATE UNIQUE INDEX uq_order_professional_assignments_corrente
  ON order_professional_assignments (tenant_id, order_id)
  WHERE ended_at IS NULL;

-- A leitura da trilha: as vigências de UM pedido, da mais recente para a mais
-- antiga. `tenant_id` na frente porque é o que o RLS compara primeiro.
CREATE INDEX ix_order_professional_assignments_ordem
  ON order_professional_assignments (tenant_id, order_id, started_at DESC);

-- ------------------------------------------------------------ RLS + grants ---

-- Sem `DELETE`: a trilha é histórico. Vigência errada se CORRIGE abrindo outra,
-- como o cancelamento de nota fiscal — apagar a linha faria o documento dizer
-- que sempre foi do profissional de agora, que é a mentira que a trilha existe
-- para impedir. Privilégio ausente não se contorna; TRIGGER, sim.
GRANT SELECT, INSERT, UPDATE ON order_professional_assignments TO cabinet_app;

ALTER TABLE order_professional_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_professional_assignments FORCE  ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações anteriores,
-- repetidas e não fatoradas: migração é foto do schema num instante do tempo.
-- A de DELETE entra mesmo sem o GRANT — política e privilégio são camadas
-- diferentes, e o teste que varre o catálogo cobra as quatro. Sem o GRANT ela
-- nunca chega a ser avaliada; com ele concedido por engano amanhã, ela já está lá.
CREATE POLICY order_professional_assignments_sel ON order_professional_assignments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_professional_assignments_ins ON order_professional_assignments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_professional_assignments_upd ON order_professional_assignments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_professional_assignments_del ON order_professional_assignments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
