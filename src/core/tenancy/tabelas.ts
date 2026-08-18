/**
 * As tabelas que existem POR EMPRESA — a lista do lado da aplicação.
 *
 * A migração tem a sua própria cópia, e isso é deliberado: migração é foto do
 * schema num instante do tempo, e se ela lesse esta lista, mudar a lista amanhã
 * reescreveria o passado. Quem cruza as duas é o teste de isolamento, que pergunta
 * ao catálogo do Postgres quem tem `tenant_id` e cobra que os três conjuntos
 * batam. Tabela nova por empresa que nasça sem RLS reprova ali, não em revisão.
 *
 * **Repare no que NÃO está aqui:** `products` e `product_variants`. Desde a
 * migração `0005` o catálogo é da ORGANIZAÇÃO — o contrato manda, e é a mesma
 * forma de `partners`. Por empresa ficou só o que de fato varia entre elas:
 * preço, estoque e mínimo, em `product_tenant`.
 *
 * **Nenhuma destas quatro referencia outra:** todas apontam para cadastro global
 * (`employees`, `product_variants`, `partners`, `tenants`). Por isso o schema não
 * tem mais chave estrangeira composta, e a garantia que resta é o RLS. Tabela
 * nova por empresa que referencie OUTRA tabela por empresa traz a chave composta
 * de volta — é o que impede ligar dado de uma empresa a dado de outra.
 */
export const TABELAS_POR_EMPRESA = [
  'employee_company',
  'product_tenant',
  'partner_tenant',
  'audit_log',
] as const

export type TabelaPorEmpresa = (typeof TABELAS_POR_EMPRESA)[number]
