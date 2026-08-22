-- O kardex ganha a ORIGEM, e o saldo ganha a RESERVA.
--
-- Duas dívidas declaradas, uma em cada tabela, fechadas na mesma migração
-- porque são a mesma pergunta vista de dois lados: "este movimento veio de
-- quê?" e "quanto deste saldo já tem dono?".
--
--   1. `stock_movements` diz O QUE, QUANTO, ONDE e QUEM desde a `0030` — não diz
--      DE ONDE. O legado Softlux dizia: o `estoque_log` dele carrega o documento
--      de origem (comparativo-softlux/04-movimentacao-estoque.md). Sem isso,
--      estornar uma venda é caçar movimento por `reason`, que é texto LIVRE
--      digitado por gente — e casar texto livre para desfazer efeito físico é
--      como o estorno erra a linha.
--   2. `quantity_allocated` é a linha de dívida que a `0030` escreveu no
--      cabeçalho de `stock_balances`: "NÃO existe aqui — reserva só ganha
--      sentido com a separação de venda (F3), e até lá disponível == `qty`". A
--      separação chegou ao horizonte (api#95, leva 2) e a coluna nasce agora.
--
-- **A dívida da `0030` não é apagada de lá; ela é QUITADA aqui.** O migrador
-- guarda o sha256 do arquivo e recusa migração já aplicada com outro conteúdo,
-- inclusive quando o que mudou é comentário. É o mesmo precedente pelo qual a
-- `0030` registrou a divergência da `0018` no arquivo dela, e não no da `0018`.
--
-- **O que esta migração NÃO faz, e é decisão e não esquecimento:**
--
--   · Não muda GRANT nenhum. `stock_movements` continua com `SELECT, INSERT` e
--     nada mais — append-only por GRANT, como `audit_log`. Coluna nova numa
--     tabela não afrouxa privilégio de tabela, e é bom que a diferença esteja
--     escrita: a alternativa que se vê por aí é "proteger" o histórico com
--     TRIGGER ou com política de UPDATE, e as duas são contornáveis por quem
--     tem a credencial que as executa. Privilégio ausente não se contorna.
--     `tests/isolamento.test.ts` continua cobrando os quatro comandos.
--   · Não faz DML, logo NÃO precisa do `NO FORCE ROW LEVEL SECURITY` que a
--     `0030` precisou. `FORCE RLS` submete o dono às políticas em SELECT/INSERT/
--     UPDATE/DELETE — não em DDL. `ALTER TABLE ... ADD COLUMN` com `DEFAULT`
--     grava o padrão no catálogo (Postgres 11+) em vez de reescrever linha por
--     linha, então não há UPDATE silencioso a que o RLS pudesse devolver zero.
--   · Não expõe campo nenhum na API. `StockMovementDto` e `StockBalanceDto` do
--     `openapi-v1.json` não declaram estes campos, e o serializador do Fastify
--     apaga em SILÊNCIO o que não está no schema da resposta. Expor exige PR no
--     `cabinet-erp-web` ANTES — está registrado como blocker na api#100.

-- --------------------------------------------------- a origem do movimento ---

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml —
--   InventoryItemDetail (Apache-2.0)
-- tomado: o detalhe do movimento aponta o DOCUMENTO que o causou (orderId,
--   shipmentId, workEffortId) em vez de descrever a causa em texto
-- divergido: UMA coluna de tipo + UMA de id no lugar das N colunas de chave
--   estrangeira do OFBiz — ver o bloco abaixo para o preço disso
--
-- **A referência é POLIMÓRFICA e por isso NÃO tem FK, e isto é o que a migração
-- perde de propósito.** O OFBiz declara uma coluna por tipo de documento, cada
-- uma com a sua chave estrangeira; o banco então garante que o pedido existe. A
-- forma escolhida aqui não garante: `source_id` pode apontar para linha que não
-- existe mais, e nenhum `CONSTRAINT` vai reclamar. O que se ganha é que origem
-- nova (produção, inventário, o que a F3 trouxer) não pede DDL, e a leitura
-- "todos os movimentos deste documento" é um índice só em vez de N caminhos.
-- Quem consulta por origem confere o documento; o banco só promete o PAR.
ALTER TABLE stock_movements
  ADD COLUMN source_type varchar(20) NOT NULL DEFAULT 'manual',
  ADD COLUMN source_id   uuid;

-- Vocabulário FECHADO, em inglês como todo enumerado do repo (`quotes.status`,
-- `employee_company.role`). Traduzindo os termos da issue: sale=venda,
-- purchase=compra, transfer=transferência entre depósitos, return=devolução,
-- inventory=balanço (a contagem que ajusta o saldo para o que foi contado).
--
-- `manual` é o que o operador lança pela tela, e é o DEFAULT porque é o que
-- todo movimento que já existe é: a `0018` e a `0030` só nasceram com a rota do
-- kardex, e ela não tem documento nenhum atrás. Backfill de coluna com default
-- é o backfill correto aqui — não há dado antigo a inferir, e inventar origem
-- para movimento velho seria escrever no passado.
--
-- Origem nova custa UMA migração de uma linha (`DROP`/`ADD CONSTRAINT`). É o
-- preço de o banco recusar `source_type = 'vneda'` — que é o defeito que texto
-- livre em coluna de tipo produz, e que só aparece meses depois, na tela que
-- filtra por origem e devolve lista curta demais.
ALTER TABLE stock_movements ADD CONSTRAINT ck_stock_movements_source_type
  CHECK (source_type IN ('manual', 'sale', 'purchase', 'transfer', 'return', 'inventory'));

-- **Tipo e id andam JUNTOS, e é este CHECK que faz a origem ser "tipada" em vez
-- de decorativa.** Sem ele, `source_type = 'sale'` com `source_id` nulo seria
-- aceito — e um movimento que se diz de venda sem dizer QUAL venda é o mesmo
-- buraco de antes, agora com um rótulo por cima. O par também vale ao contrário:
-- `manual` não carrega documento, porque não há documento.
ALTER TABLE stock_movements ADD CONSTRAINT ck_stock_movements_origem_completa
  CHECK ((source_type = 'manual') = (source_id IS NULL));

-- A pergunta que a coluna existe para responder: "o que este documento moveu?"
-- — o estorno lê por aqui. PARCIAL de propósito: `manual` é a maioria esmagadora
-- das linhas e nunca é procurada por origem, então indexá-la pagaria escrita em
-- todo movimento de tela para servir consulta que ninguém faz.
CREATE INDEX ix_stock_movements_origem
  ON stock_movements (tenant_id, source_type, source_id)
  WHERE source_id IS NOT NULL;

-- ----------------------------------------------------- a reserva do saldo ---

-- fonte: Saleor saleor/warehouse/models.py — Stock.quantity_allocated (BSD-3)
-- tomado: a reserva mora NO SALDO, ao lado do físico — disponível é conta
--   (`qty - quantity_allocated`), não uma terceira coluna que alguém mantém
-- divergido: sem a tabela `Allocation` do Saleor (uma linha por reserva,
--   apontando para a linha do pedido) — aqui é só o AGREGADO, e a rastreabilidade
--   de "quem reservou o quê" fica pendurada em `stock_movements.source_id` até a
--   F3 dizer se precisa da tabela própria. Esta linha é o inventário da dívida,
--   como a que ela mesma quita: o agregado sabe QUANTO está reservado e não sabe
--   PARA QUEM, e desfazer reserva de um pedido específico vai precisar disso.
ALTER TABLE stock_balances
  ADD COLUMN quantity_allocated numeric(18,3) NOT NULL DEFAULT 0;

-- **Este CHECK entra, e os dois do ADR-009 continuam fora — a diferença é
-- deliberada.** `qty` negativo é estado LEGÍTIMO (venda sai antes de a nota de
-- entrada ser lançada, carga do legado chega como está), e por isso a `0030` o
-- deixou sem CHECK: um erro ali transformaria rotina de loja em 500. Reserva
-- negativa não é estado nenhum — é sempre subtração a mais numa liberação, isto
-- é, um defeito de contagem. O banco recusa o que não tem leitura no mundo, e
-- deixa passar o que tem.
--
-- O que NÃO é recusado: `quantity_allocated > qty`. Reservar mais do que se tem
-- é o que acontece quando duas vendas prometem a mesma peça — quem decide se
-- isso é erro é a operação de reserva (F3), com a informação de quem pediu.
-- Fechar aqui deixaria a carga do legado sem caminho de entrada.
ALTER TABLE stock_balances ADD CONSTRAINT ck_stock_balances_reserva_nao_negativa
  CHECK (quantity_allocated >= 0);
