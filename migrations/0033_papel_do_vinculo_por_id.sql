-- A chave humana (`slug`) do papel pode ser editada pelo CRUD; o vínculo precisa
-- da identidade estável (`id`). Esta migração troca a referência sem perder os
-- vínculos existentes: os cinco templates e quaisquer papéis customizados já
-- possuem slug único em `org_roles` desde a 0031.

ALTER TABLE employee_company ADD COLUMN role_id uuid REFERENCES org_roles (id);

UPDATE employee_company ec
   SET role_id = r.id
  FROM org_roles r
 WHERE r.slug = ec.role;

ALTER TABLE employee_company ALTER COLUMN role_id SET NOT NULL;

ALTER TABLE employee_company DROP CONSTRAINT fk_employee_company_role;
DROP INDEX ix_employee_company_role;
ALTER TABLE employee_company DROP COLUMN role;

CREATE INDEX ix_employee_company_role_id ON employee_company (tenant_id, role_id);
