-- A obra deixa de ser só texto livre no documento. `project_name` continua:
-- ele é o texto congelado/digitado; `work_id` é a identidade estável que liga
-- orçamentos e pedidos ao cadastro de obras e permite filtrar o histórico.

ALTER TABLE quotes ADD COLUMN work_id uuid;
ALTER TABLE quotes
  ADD CONSTRAINT fk_quotes_work
  FOREIGN KEY (tenant_id, work_id) REFERENCES works (tenant_id, id);
CREATE INDEX ix_quotes_tenant_work ON quotes (tenant_id, work_id);

ALTER TABLE orders ADD COLUMN work_id uuid;
ALTER TABLE orders
  ADD CONSTRAINT fk_orders_work
  FOREIGN KEY (tenant_id, work_id) REFERENCES works (tenant_id, id);
CREATE INDEX ix_orders_tenant_work ON orders (tenant_id, work_id);
