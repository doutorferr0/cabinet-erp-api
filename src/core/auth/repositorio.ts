/**
 * As consultas de identidade. Duas famílias, e a diferença importa:
 *
 * - `employees` é GLOBAL na organização (sem RLS) — pode ser lida pelo pool.
 *   **Ela é a FICHA, não a credencial.** Hash de senha e pendência de troca
 *   saíram deste banco na `0088` e moram em `credentials`, no controle: quem
 *   autentica é `src/core/auth/credencial.ts`, e este arquivo só responde sobre
 *   quem a pessoa é depois de ela já ter entrado.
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
  active: boolean
}

export type Vinculo = {
  tenantId: string
  name: string
  role: string
  features: string[]
}

/**
 * A ficha da pessoa neste banco de produto.
 *
 * Não existe mais busca por e-mail aqui, e a ausência é a arquitetura: procurar
 * pessoa por e-mail é o que o LOGIN faz, e o login acontece antes de haver banco
 * de produto escolhido. Quem procura por e-mail é `credencialPorEmail`, no
 * controle. Este caminho só é alcançável por id, e só depois da sessão existir.
 */
export async function pessoaPorId(pool: Pool, id: string): Promise<Pessoa | null> {
  const { rows } = await pool.query<Pessoa>(
    'SELECT id, email, name, active FROM employees WHERE id = $1',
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
        `SELECT r.slug AS role
           FROM employee_company ec
           JOIN org_roles r ON r.id = ec.role_id
          WHERE ec.employee_id = $1 AND ec.active`,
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
 * **`JOIN`, e não texto solto.** Desde a `0054` a FK garante que todo `role_id`
 * existe em `org_roles`; só uma definição de papel real resolve poder. Banco em
 * estado que este código não sabe interpretar não vira permissão: adivinhar aqui
 * seria escolher entre negar tudo e liberar algo, sem base para nenhum dos dois.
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
    grants_all: boolean
    active: boolean
    permissions: string[]
  }>(
    `SELECT r.slug AS role,
            r.grants_all,
            r.active,
            coalesce(
              array_agg(rp.permission) FILTER (WHERE rp.permission IS NOT NULL),
              '{}'
            ) AS permissions
       FROM employee_company ec
       JOIN org_roles r ON r.id = ec.role_id
       LEFT JOIN org_role_permissions rp ON rp.role_id = r.id
      WHERE ec.employee_id = $1 AND ec.active
      GROUP BY r.slug, r.grants_all, r.active`,
    [employeeId],
  )
  const linha = rows[0]
  if (linha === undefined) return null
  if (!linha.active) return { papel: linha.role, tudo: false, permissoes: new Set() }
  return {
    papel: linha.role,
    tudo: linha.grants_all,
    permissoes: new Set(linha.permissions.filter(ehPermissao)),
  }
}
