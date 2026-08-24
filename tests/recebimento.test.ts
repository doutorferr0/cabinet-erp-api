/**
 * O RECEBIMENTO de compra (`0047`) — conferência, divergência e lançamento.
 *
 * **Sem HTTP, e é por isso que este arquivo existe assim.** `GoodsReceipt` não
 * está no `contracts/openapi-v1.json`: a fase A do G3 é PR no `cabinet-erp-web`
 * e ela mesma espera a fase A do G2 (a ordem de compra). Rota que não está no
 * contrato não existe, então o que há para medir é a REGRA — e ela se mede
 * chamando o módulo dentro de `comEmpresa`, que é a mesma transação recortada
 * que a borda abriria.
 *
 * O que se prova aqui, em ordem de importância:
 *
 *   1. Lançar move ESTOQUE, e move do jeito do ADR-009: `balance_after` sai do
 *      `RETURNING` do UPSERT, e o saldo do depósito, o total da empresa e o
 *      kardex fecham entre si depois.
 *   2. A origem é TIPADA: `source_type = 'purchase'` e `source_id` = o documento
 *      (`0035`). É o que faz o estorno achar a linha sem casar texto livre.
 *   3. Divergência NÃO bloqueia o lançamento parcial — chegaram 8 das 10, lança
 *      8 — mas divergência sem MOTIVO bloqueia a conferência.
 *   4. **Dois recebimentos simultâneos da mesma variante não perdem movimento.**
 *      É o caso que o trilho pediu por escrito, e o único aqui que precisa de
 *      duas transações de verdade abertas ao mesmo tempo — ver a barreira.
 *   5. **Lançar também faz nascer a DÍVIDA**, no mesmo COMMIT, com o preço vindo
 *      da ordem de compra (`0078`). O caso do `ROLLBACK` é o que separa "uma
 *      escrita só" de "duas que quase sempre andam juntas".
 *
 * Modo `nenhuma`: sabotagem não é o assunto. Quem mede política é
 * `tests/isolamento.test.ts`, e é lá que o recorte do recebimento entre empresas
 * ficou.
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import { ErroHttp } from '../src/core/http/problema.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { concluirConferencia, lancarRecebimento } from '../src/modules/recebimento/confirmacao.ts'
import { divergencia, lerRecebimento } from '../src/modules/recebimento/documento.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'
import { semearOrdemDeCompra } from './apoio/compras.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

type LinhaSemeada = {
  variante: string
  descricao?: string
  pedido?: number | null
  recebido: number
  motivo?: string | null
  /** O elo da `0078`: sem ele a linha é AVULSA e não tem preço acordado. */
  ordem?: string
  ordemLinha?: number
}

/** Cria um recebimento em `draft` com a grade dada, e devolve o id. */
async function semearRecebimento(cliente: PoolClient, itens: LinhaSemeada[]): Promise<string> {
  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO goods_receipts (tenant_id, supplier_id, location_id, invoice_number)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [
      banco.cenario.abacaxi,
      banco.cenario.parceiroAbacaxi,
      banco.cenario.depositoAbacaxi,
      `NF-${randomUUID().slice(0, 6)}`,
    ],
  )
  const id = rows[0]?.id
  if (id === undefined) throw new Error('recebimento não foi criado')

  let linha = 0
  for (const item of itens) {
    linha += 1
    await cliente.query(
      `INSERT INTO goods_receipt_items
         (tenant_id, receipt_id, line_number, variant_id, description,
          quantity_ordered, quantity_received, divergence_reason,
          purchase_order_id, purchase_order_line)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        banco.cenario.abacaxi,
        id,
        linha,
        item.variante,
        item.descricao ?? 'Peça conferida',
        item.pedido ?? null,
        item.recebido,
        item.motivo ?? null,
        item.ordem ?? null,
        item.ordemLinha ?? null,
      ],
    )
  }
  return id
}

async function saldoDoDeposito(cliente: PoolClient, variante: string): Promise<number> {
  const { rows } = await cliente.query<{ qty: string }>(
    'SELECT qty FROM stock_balances WHERE location_id = $1 AND variant_id = $2',
    [banco.cenario.depositoAbacaxi, variante],
  )
  return Number(rows[0]?.qty ?? 0)
}

async function movimentosDoDocumento(
  cliente: PoolClient,
  documento: string,
): Promise<Array<{ variant_id: string; delta: string; balance_after: string; reason: string }>> {
  const { rows } = await cliente.query<{
    variant_id: string
    delta: string
    balance_after: string
    reason: string
  }>(
    `SELECT variant_id, delta, balance_after, reason
       FROM stock_movements
      WHERE source_type = 'purchase' AND source_id = $1
      ORDER BY occurred_at, balance_after`,
    [documento],
  )
  return rows
}

describe('1. o lançamento move estoque, e move do jeito do ADR-009', () => {
  it('cada linha com quantidade vira UMA entrada, com a origem tipada no documento', async () => {
    const variante = banco.cenario.varianteAbacaxi
    const antes = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      saldoDoDeposito(cliente, variante),
    )

    const documento = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const tipado = bancoTipado(cliente)
      const id = await semearRecebimento(cliente, [{ variante, pedido: 10, recebido: 10 }])
      await concluirConferencia(tipado, id)
      const lancamento = await lancarRecebimento(cliente, {
        empresa: banco.cenario.abacaxi,
        id,
      })
      expect(lancamento.movimentos).toHaveLength(1)
      expect(lancamento.recebimento.status).toBe('posted')
      return id
    })

    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const movimentos = await movimentosDoDocumento(cliente, documento)
      expect(movimentos).toHaveLength(1)
      expect(Number(movimentos[0]?.delta)).toBe(10)
      // `balance_after` é o saldo do DEPÓSITO depois do movimento (`0030`), e
      // ele sai do `RETURNING` do UPSERT — não de uma segunda consulta.
      expect(Number(movimentos[0]?.balance_after)).toBe(antes + 10)
      expect(await saldoDoDeposito(cliente, variante)).toBe(antes + 10)

      // A conta do ADR-009 fecha nos dois níveis: o saldo do depósito e o total
      // da empresa andaram o mesmo delta, na mesma transação.
      const { rows } = await cliente.query<{ stock_qty: string }>(
        'SELECT stock_qty FROM product_tenant WHERE variant_id = $1',
        [variante],
      )
      expect(Number(rows[0]?.stock_qty)).toBe(antes + 10)
    })
  })

  it('o documento fica lançado com hora, e lançar de novo é recusado', async () => {
    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const tipado = bancoTipado(cliente)
      const id = await semearRecebimento(cliente, [
        { variante: banco.cenario.varianteAbacaxi, pedido: 3, recebido: 3 },
      ])
      await concluirConferencia(tipado, id)
      await lancarRecebimento(cliente, { empresa: banco.cenario.abacaxi, id })

      const { rows } = await cliente.query<{ status: string; posted_at: string | null }>(
        'SELECT status, posted_at FROM goods_receipts WHERE id = $1',
        [id],
      )
      expect(rows[0]?.status).toBe('posted')
      // O `ck_goods_receipts_lancado` já garante o par; aqui o que se mede é que
      // o módulo preencheu o carimbo em vez de deixar o CHECK reprovar.
      expect(rows[0]?.posted_at).not.toBeNull()

      // Duplo clique não dobra o estoque.
      await expect(
        lancarRecebimento(cliente, { empresa: banco.cenario.abacaxi, id }),
      ).rejects.toMatchObject({ status: 409 })
    })
  })

  it('rascunho não lança: o estado do meio não é decoração', async () => {
    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const id = await semearRecebimento(cliente, [
        { variante: banco.cenario.varianteAbacaxi, pedido: 5, recebido: 5 },
      ])
      await expect(
        lancarRecebimento(cliente, { empresa: banco.cenario.abacaxi, id }),
      ).rejects.toMatchObject({ status: 409 })
      expect(await movimentosDoDocumento(cliente, id)).toHaveLength(0)
    })
  })
})

describe('2. divergência: cobra motivo na conferência, não bloqueia o lançamento', () => {
  it('divergir sem motivo reprova a conferência, e o erro aponta a LINHA', async () => {
    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const tipado = bancoTipado(cliente)
      const id = await semearRecebimento(cliente, [
        { variante: banco.cenario.varianteAbacaxi, pedido: 10, recebido: 8 },
      ])
      const erro = await concluirConferencia(tipado, id).catch((e: unknown) => e)
      if (!(erro instanceof ErroHttp)) throw new Error('a conferência não recusou')
      expect(erro.status).toBe(400)
      // `fields[]` é a extensão que o contrato declara, e é o que põe o cursor
      // no lugar certo — um 409 diria só "não dá".
      expect(erro.extensoes.fields).toEqual([
        expect.objectContaining({ path: 'items[1].divergenceReason' }),
      ])
    })
  })

  it('com motivo, lança PARCIAL: chegaram 8 das 10, entram 8', async () => {
    const variante = banco.cenario.varianteAbacaxi
    const antes = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      saldoDoDeposito(cliente, variante),
    )

    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const tipado = bancoTipado(cliente)
      const id = await semearRecebimento(cliente, [
        { variante, pedido: 10, recebido: 8, motivo: 'faltou no caminhão' },
      ])
      await concluirConferencia(tipado, id)
      const lancamento = await lancarRecebimento(cliente, {
        empresa: banco.cenario.abacaxi,
        id,
      })

      expect(lancamento.movimentos).toHaveLength(1)
      expect(Number(lancamento.movimentos[0]?.delta)).toBe(8)
      expect(await saldoDoDeposito(cliente, variante)).toBe(antes + 8)

      // A divergência fica registrada onde ela é a pergunta do comprador para o
      // fornecedor: na linha do documento, e não como trava do almoxarifado.
      const documento = await lerRecebimento(tipado, id)
      const linha = documento?.itens[0]
      if (linha === undefined) throw new Error('a grade do recebimento sumiu')
      expect(divergencia(linha)).toBe(-2)
      // E o kardex diz, no `reason`, que aquela entrada não bateu — quem quiser
      // o documento inteiro segue por `source_id`.
      expect(lancamento.movimentos[0]?.reason).toContain('divergência')
    })
  })

  it('linha com recebido ZERO não vira movimento de delta zero', async () => {
    const chegou = banco.cenario.varianteAbacaxi
    const naoChegou = banco.cenario.varianteUva
    const antesDaQueNaoVeio = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      saldoDoDeposito(cliente, naoChegou),
    )

    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const tipado = bancoTipado(cliente)
      const id = await semearRecebimento(cliente, [
        { variante: chegou, pedido: 4, recebido: 4 },
        { variante: naoChegou, pedido: 6, recebido: 0, motivo: 'em falta no fornecedor' },
      ])
      await concluirConferencia(tipado, id)
      const lancamento = await lancarRecebimento(cliente, {
        empresa: banco.cenario.abacaxi,
        id,
      })

      // Duas linhas, UM movimento: a que não veio está registrada no documento,
      // não numa linha de kardex que afirma que algo aconteceu com a peça.
      expect(lancamento.movimentos).toHaveLength(1)
      expect(lancamento.movimentos[0]?.variant_id).toBe(chegou)
      // E o saldo da que não veio ficou EXATAMENTE onde estava. A asserção é
      // sobre não ter mexido, não sobre o número ser zero: a variante já tem
      // saldo do cenário, e exigir zero mediria o seed, não o lançamento.
      expect(await saldoDoDeposito(cliente, naoChegou)).toBe(antesDaQueNaoVeio)
    })
  })

  it('recebimento AVULSO (sem ordem) não tem divergência, e lança igual', async () => {
    const variante = banco.cenario.varianteAbacaxi
    const antes = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      saldoDoDeposito(cliente, variante),
    )

    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const tipado = bancoTipado(cliente)
      // `pedido: null` é o estado normal enquanto a ordem de compra (G2) não
      // existe — e é diferente de zero, que diria "pediram nada".
      const id = await semearRecebimento(cliente, [{ variante, pedido: null, recebido: 7 }])
      const conferido = await concluirConferencia(tipado, id)
      const linha = conferido.itens[0]
      if (linha === undefined) throw new Error('a grade do recebimento sumiu')
      expect(divergencia(linha)).toBeNull()

      await lancarRecebimento(cliente, { empresa: banco.cenario.abacaxi, id })
      expect(await saldoDoDeposito(cliente, variante)).toBe(antes + 7)
    })
  })
})

describe('3. dois recebimentos simultâneos da mesma variante não perdem movimento', () => {
  /**
   * A barreira, e por que ela é o teste.
   *
   * Sem ela, `Promise.all` de duas chamadas quase sempre roda uma DEPOIS da
   * outra: a primeira confirma antes de a segunda abrir transação, e o caso
   * passa contra um código que lê o saldo numa segunda consulta. Com a barreira,
   * as duas transações estão comprovadamente ABERTAS e recortadas antes de
   * qualquer uma lançar — é aí que a corrida existe de verdade, e é aí que
   * `balance_after` vindo do `RETURNING` do UPSERT se separa de `balance_after`
   * vindo de um `SELECT`.
   */
  function barreiraDe(quantos: number): () => Promise<void> {
    let chegaram = 0
    let liberar: () => void = () => {}
    const aberta = new Promise<void>((resolver) => {
      liberar = resolver
    })
    return async () => {
      chegaram += 1
      if (chegaram === quantos) liberar()
      await aberta
    }
  }

  it('os dois movimentos existem, encadeados, e o saldo é a soma', async () => {
    const variante = banco.cenario.varianteAbacaxi
    const antes = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      saldoDoDeposito(cliente, variante),
    )

    // Os dois documentos nascem conferidos ANTES da corrida: o que se mede é o
    // lançamento simultâneo, não a conferência.
    const documentos = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const tipado = bancoTipado(cliente)
      const ids: string[] = []
      for (const quantidade of [10, 15]) {
        const id = await semearRecebimento(cliente, [
          { variante, pedido: quantidade, recebido: quantidade },
        ])
        await concluirConferencia(tipado, id)
        ids.push(id)
      }
      return ids
    })

    const chegar = barreiraDe(documentos.length)
    const lancamentos = await Promise.all(
      documentos.map((id) =>
        comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
          // Transação já aberta e já recortada. Só depois de as DUAS chegarem
          // aqui é que qualquer uma segue.
          await chegar()
          return await lancarRecebimento(cliente, {
            empresa: banco.cenario.abacaxi,
            id,
          })
        }),
      ),
    )

    expect(lancamentos).toHaveLength(2)

    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      // NENHUM movimento se perdeu: os dois documentos gravaram o seu.
      const porDocumento = await Promise.all(
        documentos.map((id) => movimentosDoDocumento(cliente, id)),
      )
      expect(porDocumento.map((m) => m.length)).toEqual([1, 1])

      // E os dois `balance_after` estão ENCADEADOS: em ordem de saldo, cada um é
      // o anterior mais o PRÓPRIO delta. Se o segundo tivesse lido o saldo numa
      // consulta à parte em vez do `RETURNING` do UPSERT, os dois trariam o mesmo
      // número e o kardex deixaria de explicar o saldo.
      //
      // A asserção é sobre a CADEIA e não sobre quais números saíram, de
      // propósito: quem lançou primeiro é indeterminado — é uma corrida —, e um
      // caso que exigisse `antes + 10` primeiro reprovaria metade das execuções
      // por motivo que não é defeito nenhum.
      const ordenados = porDocumento
        .flat()
        .sort((a, b) => Number(a.balance_after) - Number(b.balance_after))
      let acumulado = antes
      for (const movimento of ordenados) {
        acumulado += Number(movimento.delta)
        expect(Number(movimento.balance_after)).toBe(acumulado)
      }
      expect(acumulado).toBe(antes + 25)
      expect(await saldoDoDeposito(cliente, variante)).toBe(antes + 25)
    })
  })
})

describe('4. lançar a nota também faz nascer a DÍVIDA', () => {
  it('a nota lançada deixa o fornecedor a receber, no mesmo COMMIT do estoque', async () => {
    const variante = banco.cenario.varianteAbacaxi

    const { lancamento, id } = await comEmpresa(
      banco.runtime,
      banco.cenario.abacaxi,
      async (cliente) => {
        const ordem = await semearOrdemDeCompra(cliente, banco.cenario.abacaxi, {
          fornecedorId: banco.cenario.parceiroAbacaxi,
          condicaoId: banco.cenario.financeiroAbacaxi.condicao,
          linhas: [{ quantidade: 6, custoUnitario: 25_000 }],
        })
        const id = await semearRecebimento(cliente, [
          { variante, pedido: 6, recebido: 6, ordem, ordemLinha: 1 },
        ])
        await concluirConferencia(bancoTipado(cliente), id)
        const lancamento = await lancarRecebimento(cliente, {
          empresa: banco.cenario.abacaxi,
          id,
        })
        return { lancamento, id }
      },
    )

    // 6 × R$ 250,00 = R$ 1.500,00, e o preço veio da ORDEM: a nota não guarda
    // preço nenhum. A condição do cenário tem três linhas, então três parcelas
    // sem ninguém ter dito "três" ao lançamento.
    expect(lancamento.contaAPagar.titulo?.direction).toBe('payable')
    expect(lancamento.contaAPagar.titulo?.totalCents).toBe(150_000)
    expect(lancamento.contaAPagar.titulo?.parcelas).toHaveLength(3)
    expect(lancamento.contaAPagar.linhasSemPreco).toBe(0)
    // E o estoque andou no mesmo ato — é o ponto de o gancho morar aqui e não
    // numa segunda transação.
    expect(lancamento.movimentos).toHaveLength(1)

    const amarrado = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ source_id: string; status: string }>(
        `SELECT source_id, status FROM financial_titles
          WHERE source_type = 'goods_receipt' AND source_id = $1`,
        [id],
      )
      return rows
    })
    // UM título por NOTA, e não um por movimento — a nota tinha uma linha só,
    // mas a origem gravada é o documento, e é isso que faz
    // `ux_financial_titles_origem` valer alguma coisa numa nota de dez linhas.
    expect(amarrado).toHaveLength(1)
    expect(amarrado[0]?.source_id).toBe(id)
  })

  it('nota AVULSA lança estoque e não inventa dívida', async () => {
    const lancamento = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const id = await semearRecebimento(cliente, [
        { variante: banco.cenario.varianteAbacaxi, pedido: 4, recebido: 4 },
      ])
      await concluirConferencia(bancoTipado(cliente), id)
      return lancarRecebimento(cliente, { empresa: banco.cenario.abacaxi, id })
    })

    // Mercadoria que chegou sem ordem existe na operação (a `0047` a declara
    // estado normal) e não tem preço acordado. Recusar o lançamento faria a
    // mercadoria que ESTÁ no galpão não existir no sistema; cobrar um custo
    // inventado faria o fornecedor receber por um preço que ninguém negociou.
    expect(lancamento.movimentos).toHaveLength(1)
    expect(lancamento.contaAPagar.titulo).toBeUndefined()
    expect(lancamento.contaAPagar.linhasSemPreco).toBe(1)
  })

  it('a dívida cai junto com o ROLLBACK — não sobra título sem nota', async () => {
    const empresa = banco.cenario.abacaxi
    const combinado = 'a queda depois do lançamento'

    const antes = await comEmpresa(banco.runtime, empresa, (cliente) => titulosDeCompra(cliente))

    await expect(
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const ordem = await semearOrdemDeCompra(cliente, empresa, {
          fornecedorId: banco.cenario.parceiroAbacaxi,
          condicaoId: null,
          linhas: [{ quantidade: 2, custoUnitario: 11_000 }],
        })
        const id = await semearRecebimento(cliente, [
          { variante: banco.cenario.varianteAbacaxi, pedido: 2, recebido: 2, ordem, ordemLinha: 1 },
        ])
        await concluirConferencia(bancoTipado(cliente), id)
        await lancarRecebimento(cliente, { empresa, id })
        // O request morre DEPOIS de a nota e o título terem sido escritos. É o
        // caso que separa "uma escrita só" de "duas que quase sempre andam
        // juntas": numa conexão à parte, o título já teria commitado e sobraria
        // como dívida de uma nota que não existe.
        throw new Error(combinado)
      }),
    ).rejects.toThrow(combinado)

    const depois = await comEmpresa(banco.runtime, empresa, (cliente) => titulosDeCompra(cliente))
    expect(depois).toBe(antes)
  })
})

/** Quantos CP de recebimento existem nesta empresa, agora. */
async function titulosDeCompra(cliente: PoolClient): Promise<number> {
  const { rows } = await cliente.query<{ n: string }>(
    `SELECT count(*) AS n FROM financial_titles WHERE source_type = 'goods_receipt'`,
  )
  return Number(rows[0]?.n ?? 0)
}
