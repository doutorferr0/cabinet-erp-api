-- Dados da prova de restauração: DUAS empresas, para que "os dados voltaram" e
-- "as empresas continuam separadas" sejam duas perguntas diferentes.
--
-- Roda como SUPERUSUÁRIO, e não é preguiça: com FORCE ROW LEVEL SECURITY, um
-- INSERT do próprio dono da tabela é recusado pela política `WITH CHECK` sempre
-- que `app.current_tenant` não estiver setado. A mensagem é "new row violates
-- row-level security policy", que parece defeito de schema e não é.
--
-- O schema aqui é o de DEPOIS da 0005: `products` e `product_variants` são
-- mestre da ORGANIZAÇÃO (perderam `tenant_id` e o RLS junto), e quem é por
-- empresa é `product_tenant` — preço, estoque e mínimo daquela variante NAQUELA
-- empresa. É ela a sentinela do isolamento nesta prova.

INSERT INTO tenants (id, code, name, cnpj, organization_id) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 'EMP-A', 'Empresa A da Prova', '11111111111111',
   '0197c1a0-0000-7000-8000-000000000001'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'EMP-B', 'Empresa B da Prova', '22222222222222',
   '0197c1a0-0000-7000-8000-000000000001');

INSERT INTO employees (id, email, name, password_hash) VALUES
  ('eeeeeeee-0000-4000-8000-000000000001', 'prova@cabinet.local', 'Pessoa da Prova',
   '$argon2id$v=19$m=65536,t=3,p=4$naoImportaAqui$naoImportaAqui');

-- Catálogo da organização: um produto só, visto pelas duas empresas.
INSERT INTO products (id, code, description) VALUES
  ('11110000-0000-4000-8000-000000000001', 'PROD-1', 'Chapa MDF 18mm');

INSERT INTO product_variants (id, product_id, finish, size) VALUES
  ('1111aaaa-0000-4000-8000-000000000001', '11110000-0000-4000-8000-000000000001',
   'Branco TX', '2750x1850');

-- É AQUI que as empresas se separam: a mesma variante, preço e estoque
-- diferentes em cada uma. Dinheiro em centavos, quantidade com 3 casas — se o
-- restore mexesse no tipo, apareceria nestas duas linhas.
INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', '1111aaaa-0000-4000-8000-000000000001',
   18990, 42.500, 10.000),
  ('bbbbbbbb-0000-4000-8000-000000000002', '1111aaaa-0000-4000-8000-000000000001',
   20150, 7.250, 5.000);
