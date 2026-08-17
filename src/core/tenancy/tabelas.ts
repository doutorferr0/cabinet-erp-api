/**
 * As tabelas que existem POR EMPRESA — a lista do lado da aplicação.
 *
 * A migração tem a sua própria cópia, e isso é deliberado: migração é foto do
 * schema num instante do tempo, e se ela lesse esta lista, mudar a lista amanhã
 * reescreveria o passado. Quem cruza as duas é o teste de isolamento, que pergunta
 * ao catálogo do Postgres quem tem `tenant_id` e cobra que os três conjuntos
 * batam. Tabela nova por empresa que nasça sem RLS reprova ali, não em revisão.
 */
export const TABELAS_POR_EMPRESA = [
  'employee_company',
  'products',
  'product_variants',
  'product_tenant',
  'partner_tenant',
  'audit_log',
] as const

export type TabelaPorEmpresa = (typeof TABELAS_POR_EMPRESA)[number]
