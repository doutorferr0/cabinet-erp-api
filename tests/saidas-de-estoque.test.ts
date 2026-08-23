/**
 * Ajuste em lote e requisição de consumo interno (`0069`).
 *
 * Arquivo próprio pela mesma razão que separou `documentos-de-estoque.test.ts`:
 * **estes documentos não têm rota** — o contrato não publica operação nenhuma
 * casando `adjust|requisition` —, então o que se exercita é o MÓDULO, dentro de
 * `comEmpresa`, que é a mesma transação recortada que a borda abriria.
 *
 * **O contraste com a transferência é o que este arquivo mede de mais
 * importante.** Transferir muda de prateleira: o total da empresa NÃO anda.
 * Ajustar e requisitar CRIAM ou DESTROEM peça: o total anda junto com o saldo do
 * depósito. Os dois comportamentos saem do mesmo `lancarMovimento`, e um caso
 * que não os separe deixaria passar o defeito mais caro do módulo — o de somar o
 * delta na conta errada.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import { ErroHttp } from '../src/core/http/problema.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { lancarAjuste } from '../src/modules/estoque/ajuste.ts'
import { lancarMovimento } from '../src/modules/estoque/lancamento.ts'
import { lancarRequisicao } from '../src/modules/estoque/requisicao.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** Abastece PELO KARDEX — o único caminho de escrita de estoque do repo. */
async function abastecer(deposito: string, variante: string, quantidade: string): Promise<void> {
  await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    await lancarMovimento(bancoTipado(cliente), {
      empresa: banco.cenario.abacaxi,
      varianteId: variante,
      localId: deposito,
      delta: quantidade,
      motivo: 'carga do cenário',
      funcionarioId: null,
      origem: { tipo: 'manual' },
    })
  })
}

async function saldo(deposito: string, variante: string): Promise<number> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ qty: string }>(
      'SELECT qty FROM stock_balances WHERE location_id = $1 AND variant_id = $2',
      [deposito, variante],
    )
    return Number(rows[0]?.qty ?? '0')
  })
}

async function totalDaEmpresa(variante: string): Promise<number> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ stock_qty: string }>(
      'SELECT stock_qty FROM product_tenant WHERE variant_id = $1',
      [variante],
    )
    return Number(rows[0]?.stock_qty ?? '0')
  })
}

async function movimentosDe(documento: string) {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ delta: string; source_type: string; source_id: string }>(
      'SELECT delta, source_type, source_id FROM stock_movements WHERE source_id = $1 ORDER BY delta',
      [documento],
    )
    return rows
  })
}

async function recusa(trabalho: () => Promise<unknown>): Promise<ErroHttp> {
  try {
    await trabalho()
  } catch (erro) {
    if (erro instanceof ErroHttp) return erro
    throw erro
  }
  throw new Error('esperava recusa, e a operação passou')
}

describe('ajuste em lote', () => {
  it('um documento, N movimentos `adjustment`, e o total da empresa ANDA', async () => {
    const deposito = banco.cenario.depositoAbacaxi
    const a = banco.cenario.varianteAbacaxi
    const b = banco.cenario.varianteUva
    await abastecer(deposito, a, '20')
    await abastecer(deposito, b, '20')

    const antesA = await saldo(deposito, a)
    const antesB = await saldo(deposito, b)
    const totalAntesA = await totalDaEmpresa(a)

    const doc = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
      lancarAjuste(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        reason: 'inventário de fim de mês',
        employeeId: null,
        linhas: [
          { variantId: a, delta: '-3' },
          { variantId: b, delta: '2' },
        ],
      }),
    )

    expect(doc.movimentos).toHaveLength(2)
    const gravados = await movimentosDe(doc.id)
    expect(gravados).toHaveLength(2)
    expect(gravados.every((m) => m.source_type === 'adjustment')).toBe(true)
    expect(gravados.every((m) => m.source_id === doc.id)).toBe(true)
    // Os dois SENTIDOS no mesmo documento: o ajuste não é só baixa.
    expect(gravados.map((m) => m.delta)).toEqual(['-3.000', '2.000'])

    expect(await saldo(deposito, a)).toBe(antesA - 3)
    expect(await saldo(deposito, b)).toBe(antesB + 2)
    // **O contraste com a transferência.** Ajustar DESTRÓI peça, então o total da
    // empresa anda junto. Na transferência este número fica parado — e é o mesmo
    // `lancarMovimento` nos dois casos, então sem este par de asserções o defeito
    // de somar na conta errada passaria verde num dos dois.
    expect(await totalDaEmpresa(a)).toBe(totalAntesA - 3)
  })

  it('ajuste que zeraria o saldo abaixo de zero é recusado, sem deixar metade', async () => {
    const deposito = banco.cenario.depositoAbacaxi
    const variante = banco.cenario.varianteAbacaxi
    const antes = await saldo(deposito, variante)

    const erro = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        lancarAjuste(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          locationId: deposito,
          reason: 'baixa impossível',
          employeeId: null,
          linhas: [
            { variantId: variante, delta: '-1' },
            { variantId: variante, delta: '-999999' },
          ],
        }),
      ),
    )
    expect(erro.status).toBe(409)
    // A PRIMEIRA linha já tinha passado quando a segunda bateu na parede. Sem
    // esta asserção o caso não distinguiria "recusou" de "recusou pela metade".
    expect(await saldo(deposito, variante)).toBe(antes)
  })

  it('recusa lote vazio e depósito da outra empresa', async () => {
    const vazio = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        lancarAjuste(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          locationId: banco.cenario.depositoAbacaxi,
          reason: 'sem linhas',
          employeeId: null,
          linhas: [],
        }),
      ),
    )
    expect(vazio.status).toBe(409)

    // 404 e não 403: a política some com a linha antes de o módulo a ver, então
    // o galpão da vizinha é indistinguível de um que não existe.
    const alheio = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        lancarAjuste(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          locationId: banco.cenario.depositoUva,
          reason: 'no galpão da vizinha',
          employeeId: null,
          linhas: [{ variantId: banco.cenario.varianteAbacaxi, delta: '1' }],
        }),
      ),
    )
    expect(alheio.status).toBe(404)
  })
})

describe('requisição de consumo interno', () => {
  it('consome com quantidade POSITIVA na linha e delta NEGATIVO no kardex', async () => {
    const deposito = banco.cenario.depositoAbacaxi
    const variante = banco.cenario.varianteAbacaxi
    await abastecer(deposito, variante, '10')
    const antes = await saldo(deposito, variante)
    const totalAntes = await totalDaEmpresa(variante)

    const doc = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
      lancarRequisicao(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        purpose: 'amostra para o showroom',
        employeeId: null,
        linhas: [{ variantId: variante, quantity: '4' }],
      }),
    )

    const gravados = await movimentosDe(doc.id)
    expect(gravados).toHaveLength(1)
    expect(gravados[0]?.source_type).toBe('requisition')
    // A linha guarda POSITIVO, o kardex recebe NEGATIVO — o sinal é da operação,
    // não do operador.
    expect(gravados[0]?.delta).toBe('-4.000')
    expect(await saldo(deposito, variante)).toBe(antes - 4)
    // Consumo interno DESTRÓI peça: o total da empresa anda, como no ajuste e ao
    // contrário da transferência.
    expect(await totalDaEmpresa(variante)).toBe(totalAntes - 4)

    const linha = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ quantity: string }>(
        'SELECT quantity FROM stock_requisition_items WHERE requisition_id = $1',
        [doc.id],
      )
      return rows[0]?.quantity
    })
    expect(linha).toBe('4.000')
  })

  it('NÃO herda o `permitirNegativo` da expedição — consumo próprio bate na parede', async () => {
    // A exceção existe para a separação de venda, onde a peça já foi prometida ao
    // cliente e o que atrasou foi a nota do fornecedor. Consumo próprio não tem
    // essa urgência, e o campo é opt-in justamente para que ninguém o herde em
    // silêncio. Este caso é o que reprova no dia em que alguém "uniformizar".
    const deposito = banco.cenario.depositoAbacaxi
    const variante = banco.cenario.varianteAbacaxi
    const antes = await saldo(deposito, variante)

    const erro = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        lancarRequisicao(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          locationId: deposito,
          purpose: 'consumir mais do que existe',
          employeeId: null,
          linhas: [{ variantId: variante, quantity: '999999' }],
        }),
      ),
    )
    expect(erro.status).toBe(409)
    expect(await saldo(deposito, variante)).toBe(antes)
  })

  it('depósito INATIVO não recebe requisição — 409, não 404', async () => {
    const inativo = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO stock_locations (tenant_id, code, name, active)
         VALUES ($1, 'DESATIVADO', 'Galpão fechado', false) RETURNING id`,
        [banco.cenario.abacaxi],
      )
      return rows[0]?.id as string
    })

    const erro = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        lancarRequisicao(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          locationId: inativo,
          purpose: 'galpão fechado',
          employeeId: null,
          linhas: [{ variantId: banco.cenario.varianteAbacaxi, quantity: '1' }],
        }),
      ),
    )
    // 409 e não 404: o depósito EXISTE e é da empresa. A tela precisa da
    // diferença — 404 manda procurar outro, 409 manda reativar.
    expect(erro.status).toBe(409)
  })
})
