/**
 * As consultas de identidade. Duas famílias, e a diferença importa:
 *
 * - `employees` é GLOBAL na organização (sem RLS) — pode ser lida pelo pool.
 * - `employee_company` é POR EMPRESA (com RLS) — só se lê com empresa declarada.
 *   Por isso `vinculosDe` passa por `emCadaEmpresa`, e `temVinculo` recebe o
 *   cliente da transação em curso, já recortado pela política.
 */

import type { Pool, PoolClient } from 'pg'
import { emCadaEmpresa } from '../tenancy/contexto.ts'

export type Pessoa = {
  id: string
  email: string
  name: string
  password_hash: string
  must_change_password: boolean
  active: boolean
}

export type Vinculo = {
  tenantId: string
  name: string
  role: string
  features: string[]
}

/**
 * Busca por e-mail, normalizando a caixa — casa com o índice funcional
 * `uq_employees_email_lower`. E-mail é global: login não escolhe empresa.
 */
export async function pessoaPorEmail(pool: Pool, email: string): Promise<Pessoa | null> {
  const { rows } = await pool.query<Pessoa>(
    `SELECT id, email, name, password_hash, must_change_password, active
       FROM employees WHERE lower(email) = lower($1)`,
    [email],
  )
  return rows[0] ?? null
}

export async function pessoaPorId(pool: Pool, id: string): Promise<Pessoa | null> {
  const { rows } = await pool.query<Pessoa>(
    `SELECT id, email, name, password_hash, must_change_password, active
       FROM employees WHERE id = $1`,
    [id],
  )
  return rows[0] ?? null
}

/**
 * Em quais empresas esta pessoa trabalha, e com que papel.
 *
 * A lista de empresas candidatas vem de `tenants`, que é global. O vínculo vem
 * de `employee_company`, que é por empresa — daí a volta por `emCadaEmpresa`:
 * cada leitura acontece com a empresa declarada, e nenhuma acontece sem.
 */
export async function vinculosDe(pool: Pool, employeeId: string): Promise<Vinculo[]> {
  const { rows: empresas } = await pool.query<{ id: string; name: string; features: string[] }>(
    'SELECT id, name, features FROM tenants WHERE active ORDER BY code',
  )
  const porId = new Map(empresas.map((e) => [e.id, e]))

  const achados = await emCadaEmpresa(
    pool,
    empresas.map((e) => e.id),
    async (cliente) => {
      const { rows } = await cliente.query<{ role: string }>(
        'SELECT role FROM employee_company WHERE employee_id = $1 AND active',
        [employeeId],
      )
      return rows[0]?.role ?? null
    },
  )

  const vinculos: Vinculo[] = []
  for (const { empresaId, resultado } of achados) {
    const empresa = porId.get(empresaId)
    if (resultado === null || empresa === undefined) continue
    vinculos.push({
      tenantId: empresaId,
      name: empresa.name,
      role: resultado,
      // Sempre presente, nunca omitido: o contrato diz que ausência viraria
      // "não sei" e obrigaria a tela a adivinhar entre esconder e mostrar tudo.
      features: empresa.features ?? [],
    })
  }
  return vinculos
}

/**
 * Confere o vínculo DENTRO da transação já recortada pela política.
 *
 * A consulta não escreve `WHERE tenant_id`: a empresa já foi declarada, então
 * `employee_company` já sai recortada. Se a empresa declarada não for do
 * operador, a linha simplesmente não existe deste lado da política.
 */
export async function temVinculo(cliente: PoolClient, employeeId: string): Promise<boolean> {
  const { rows } = await cliente.query(
    'SELECT 1 FROM employee_company WHERE employee_id = $1 AND active',
    [employeeId],
  )
  return rows.length > 0
}
