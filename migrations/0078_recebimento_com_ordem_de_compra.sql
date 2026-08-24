-- O ELO QUE A `0047` DEIXOU ESCRITO COMO DÍVIDA — e que só agora tem para onde apontar.
--
-- O cabeçalho de `goods_receipt_items` diz, em palavras: *"inventário da dívida:
-- quando o G2 entrar, entram `purchase_order_id` e `purchase_order_line` por
-- `ADD COLUMN`, com a FK composta que a tabela nova permitir"*. O G2 entrou —
-- `purchase_orders`/`purchase_order_items` na `0038`, condição de pagamento na
-- `0056`. Isto aqui é aquela linha sendo cobrada.
--
-- ## Por que POR LINHA, e não uma coluna no cabeçalho da nota
--
-- A `0047` decidiu e escreveu: *"`primary_order_id` não entra: a ordem de origem
-- é POR LINHA, que é o que permite uma nota fechar duas ordens"*. Uma coluna no
-- cabeçalho seria mais simples de consultar e mentiria na primeira nota que
-- fechasse duas ordens — e essa nota é o caso normal de quem compra do mesmo
-- fornecedor duas vezes no mês. Contrariar aqui a decisão da migração anterior,
-- sem que nada no mundo tenha mudado, é como as duas versões da mesma regra
-- passam a viver no banco.
--
-- ## O que isto DESTRAVA, e é o motivo de a coluna existir agora
--
-- **O recebimento não sabe dinheiro.** `goods_receipt_items` tem quantidade
-- pedida, quantidade recebida e motivo da divergência, e nenhum preço — o kardex
-- nunca foi contábil, e a `0035` é explícita nisso. Sem o elo, gerar a conta a
-- pagar de uma nota exigiria que fornecedor, valor e condição chegassem digitados
-- de fora, e o valor da dívida com o fornecedor passaria a ser o que alguém
-- lembrou de digitar em vez do que foi negociado na ordem.
--
-- Com o elo, o CP do recebimento lê `unit_cost_cents` da LINHA DA ORDEM e a
-- condição de pagamento de `purchase_orders.payment_term_id`. O custo é o
-- acordado, não o estimado; o vencimento é o combinado, não o padrão.
--
-- ## Nulo continua sendo o recebimento AVULSO
--
-- Mercadoria que chegou sem ordem existe na operação e a `0047` a declara estado
-- normal (`quantity_ordered` nula é o mesmo caso). Linha avulsa não tem preço
-- acordado e por isso não entra na conta a pagar — quem receber uma nota inteira
-- avulsa lança o estoque e lança o título à mão, que é o que `lancarTituloManual`
-- existe para fazer.
--
-- **As duas colunas andam juntas ou não andam.** Uma ordem sem número de linha
-- não localiza preço nenhum, e um número de linha sem ordem não aponta para
-- lugar nenhum. O par incoerente não é representável, mesma forma do
-- `ck_goods_receipts_lancado` e do `ck_stock_movements_origem_completa`.

ALTER TABLE goods_receipt_items ADD COLUMN purchase_order_id uuid;
ALTER TABLE goods_receipt_items ADD COLUMN purchase_order_line integer;

-- FK COMPOSTA levando `tenant_id`, como toda referência entre tabelas por
-- empresa desde a `0007`: o RLS filtra LINHA e não valida REFERÊNCIA, então sem
-- o `tenant_id` nas duas pontas a nota da empresa A poderia se dizer atendimento
-- de uma ordem da empresa B — e o preço da compra dela vazaria para o financeiro
-- daqui.
--
-- Sem `ON DELETE CASCADE`, e pelo mesmo motivo do `fk_purchase_order_items_origem`:
-- a linha da ordem NÃO se apaga enquanto uma nota a referencia. Apagar a ordem
-- levando junto a origem da nota deixaria um recebimento lançado sem como
-- explicar de onde veio o preço que virou dívida.
ALTER TABLE goods_receipt_items
  ADD CONSTRAINT fk_goods_receipt_items_ordem
  FOREIGN KEY (tenant_id, purchase_order_id, purchase_order_line)
    REFERENCES purchase_order_items (tenant_id, purchase_order_id, line_number);

ALTER TABLE goods_receipt_items
  ADD CONSTRAINT ck_goods_receipt_items_ordem_completa
  CHECK ((purchase_order_id IS NULL) = (purchase_order_line IS NULL));

-- "O que já recebi desta ordem" é a pergunta de quem cobra o fornecedor pelo
-- resto, e ela é feita pela ordem inteira — daí a coluna do meio ser a ordem e
-- não a linha. `tenant_id` na frente porque toda consulta passa pelo recorte.
CREATE INDEX ix_goods_receipt_items_ordem
  ON goods_receipt_items (tenant_id, purchase_order_id);
