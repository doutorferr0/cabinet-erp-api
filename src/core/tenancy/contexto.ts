/**
 * O PONTO ÚNICO onde a empresa ativa entra na conexão.
 *
 * O recorte entre empresas não é um `WHERE tenant_id = ...` que alguém pode
 * esquecer — é política do Postgres (ver `migrations/0002_rls_multiempresa.sql`).
 * Este módulo é a metade que mora na aplicação: declarar, no começo de cada
 * transação, de qual empresa é aquele trabalho.
 *
 * Duas garantias que explicam o formato do código:
 *
 * - **`set_config(..., true)`, nunca `SET`.** `true` é o `is_local`: o valor vale
 *   até o fim da TRANSAÇÃO, então a conexão devolvida ao pool não carrega a
 *   empresa do request anterior. E, ao contrário de `SET`, `set_config` é função
 *   e aceita parâmetro ligado — `SET app.current_tenant = '<uuid>'` só existiria
 *   por interpolação de string, que é como um id vindo do cliente vira injeção.
 * - **Uma transação por unidade de trabalho.** Sem transação, `is_local = true`
 *   valeria só pelo comando seguinte, e a segunda consulta já leria vazio.
 *
 * Nada mais no código pode emitir `set_config('app.current_tenant', ...)`. Isso é
 * cobrado por teste de arquitetura, não por convenção.
 */

import type { Pool, PoolClient } from 'pg'

export const GUC_EMPRESA = 'app.current_tenant'

const SQL_DECLARAR = `SELECT set_config('${GUC_EMPRESA}', $1, true)`

/**
 * Fixa a empresa ativa da transação já aberta neste cliente.
 *
 * Exportada porque o teste de isolamento também precisa declarar; a borda HTTP
 * (hook do Fastify) chama `comEmpresa`, que é o caminho normal.
 */
export async function declararEmpresa(cliente: PoolClient, empresaId: string): Promise<void> {
  await cliente.query(SQL_DECLARAR, [empresaId])
}

/**
 * Abre transação, declara a empresa, roda o trabalho, confirma. Erro desfaz tudo.
 *
 * `empresaId` já chegou aqui autorizado: quem confere sessão (401), empresa
 * declarada (400) e vínculo (403) é a borda, ANTES de qualquer query de negócio.
 * Declarar não é autorizar — o RLS confia no GUC, e o GUC não pode confiar no
 * cliente.
 */
export async function comEmpresa<T>(
  pool: Pool,
  empresaId: string,
  trabalho: (cliente: PoolClient) => Promise<T>,
): Promise<T> {
  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')
    try {
      await declararEmpresa(cliente, empresaId)
      const resultado = await trabalho(cliente)
      await cliente.query('COMMIT')
      return resultado
    } catch (erro) {
      await cliente.query('ROLLBACK')
      throw erro
    }
  } finally {
    cliente.release()
  }
}

/**
 * Leitura que atravessa as empresas do grupo, uma de cada vez.
 *
 * É o `groupScoped` do desenho: read-only, e nunca uma consulta "sem empresa".
 * Existe por um caso concreto — `/auth/tenants` precisa dizer em quais empresas
 * a pessoa trabalha, e `employee_company` é tabela POR EMPRESA. Consultá-la sem
 * declarar empresa devolveria zero linhas, que é o comportamento correto do RLS
 * e a resposta errada para essa pergunta.
 *
 * Redeclarar o GUC dentro da mesma transação é permitido e imediato: `is_local`
 * vale até o COMMIT, não até o próximo comando. Uma transação só, N declarações,
 * e em nenhum instante uma consulta roda com a empresa indefinida.
 *
 * A alternativa seria uma política mais frouxa em `employee_company` — e essa
 * seria a decisão errada: o predicado deixaria de ser um só, e a exceção viraria
 * a porta pela qual a próxima consulta passa.
 */
export async function emCadaEmpresa<T>(
  pool: Pool,
  empresas: readonly string[],
  trabalho: (cliente: PoolClient, empresaId: string) => Promise<T>,
): Promise<Array<{ empresaId: string; resultado: T }>> {
  if (empresas.length === 0) return []
  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN READ ONLY')
    try {
      const saida: Array<{ empresaId: string; resultado: T }> = []
      for (const empresaId of empresas) {
        await declararEmpresa(cliente, empresaId)
        saida.push({ empresaId, resultado: await trabalho(cliente, empresaId) })
      }
      await cliente.query('COMMIT')
      return saida
    } catch (erro) {
      await cliente.query('ROLLBACK')
      throw erro
    }
  } finally {
    cliente.release()
  }
}
