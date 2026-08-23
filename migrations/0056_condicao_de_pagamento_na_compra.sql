-- A ordem de compra nasceu antes do cadastro de condições de pagamento e
-- deixou `payment_term_id` sem referência. Agora que `payment_terms` existe,
-- a chave leva o tenant junto: RLS filtra linhas, mas não valida referências.

ALTER TABLE purchase_orders
  ADD CONSTRAINT fk_purchase_orders_payment_term
  FOREIGN KEY (tenant_id, payment_term_id) REFERENCES payment_terms (tenant_id, id);

CREATE INDEX ix_purchase_orders_payment_term
  ON purchase_orders (tenant_id, payment_term_id);
