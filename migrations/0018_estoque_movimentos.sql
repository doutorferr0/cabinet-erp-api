-- Estoque: o kardex. Saldo é cache DERIVADO; a verdade é a sequência de
-- movimentos, e ela é append-only.
--
-- ADR-009, na forma que o repo de referência pagou para aprender: o legado
-- escrevia o saldo por VALOR ABSOLUTO (`set Epr_estoque = :valor`) com o log à
-- parte — duas baixas concorrentes se perdiam e o log divergia do saldo sem
-- sinal. Aqui a escrita é SEMPRE na mesma transação: o saldo anda por delta
-- (`stock_qty + $delta` com lock de linha) e o `balance_after` do movimento é o
-- valor que o UPDATE devolveu — nunca um número calculado em duas queries.
--
-- É tabela POR EMPRESA: o estoque é da empresa, não do grupo. Pacote completo,
-- como manda a regra — PK composta, RLS + FORCE, 4 políticas, índice com
-- tenant na frente, caso próprio na bateria de isolamento.
--
-- As FKs são SIMPLES de propósito: `product_variants` e `employees` são
-- cadastros da ORGANIZAÇÃO (sem tenant) desde a 0005, então não há cruzamento
-- entre empresas a proibir. A regra da FK composta volta a morder no dia em
-- que uma tabela por empresa apontar para OUTRA por empresa — e há teste no
-- catálogo cobrando exatamente isso.
--
-- Append-only por GRANT, não por código (o mesmo padrão de `audit_log`):
-- `cabinet_app` recebe SELECT e INSERT, e nunca UPDATE nem DELETE. Nem um bug
-- de serviço, nem uma credencial de runtime vazada reescreve o passado.
--
-- fonte: propria — ADR-009 (kardex; saldo derivado na mesma transação)
-- tomado: nenhum
-- divergido: precisão `numeric(14,3)` por especificação do user (2026-08-18) —
--   `product_tenant.stock_qty`/`min_stock` seguem `numeric(18,3)` do schema
--   original; o Postgres resolve a soma entre as duas sem perda, mas a
--   divergência de precisão fica registrada aqui, não descoberta depois
CREATE TABLE stock_movements (
  tenant_id     uuid           NOT NULL REFERENCES tenants (id),
  id            uuid           NOT NULL DEFAULT gen_random_uuid(),
  variant_id    uuid           NOT NULL REFERENCES product_variants (id),
  delta         numeric(14, 3) NOT NULL,
  balance_after numeric(14, 3) NOT NULL,
  reason        varchar(160)   NOT NULL,
  -- Nullable como no DTO: movimento de sistema (ETL, rotina) não tem operador.
  employee_id   uuid           REFERENCES employees (id),
  occurred_at   timestamptz    NOT NULL DEFAULT now(),
  -- Sem `updated_at`: kardex não se edita. O GRANT abaixo é quem garante.
  CONSTRAINT pk_stock_movements PRIMARY KEY (tenant_id, id)
);

-- Índice com `tenant_id` na frente, como manda o pacote. Serve à consulta da
-- tela: os movimentos DE UMA variante, na empresa declarada, em ordem de tempo.
CREATE INDEX ix_stock_movements_variante
  ON stock_movements (tenant_id, variant_id, occurred_at);

GRANT SELECT, INSERT ON stock_movements TO cabinet_app;

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado da 0002, repetidas e não
-- fatoradas: migração é foto do schema num instante do tempo. A garantia de que
-- nenhuma tabela por empresa escapa não está na repetição — está no teste que
-- pergunta ao catálogo quem tem `tenant_id`.
CREATE POLICY stock_movements_sel ON stock_movements FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_movements_ins ON stock_movements FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_movements_upd ON stock_movements FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY stock_movements_del ON stock_movements FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
