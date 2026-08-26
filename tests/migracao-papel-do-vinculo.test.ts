import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrar } from '../src/core/db/migrar.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBancoAte } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBancoAte('0035_estoque_origem_e_reserva.sql')
})

afterAll(async () => {
  await banco?.encerrar()
})

describe('0054 — papel do vínculo por identificador', () => {
  it('preserva vínculos de empresas distintas ao migrar sem GUC e restaura FORCE RLS', async () => {
    const primeiro = await criarVinculoAntigo(banco.cenario.abacaxi, 'viewer')
    const segundo = await criarVinculoAntigo(banco.cenario.uva, 'operator-full')

    // A conexão do migrador é `cabinet_owner`, aberta sem `app.current_tenant`.
    // Se o backfill depender do GUC, a própria 0054 tem de falhar aqui.
    await migrar(banco.urlDono)

    const { rows: colunas } = await banco.dono.query<{
      column_name: string
      data_type: string
      is_nullable: 'YES' | 'NO'
    }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'employee_company'
          AND column_name IN ('role_id', 'role')
        ORDER BY column_name`,
    )
    expect(colunas).toEqual([{ column_name: 'role_id', data_type: 'uuid', is_nullable: 'NO' }])

    const { rows: chaves } = await banco.dono.query<{ conname: string }>(
      `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (c.conkey)
        WHERE c.contype = 'f'
          AND t.relname = 'employee_company'
          AND a.attname = 'role_id'
          AND c.confrelid = 'org_roles'::regclass`,
    )
    expect(chaves).toEqual([{ conname: 'employee_company_role_id_fkey' }])

    await expect(
      banco.dono.query('SELECT tenant_id, employee_id FROM employee_company'),
    ).resolves.toMatchObject({ rows: [] })

    await expect(vinculoDepois(banco.cenario.abacaxi, primeiro.employeeId)).resolves.toEqual({
      tenantId: banco.cenario.abacaxi,
      employeeId: primeiro.employeeId,
      roleId: primeiro.roleId,
      slug: 'viewer',
    })
    await expect(vinculoDepois(banco.cenario.uva, segundo.employeeId)).resolves.toEqual({
      tenantId: banco.cenario.uva,
      employeeId: segundo.employeeId,
      roleId: segundo.roleId,
      slug: 'operator-full',
    })

    const { rows: rls } = await banco.dono.query<{
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(
      `SELECT relrowsecurity, relforcerowsecurity
         FROM pg_class WHERE oid = 'employee_company'::regclass`,
    )
    expect(rls).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }])

    const { rows: indice } = await banco.dono.query<{ colunas: string }>(
      `SELECT string_agg(a.attname, ',' ORDER BY chave.ord) AS colunas
         FROM pg_index i
         JOIN pg_class indice ON indice.oid = i.indexrelid
         JOIN pg_class tabela ON tabela.oid = i.indrelid
         JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS chave(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = tabela.oid AND a.attnum = chave.attnum
        WHERE indice.relname = 'ix_employee_company_role_id'
        GROUP BY i.indexrelid`,
    )
    expect(indice).toEqual([{ colunas: 'tenant_id,role_id' }])
  })
})

async function criarVinculoAntigo(
  tenantId: string,
  slug: string,
): Promise<{ employeeId: string; roleId: string }> {
  const { rows } = await banco.dono.query<{ id: string }>(
    // **Com `password_hash`, e é a versão que manda.** Esta bateria migra até a
    // `0053` de propósito, para provar o upgrade por cima de dados que já
    // existiam — e naquele instante a coluna existe e é `NOT NULL`. A `0088`, que
    // a tirou, ainda não rodou aqui.
    `INSERT INTO employees (email, name, password_hash)
     VALUES ($1, 'Pessoa do upgrade', 'nao-e-hash-de-verdade') RETURNING id`,
    [`upgrade-${randomUUID()}@cabinet.test`],
  )
  const employeeId = rows[0]?.id
  if (!employeeId) throw new Error('employee não criado')
  const { rows: papeis } = await banco.dono.query<{ id: string }>(
    'SELECT id FROM org_roles WHERE slug = $1',
    [slug],
  )
  const roleId = papeis[0]?.id
  if (!roleId) throw new Error(`papel não criado: ${slug}`)
  await comEmpresa(banco.dono, tenantId, (cliente) =>
    cliente.query(
      'INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1, $2, $3)',
      [tenantId, employeeId, slug],
    ),
  )
  return { employeeId, roleId }
}

async function vinculoDepois(
  tenantId: string,
  employeeId: string,
): Promise<{ tenantId: string; employeeId: string; roleId: string; slug: string }> {
  return comEmpresa(banco.dono, tenantId, async (cliente) => {
    const { rows } = await cliente.query<{
      tenant_id: string
      employee_id: string
      role_id: string
      slug: string
    }>(
      `SELECT ec.tenant_id, ec.employee_id, ec.role_id, r.slug
         FROM employee_company ec
         JOIN org_roles r ON r.id = ec.role_id
        WHERE ec.tenant_id = $1 AND ec.employee_id = $2`,
      [tenantId, employeeId],
    )
    const vinculo = rows[0]
    if (!vinculo) throw new Error('vínculo não preservado')
    return {
      tenantId: vinculo.tenant_id,
      employeeId: vinculo.employee_id,
      roleId: vinculo.role_id,
      slug: vinculo.slug,
    }
  })
}
