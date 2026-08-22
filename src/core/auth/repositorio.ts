/**
 * As consultas de identidade. Duas famílias, e a diferença importa:
 *
 * - `employees` é GLOBAL na organização (sem RLS) — pode ser lida pelo pool.
 * - `employee_company` é POR EMPRESA (com RLS) — só se lê com empresa declarada.
 *   Por isso `vinculosDe` passa por `emCadaEmpresa`, e `poderNoVinculo` recebe o
 *   cliente da transação em curso, já recortado pela política.
 *
 * Uma terceira desde a `0031`: `org_roles` e `org_role_permissions` são da
 * ORGANIZAÇÃO (sem `tenant_id`, sem RLS). Elas entram por `JOIN` na consulta do
 * vínculo — a DEFINIÇÃO do papel é compartilhada pelo grupo, a ATRIBUIÇÃO dele
 * continua sendo por empresa.
 */

import type { Pool, PoolClient } from 'pg'
import { emCadaEmpresa } from '../tenancy/contexto.ts'
import { ehPermissao, type Poder } from './permissoes.ts'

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
 * O PODER no vínculo com a empresa ativa, ou `null` se não há vínculo.
 *
 * Confere DENTRO da transação já recortada pela política. A consulta não escreve
 * `WHERE tenant_id`: a empresa já foi declarada, então `employee_company` já sai
 * recortada. Se a empresa declarada não for do operador, a linha simplesmente
 * não existe deste lado da política.
 *
 * **Uma consulta só, como antes.** A borda já pagava esta ida ao banco para
 * saber se o vínculo existe; até 2026-08-22 ela trazia o papel junto e comparava
 * o degrau dele com o exigido pelo caminho. Agora traz o CONJUNTO de ações
 * daquele papel, pelo mesmo preço — o `JOIN` acontece dentro da mesma ida. É
 * também o ÚNICO lugar onde o poder pode ser confiável: aqui ele é dado da
 * empresa declarada, lido sob a política. Vindo do cookie ou do corpo, seria
 * afirmação do cliente sobre o próprio poder.
 *
 * **`LEFT JOIN`, e o `null` que ele produz é deliberado.** Desde a `0031` uma FK
 * garante que todo `role` existe em `org_roles`, então a linha órfã não deveria
 * acontecer. Se acontecer — carga manual, restauração parcial, FK derrubada por
 * engano —, isto devolve `null` e o pedido morre em "sem vínculo", como já fazia
 * o papel fora da lista fechada antes desta mudança. Banco em estado que este
 * código não sabe interpretar não vira permissão: adivinhar aqui seria escolher
 * entre negar tudo e liberar algo, sem base para nenhum dos dois.
 *
 * **Permissão que o catálogo não conhece é DESCARTADA, não propagada.** A coluna
 * é texto livre por desenho (o catálogo mora no código), então uma linha
 * `'produtos:apagar'` sobreviveria ao `CHECK` de formato. Ela não vira poder
 * nenhum aqui — o poder só existe sobre nome que este código sabe exigir.
 */
export async function poderNoVinculo(
  cliente: PoolClient,
  employeeId: string,
): Promise<Poder | null> {
  const { rows } = await cliente.query<{
    role: string
    grants_all: boolean | null
    permissions: string[]
  }>(
    `SELECT ec.role,
            r.grants_all,
            coalesce(
              array_agg(rp.permission) FILTER (WHERE rp.permission IS NOT NULL),
              '{}'
            ) AS permissions
       FROM employee_company ec
       LEFT JOIN org_roles r  ON r.slug = ec.role
       LEFT JOIN org_role_permissions rp ON rp.role_id = r.id
      WHERE ec.employee_id = $1 AND ec.active
      GROUP BY ec.role, r.grants_all`,
    [employeeId],
  )
  const linha = rows[0]
  if (linha === undefined || linha.grants_all === null) return null
  return {
    papel: linha.role,
    tudo: linha.grants_all,
    permissoes: new Set(linha.permissions.filter(ehPermissao)),
  }
}
