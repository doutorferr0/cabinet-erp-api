-- Três correções da revisão do PR #135, todas em tabelas que a `0037` e a `0038`
-- publicaram. Arquivo NOVO e não edição: as duas já entraram na `main`, e
-- migração aplicada é passado.
--
-- Nenhuma delas cria tabela — `check:procedencia` não se aplica aqui, e a
-- procedência das tabelas continua nos arquivos que as criaram.

-- ---------------------------------------------- 1. escala do desconto --------

-- **`purchase_orders.discount_percent` nasceu com escala própria.** Todo o resto
-- do projeto guarda percentual como inteiro escalado por 10.000 — a `0016` diz,
-- por escrito, "quatro casas implícitas: 10000 = 1%, 1000000 = 100%" —, e
-- `ck_quotes_discount_percent`, `ck_quote_items_desconto`,
-- `ck_orders_discount_percent` e `ck_order_items_desconto` são todos
-- `BETWEEN 0 AND 1000000`. A `0038` entrou com `BETWEEN 0 AND 100`.
--
-- Duas escalas para o mesmo campo não dão erro: dão desconto errado. Cliente que
-- segue a convenção da casa manda 50000 para 5% e leva violação de CHECK (500);
-- cliente que manda 5 recebe 5% na ordem de compra e 0,0005% em todo outro
-- documento. Conserto agora, enquanto nenhum handler grava a coluna.
ALTER TABLE purchase_orders DROP CONSTRAINT ck_purchase_orders_desconto;

-- Converte o que exista antes de apertar o CHECK. Hoje não há linha nenhuma
-- (nenhuma rota escreve a tabela), mas a migração não pode depender disso: banco
-- semeado à mão ficaria com 5 significando 0,0005%.
UPDATE purchase_orders
   SET discount_percent = discount_percent * 10000
 WHERE discount_percent <> 0;

ALTER TABLE purchase_orders
  ADD CONSTRAINT ck_purchase_orders_desconto
  CHECK (discount_percent BETWEEN 0 AND 1000000);

-- --------------------------- 2. a linha de requisição volta a ficar livre ----

-- **Ordem cancelada queimava a linha de requisição para sempre.**
-- `uq_purchase_order_items_origem` era único GLOBAL sobre
-- `(tenant_id, source_request_id, source_line_number)`, e cancelar ordem é
-- mudança de status, não exclusão — o `ON DELETE CASCADE` só dispara quando a
-- ordem inteira é apagada. Montar a ordem A com a linha 7, cancelar A e tentar a
-- linha 7 na ordem B dava violação de unicidade, e a linha nunca mais podia ser
-- pedida.
--
-- A trava continua valendo para o que ela existe: DUAS ordens VIVAS com a mesma
-- linha. Quem diz "esta reserva acabou" é `released_at`, coluna própria e não
-- consulta ao status da ordem — índice parcial não pode olhar outra tabela, e
-- guardar a data aqui deixa o histórico da ordem cancelada intacto.
ALTER TABLE purchase_order_items ADD COLUMN released_at timestamptz;

COMMENT ON COLUMN purchase_order_items.released_at IS
  'Quando esta linha deixou de reservar a linha de requisição. Preenchida ao cancelar a ordem; NULL enquanto a reserva vale.';

-- O passado: itens de ordem já cancelada nascem liberados.
UPDATE purchase_order_items i
   SET released_at = now()
  FROM purchase_orders o
 WHERE o.tenant_id = i.tenant_id
   AND o.id = i.purchase_order_id
   AND o.status = 'cancelled';

DROP INDEX uq_purchase_order_items_origem;

CREATE UNIQUE INDEX uq_purchase_order_items_origem
  ON purchase_order_items (tenant_id, source_request_id, source_line_number)
  WHERE released_at IS NULL;

-- O futuro: quem libera é o BANCO, no mesmo comando que cancela. Deixar isso
-- para a rota faria a liberação depender de qual caminho cancelou a ordem, e o
-- caminho esquecido não daria erro — daria uma linha presa que ninguém explica.
--
-- `SET search_path` fixo pela mesma razão da `sem_acento` da `0004`: função cujo
-- significado dependa do caminho de busca de quem chama responde diferente por
-- sessão. `SECURITY INVOKER` (o padrão) de propósito — o gatilho roda sob o RLS
-- de quem cancelou, e a empresa já está declarada na transação.
CREATE FUNCTION liberar_itens_de_ordem_cancelada() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  UPDATE public.purchase_order_items
     SET released_at = now()
   WHERE tenant_id = NEW.tenant_id
     AND purchase_order_id = NEW.id
     AND released_at IS NULL;
  RETURN NULL;
END;
$$;

CREATE TRIGGER tg_purchase_orders_cancelamento_libera_itens
  AFTER UPDATE OF status ON purchase_orders
  FOR EACH ROW
  WHEN (NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled')
  EXECUTE FUNCTION liberar_itens_de_ordem_cancelada();

-- ------------------------------- 3. a origem de venda passa a EXISTIR --------

-- **`ck_purchase_request_items_destino_e_origem` conferia não-nulidade, não
-- existência.** `source_order_item_line` é um número solto: sem FK, e o
-- `order_id` mora no cabeçalho da requisição, que é nullable. Uma requisição de
-- reposição (`order_id IS NULL`) podia guardar item com `destination = 'sale'` e
-- `source_order_item_line = 7` apontando para nada — exatamente a "peça vindo
-- para ninguém" que o comentário da `0037` afirma fechar.
--
-- A linha passa a carregar o pedido junto, e o par vira FK COMPOSTA para
-- `order_items`: o destino deixa de ser rótulo e passa a ser referência.
ALTER TABLE purchase_request_items ADD COLUMN source_order_id uuid;

COMMENT ON COLUMN purchase_request_items.source_order_id IS
  'O pedido de venda de origem. Junto com source_order_item_line forma a FK para order_items; os dois são NULL quando destination = stock.';

-- Herda do cabeçalho o que a linha deveria ter guardado desde o começo. Item
-- `sale` numa requisição sem pedido não tem de onde herdar, e o CHECK abaixo
-- reprova a migração em voz alta em vez de gravar a incoerência mais fundo.
UPDATE purchase_request_items i
   SET source_order_id = r.order_id
  FROM purchase_requests r
 WHERE r.tenant_id = i.tenant_id
   AND r.id = i.purchase_request_id
   AND i.destination = 'sale';

ALTER TABLE purchase_request_items
  DROP CONSTRAINT ck_purchase_request_items_destino_e_origem;

ALTER TABLE purchase_request_items
  ADD CONSTRAINT ck_purchase_request_items_destino_e_origem
  CHECK (
    (destination = 'sale') = (source_order_item_line IS NOT NULL)
    AND (destination = 'sale') = (source_order_id IS NOT NULL)
  );

-- `MATCH SIMPLE` (o padrão) é o que faz a linha de reposição passar: com
-- qualquer coluna da chave em NULL a referência não é conferida, e o CHECK acima
-- garante que ou as duas estão preenchidas ou nenhuma está.
ALTER TABLE purchase_request_items
  ADD CONSTRAINT fk_purchase_request_items_origem_venda
  FOREIGN KEY (tenant_id, source_order_id, source_order_item_line)
    REFERENCES order_items (tenant_id, order_id, line_number);

CREATE INDEX ix_purchase_request_items_origem_venda
  ON purchase_request_items (tenant_id, source_order_id, source_order_item_line);
