-- O documento de venda ganha a OBRA — o elo que o contrato publica desde a
-- web#306 e que este servidor recusava.
--
-- **Esta migração não é do trilho que a trouxe.** Ela nasce junto do ciclo de
-- vida (G13) porque o `pnpm sync:contract` daquele trilho trouxe o contrato
-- inteiro do front — não existe meia cópia —, e com ele a promessa publicada:
-- `sortBy` de `/api/quotes` e de `/api/orders` aceita `workName`, e `filters`
-- aceita `workId`. Sem a coluna, as duas listagens respondem **400 a um campo
-- que o contrato manda aceitar**, e a guarda `ordenaveis-do-contrato` reprova
-- nomeando a promessa não cumprida. Deixar assim seria entregar um servidor que
-- diz não ao que ele mesmo publica.
--
-- O que a `Venda` do legado guarda em `Obr_codigo` é exatamente isto: a obra do
-- documento, NULÁVEL, porque venda de balcão existe e não tem obra.
--
-- **`project_name` NÃO sai, e não é redundância.** Um é o texto que o operador
-- digitou no documento; o outro é como a obra se chama hoje. Sobrescrever um com
-- o outro apagaria o que o operador escreveu — e no seed do legado esse texto
-- guarda, em muitas linhas, o nome do PROFISSIONAL, não o da obra.

-- fonte: propria — contrato (`QuoteDetailDto.workId`/`workName`) + `Venda.Obr_codigo` do legado
-- tomado: o documento aponta a obra por ID, e o NOME é resolvido na leitura
-- divergido: nenhuma — `Obras` já era entidade própria aqui desde a `0027`
ALTER TABLE quotes ADD COLUMN work_id uuid;
ALTER TABLE orders ADD COLUMN work_id uuid;

-- FK COMPOSTA, e é ela que impede o documento de uma empresa de apontar para a
-- obra da outra. `works` tem `tenant_id` (`0027`) — diferente de
-- `catalog_lookups`, que é da organização —, então há o que levar junto.
--
-- Sem `ON DELETE`: apagar obra que tem documento é recusado pelo banco, e não
-- convertido em nulo silencioso. Mesmo desenho que a `0027` usou para o cliente
-- da obra.
ALTER TABLE quotes ADD CONSTRAINT fk_quotes_work
  FOREIGN KEY (tenant_id, work_id) REFERENCES works (tenant_id, id);
ALTER TABLE orders ADD CONSTRAINT fk_orders_work
  FOREIGN KEY (tenant_id, work_id) REFERENCES works (tenant_id, id);

-- A pergunta que o elo cria: "os documentos desta obra". É o que `filters`
-- publica com `workId`, e sem índice ela varre a tabela inteira de documentos
-- para achar meia dúzia. PARCIAL porque venda de balcão não tem obra, e a
-- maioria das linhas antigas nasce com `NULL`.
CREATE INDEX ix_quotes_tenant_work ON quotes (tenant_id, work_id) WHERE work_id IS NOT NULL;
CREATE INDEX ix_orders_tenant_work ON orders (tenant_id, work_id) WHERE work_id IS NOT NULL;
