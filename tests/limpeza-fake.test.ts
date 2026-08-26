/**
 * A limpeza da amostra, e as duas coisas que ela promete.
 *
 * Promessa 1 — **sai INTEIRA**. Não é "sai o que estava na lista": a lista é o que
 * envelhecia. Por isso o primeiro caso não olha para a amostra, olha para a
 * DESCOBERTA: ela tem de enxergar o mesmo conjunto que `TABELAS_POR_EMPRESA`
 * declara. Sem esse caso, uma consulta de catálogo quebrada devolveria zero tabela,
 * a limpeza apagaria nada, e o caso da promessa 2 passaria igual — dado real
 * intocado é exatamente o que acontece quando nada é feito.
 *
 * Promessa 2 — **não encosta no real**. O cenário base já tem duas empresas
 * (`abacaxi`, `uva`) com cadastro, e a semeadura de produção põe uma terceira, a
 * REAL. As três são contadas antes e depois.
 *
 * O caso do meio é o que mede o perigo de verdade: `partner_tenant.partner_id` é
 * `ON DELETE CASCADE` (`0004`), e ação referencial **não passa pelo RLS**. Sem a
 * guarda, apagar um parceiro `DEMO*` que a empresa real adotou levaria o vínculo
 * dela junto, sem erro nenhum — e o teste que só conferisse "a amostra sumiu"
 * ficaria verde por cima disso.
 */

import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inventariar, limparFake, ordemDeExclusao } from '../src/core/db/limpar-fake.ts'
import { EMPRESA_FAKE, semearProducao } from '../src/core/db/semear-producao.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { TABELAS_POR_EMPRESA } from '../src/core/tenancy/tabelas.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
/** A empresa REAL — a que a limpeza não pode encostar. */
let empresaReal: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  const sufixo = randomUUID().slice(0, 8)
  const resumo = await semearProducao(banco.dono, banco.donoDoControle, {
    organizacao: { code: `ORG-${sufixo}`, name: 'Organização real' },
    empresa: {
      code: `AA-${sufixo.slice(0, 4).toUpperCase()}`,
      name: 'Empresa real',
      cnpj: `111111${sufixo.toUpperCase()}`.slice(0, 14),
      features: ['suppliers'],
    },
    admin: {
      email: `dono-${sufixo}@cabinet.test`,
      nome: 'Dono real',
      senha: 'senha-de-producao-segura',
      papel: 'admin',
      trocarSenha: false,
    },
    amostraFake: true,
  })
  empresaReal = resumo.empresa.id
}, 240_000)

afterAll(async () => {
  await banco?.encerrar()
})

/**
 * Quantas linhas por empresa aquela empresa tem, somando TUDO.
 *
 * Varre `TABELAS_POR_EMPRESA` de propósito, e não a descoberta por catálogo que o
 * código sob teste usa: se as duas viessem da mesma fonte, uma descoberta cega
 * mediria zero nos dois lados e concordaria consigo mesma.
 */
async function linhasDaEmpresa(pool: Pool, empresaId: string): Promise<number> {
  return comEmpresa(pool, empresaId, async (cliente) => {
    let total = 0
    for (const tabela of TABELAS_POR_EMPRESA) {
      const { rows } = await cliente.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${tabela}`,
      )
      total += Number(rows[0]?.n ?? '0')
    }
    return total
  })
}

async function contar(pool: Pool, sql: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(sql)
  return Number(rows[0]?.n ?? '0')
}

type FotoDoReal = {
  abacaxi: number
  uva: number
  real: number
  produtos: number
  parceiros: number
  contatos: number
  lookups: number
  empresas: number
  colaboradores: number
}

/** A foto do que NÃO pode mudar: as três empresas de verdade e os mestres não marcados. */
async function fotoDoReal(): Promise<FotoDoReal> {
  return {
    abacaxi: await linhasDaEmpresa(banco.dono, banco.cenario.abacaxi),
    uva: await linhasDaEmpresa(banco.dono, banco.cenario.uva),
    real: await linhasDaEmpresa(banco.dono, empresaReal),
    produtos: await contar(
      banco.dono,
      "SELECT count(*)::text AS n FROM products WHERE code NOT LIKE 'DEMO-%'",
    ),
    parceiros: await contar(
      banco.dono,
      "SELECT count(*)::text AS n FROM partners WHERE document NOT LIKE 'DEMO%'",
    ),
    contatos: await contar(banco.dono, 'SELECT count(*)::text AS n FROM partner_contacts'),
    lookups: await contar(banco.dono, 'SELECT count(*)::text AS n FROM catalog_lookups'),
    empresas: await contar(banco.dono, 'SELECT count(*)::text AS n FROM tenants'),
    colaboradores: await contar(banco.dono, 'SELECT count(*)::text AS n FROM employees'),
  }
}

describe('ordem de exclusão', () => {
  it('põe o filho antes do pai, e o empate sai por nome', () => {
    const ordem = ordemDeExclusao(
      ['quotes', 'quote_items', 'quote_environments', 'tasks'],
      [
        { filho: 'quote_items', pai: 'quotes' },
        { filho: 'quote_environments', pai: 'quotes' },
        { filho: 'quote_items', pai: 'quote_environments' },
      ],
    )
    expect(ordem).toEqual(['quote_items', 'tasks', 'quote_environments', 'quotes'])
  })

  it('não inventa ordem para ciclo — para dizendo quem sobrou', () => {
    expect(() =>
      ordemDeExclusao(
        ['a', 'b', 'c'],
        [
          { filho: 'a', pai: 'b' },
          { filho: 'b', pai: 'a' },
        ],
      ),
    ).toThrow(/ciclo de chave estrangeira.*a, b/s)
  })
})

describe('limpeza da amostra', () => {
  it('a descoberta enxerga TODA tabela por empresa do catálogo', async () => {
    const inventario = await inventariar(banco.dono)

    expect(inventario.empresaId).not.toBeNull()
    // A igualdade é o que impede a limpeza de virar no-op verde: descoberta cega
    // devolve lista curta, e lista curta apaga menos do que promete.
    expect(inventario.porTabela.map((t) => t.rotulo).sort()).toEqual(
      [...TABELAS_POR_EMPRESA].sort(),
    )
    expect(inventario.total).toBeGreaterThan(0)
    // Os três mestres do grupo têm linha marcada — se não tivessem, o caso do
    // CASCADE abaixo estaria medindo o vazio.
    expect(inventario.mestres.every((m) => m.linhas > 0)).toBe(true)
  })

  it('o inventário NÃO escreve — é `SELECT`, não ensaio de `DELETE`', async () => {
    const antes = await fotoDoReal()
    const primeiro = await inventariar(banco.dono)
    const segundo = await inventariar(banco.dono)

    expect(segundo.total).toBe(primeiro.total)
    expect(await fotoDoReal()).toEqual(antes)
  })

  it('recusa por inteiro quando a empresa real adotou um mestre marcado', async () => {
    // `partner_tenant.partner_id` é ON DELETE CASCADE, e cascata não passa pelo RLS:
    // sem a guarda, o `DELETE FROM partners` levaria ESTE vínculo junto, em silêncio.
    const { rows } = await banco.dono.query<{ id: string }>(
      "SELECT id FROM partners WHERE document LIKE 'DEMO%' ORDER BY document LIMIT 1",
    )
    const parceiroId = rows[0]?.id
    expect(parceiroId).toBeDefined()

    await comEmpresa(banco.dono, empresaReal, async (cliente) => {
      await cliente.query(
        "INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, 'ADOTADO')",
        [empresaReal, parceiroId],
      )
    })

    const antes = await fotoDoReal()
    const amostraAntes = await inventariar(banco.dono)
    await expect(limparFake(banco.dono)).rejects.toThrow(/ainda é referenciado por dado que NÃO/)

    // Tudo-ou-nada dos dois lados: o vínculo real continua de pé E a amostra
    // continua INTEIRA, não pela metade.
    expect(await fotoDoReal()).toEqual(antes)
    const amostraDepois = await inventariar(banco.dono)
    expect(amostraDepois.total).toBe(amostraAntes.total)
    expect(amostraDepois.empresaId).toBe(amostraAntes.empresaId)

    await comEmpresa(banco.dono, empresaReal, async (cliente) => {
      await cliente.query('DELETE FROM partner_tenant WHERE partner_id = $1', [parceiroId])
    })
  })

  it('remove a amostra inteira e deixa o cadastro real onde estava', async () => {
    const antes = await fotoDoReal()
    const inventario = await inventariar(banco.dono)
    expect(inventario.total).toBeGreaterThan(0)

    const resumo = await limparFake(banco.dono)
    expect(resumo.removeu).toBe(true)
    expect(resumo.total).toBe(inventario.total)
    // O censo rodou contra as empresas de verdade, e não contra uma lista vazia.
    expect(resumo.empresasIntactas).toHaveLength(3)

    const depois = await inventariar(banco.dono)
    expect(depois.empresaId).toBeNull()
    expect(depois.total).toBe(0)

    // Uma empresa a menos — a da amostra. Todo o resto idêntico.
    expect(await fotoDoReal()).toEqual({ ...antes, empresas: antes.empresas - 1 })
    expect(
      await contar(
        banco.dono,
        `SELECT count(*)::text AS n FROM tenants WHERE code = '${EMPRESA_FAKE.code}'`,
      ),
    ).toBe(0)
  })

  it('a segunda rodada é no-op, não erro', async () => {
    const antes = await fotoDoReal()
    const resumo = await limparFake(banco.dono)

    expect(resumo).toEqual({
      removeu: false,
      porTabela: [],
      mestres: [],
      total: 0,
      empresasIntactas: [],
    })
    expect(await fotoDoReal()).toEqual(antes)
  })
})
