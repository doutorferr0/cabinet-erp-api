/**
 * As consultas da ficha do colaborador — UMA cópia, usada pelas cinco operações.
 *
 * O `EmployeeDetailDto` é a resposta de `GET`, de `POST`, de `PUT` e das duas
 * rotas de `/link`. Cinco montagens do mesmo objeto divergiriam no primeiro campo
 * novo, e o defeito apareceria como coluna que existe no detalhe e some depois de
 * gravar — exatamente o tipo de diferença que ninguém procura.
 *
 * **Datas saem como `::text`.** O contrato declara `format: date` — dia sem hora.
 * O driver `pg` converte `date` para `Date` de JavaScript, que o serializador
 * transformaria em instante com fuso; `::text` entrega `YYYY-MM-DD`, que é o que
 * o contrato pede. Mesma decisão do orçamento, na `consulta.ts` de lá.
 *
 * **Nenhuma consulta escreve `WHERE tenant_id`.** `employees` é global e não tem
 * o que recortar; `employee_company` é recortado pela política do Postgres sobre
 * a empresa que a borda declarou na transação. O `LEFT JOIN` é o que faz a
 * semântica que o contrato exige: colaborador sem vínculo NESTA empresa devolve
 * os campos do vínculo em `null` e não 404 — ele existe, só não trabalha aqui.
 */

import type { PoolClient } from 'pg'

/**
 * Os papéis de permissão — conjunto FECHADO, e o mesmo dos dois lados.
 *
 * Fonte: `src/data/papeis.ts` do `cabinet-erp-web`, que registra o CHECK do
 * schema canônico. A migração `0014` grava o mesmo conjunto no banco; aqui ele
 * existe para o valor errado virar **400 com o campo destacado** em vez do 500
 * que a violação de CHECK daria.
 *
 * Papel NÃO é cargo: cargo é `job_title_id`, lookup kind `CARGO`, e muda com a
 * empresa sem mexer em permissão nenhuma.
 */
export const PAPEIS = ['owner', 'admin', 'operator-full', 'operator-sales', 'viewer'] as const

export type Papel = (typeof PAPEIS)[number]

/** Os `kind` de `catalog_lookups` que a ficha aceita, por campo do DTO. */
export const KIND_DO_SETOR = 'SETOR'
export const KIND_DO_CARGO = 'CARGO'

/**
 * Os dois níveis numa linha só, e o `LEFT JOIN` que os junta.
 *
 * `e.active` é o cadastro na ORGANIZAÇÃO; `ec.active` é o vínculo com ESTA
 * empresa. Os dois viajam separados no `EmployeeDetailDto` — diferente do
 * `EmployeeDto` da listagem, que tem um `active` só e por isso precisa da
 * conjunção. Aqui a tela mostra as duas perguntas porque são duas perguntas:
 * sair de uma empresa não é sair do grupo.
 */
const COLUNAS_DA_FICHA = `e.id, e.name, e.document, e.email, e.phone, e.photo_url,
       e.active,
       ec.role,
       ec.sector_id,    setor.name AS sector_name,
       ec.job_title_id, cargo.name AS job_title_name,
       ec.hired_at::text     AS hired_at,
       ec.dismissed_at::text AS dismissed_at,
       ec.customer_facing,
       ec.active AS link_active,
       (ec.employee_id IS NOT NULL) AS tem_vinculo`

const DA_FICHA = `FROM employees e
       LEFT JOIN employee_company ec    ON ec.employee_id = e.id
       LEFT JOIN catalog_lookups  setor ON setor.id = ec.sector_id
       LEFT JOIN catalog_lookups  cargo ON cargo.id = ec.job_title_id`

export type LinhaDaFicha = {
  id: string
  name: string
  document: string | null
  email: string
  phone: string | null
  photo_url: string | null
  active: boolean
  role: string | null
  sector_id: string | null
  sector_name: string | null
  job_title_id: string | null
  job_title_name: string | null
  hired_at: string | null
  dismissed_at: string | null
  customer_facing: boolean | null
  link_active: boolean | null
  /**
   * Existe vínculo com a empresa ativa?
   *
   * Não dá para deduzir de `link_active`: vínculo DESLIGADO devolve `false` ali,
   * e vínculo ausente devolve `false` também — colapsar os dois faria
   * `UpdateEmployeeLink` responder 404 para quem tem vínculo inativo, quando o
   * que ele quer é justamente religá-lo.
   */
  tem_vinculo: boolean
}

/** A ficha por id. `null` = não existe na ORGANIZAÇÃO — 404 de verdade. */
export async function fichaPorId(cliente: PoolClient, id: string): Promise<LinhaDaFicha | null> {
  const { rows } = await cliente.query<LinhaDaFicha>(
    `SELECT ${COLUNAS_DA_FICHA} ${DA_FICHA} WHERE e.id = $1`,
    [id],
  )
  return rows[0] ?? null
}

/**
 * Quem já usa este e-mail no GRUPO.
 *
 * `lower(email)` casa com `uq_employees_email_lower`, o índice funcional da
 * `0001`. Perguntar antes é o que transforma a colisão em **409 com frase** em
 * vez do 500 que a violação de índice único daria — e o e-mail é a credencial,
 * então "já cadastrado" é informação que o operador precisa ver.
 */
export async function porEmail(cliente: PoolClient, email: string): Promise<{ id: string } | null> {
  const { rows } = await cliente.query<{ id: string }>(
    'SELECT id FROM employees WHERE lower(email) = lower($1)',
    [email],
  )
  return rows[0] ?? null
}

/**
 * O uuid existe em `catalog_lookups` COM o `kind` pedido?
 *
 * A FK da `0014` só garante que o uuid existe na tabela — ela não sabe distinguir
 * um `CARGO` de uma `MARCA`. Sem esta conferência, mandar o id de uma marca em
 * `jobTitleId` gravaria sem erro e a ficha exibiria a marca como cargo.
 */
export async function ehLookupDoKind(
  cliente: PoolClient,
  id: string,
  kind: string,
): Promise<boolean> {
  const { rows } = await cliente.query(
    'SELECT 1 FROM catalog_lookups WHERE id = $1 AND kind = $2',
    [id, kind],
  )
  return rows.length > 0
}
