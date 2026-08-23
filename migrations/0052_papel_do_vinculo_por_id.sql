-- A chave humana (`slug`) do papel pode ser editada pelo CRUD; o vínculo precisa
-- da identidade estável (`id`). Esta migração troca a referência sem perder os
-- vínculos existentes: os cinco templates e quaisquer papéis customizados já
-- possuem slug único em `org_roles` desde a 0031.

ALTER TABLE employee_company ADD COLUMN role_id uuid REFERENCES org_roles (id);

-- `employee_company` já está com RLS ENABLE + FORCE desde a 0002. Esta migração
-- roda como `cabinet_owner`, sem `app.current_tenant`; com FORCE, o dono não vê
-- vínculo algum e o backfill termina em `UPDATE 0`. Mantemos RLS HABILITADO e
-- retiramos somente o FORCE no bloco: o owner volta a enxergar as linhas para
-- convertê-las. O migrador executa este arquivo numa transação, portanto uma
-- falha devolve também o FORCE ao estado anterior. Precedente: 0030, linhas
-- 159–199.
ALTER TABLE employee_company NO FORCE ROW LEVEL SECURITY;

UPDATE employee_company ec
   SET role_id = r.id
  FROM org_roles r
 WHERE r.slug = ec.role;

ALTER TABLE employee_company FORCE ROW LEVEL SECURITY;

ALTER TABLE employee_company ALTER COLUMN role_id SET NOT NULL;

ALTER TABLE employee_company DROP CONSTRAINT fk_employee_company_role;
DROP INDEX ix_employee_company_role;
ALTER TABLE employee_company DROP COLUMN role;

CREATE INDEX ix_employee_company_role_id ON employee_company (tenant_id, role_id);
