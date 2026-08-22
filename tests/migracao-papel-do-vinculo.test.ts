import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
})

afterAll(async () => {
  await banco?.encerrar()
})

describe('0033 — papel do vínculo por identificador', () => {
  it('guarda `role_id` obrigatório, referenciado, e não conserva a coluna `role`', async () => {
    // Se a migração só acrescentar uma coluna opcional, ou deixar a antiga como
    // fonte da verdade, o vínculo continuará poder apontar para texto mutável.
    // A tabela de verdade é a fronteira: a consulta observa o schema aplicado,
    // não a redação da migration.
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
    expect(chaves).toHaveLength(1)

    const { rows: pessoas } = await banco.dono.query<{ id: string }>(
      `INSERT INTO employees (email, name, password_hash)
       VALUES ($1, 'Pessoa sem papel', 'x') RETURNING id`,
      [`sem-papel-${randomUUID()}@cabinet.test`],
    )
    const pessoa = pessoas[0]?.id
    if (!pessoa) throw new Error('employee não criado')
    await expect(
      comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
        cliente.query(
          'INSERT INTO employee_company (tenant_id, employee_id, role_id) VALUES ($1, $2, $3)',
          [banco.cenario.abacaxi, pessoa, randomUUID()],
        ),
      ),
    ).rejects.toThrow(/role_id_fkey|foreign key/i)
  })
})
