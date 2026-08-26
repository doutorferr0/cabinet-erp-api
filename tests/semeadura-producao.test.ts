import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { semearProducao } from '../src/core/db/semear-producao.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

describe('semeadura de produção', () => {
  it('vincula o admin ao role_id ativo e não duplica na segunda rodada', async () => {
    const sufixo = randomUUID().slice(0, 8)
    const config = {
      organizacao: { code: `ORG-${sufixo}`, name: 'Organização de produção' },
      empresa: {
        code: `EMP-${sufixo}`,
        name: 'Empresa de produção',
        cnpj: `123456${sufixo.toUpperCase()}`.slice(0, 14),
        features: ['suppliers'],
      },
      admin: {
        email: `admin-${sufixo}@cabinet.test`,
        nome: 'Admin de produção',
        senha: 'senha-de-producao-segura',
        papel: 'admin',
        trocarSenha: false,
      },
      amostraFake: false,
    }

    const primeira = await semearProducao(banco.dono, banco.donoDoControle, config)
    const segunda = await semearProducao(banco.dono, banco.donoDoControle, config)
    const rows = await comEmpresa(banco.dono, primeira.empresa.id, async (cliente) => {
      const vinculos = await cliente.query<{ slug: string; n: string }>(
        `SELECT r.slug, count(*)::text AS n
           FROM employee_company ec
           JOIN org_roles r ON r.id = ec.role_id
          WHERE ec.tenant_id = $1 AND ec.employee_id = $2
          GROUP BY r.slug`,
        [primeira.empresa.id, primeira.admin.id],
      )
      return vinculos.rows
    })

    expect(rows).toEqual([{ slug: 'admin', n: '1' }])
    expect(segunda.admin.vinculoCriado).toBe(false)
  })
})
