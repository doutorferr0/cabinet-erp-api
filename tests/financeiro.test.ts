/**
 * O financeiro contra Postgres de verdade — título, parcela e baixa.
 *
 * Roda com a identidade de RUNTIME, como toda a bateria: contra o dono do
 * schema, ou contra um dublê, os CHECKs e o índice único que carregam metade das
 * regras deste módulo não provariam nada.
 *
 * **Por que tanto caso mede CENTAVO.** O modo de falhar deste módulo não é
 * exceção — é número errado que ninguém vê. Uma parcela um centavo menor deixa o
 * título eternamente em aberto; juros somados ao principal fazem o relatório de
 * recebimentos medir receita onde havia encargo; uma baixa a mais cobra em
 * dobro. Nenhum dos três estoura; todos os três aparecem meses depois.
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { BaixaRecusada, baixar, baixarEmLote } from '../src/modules/financeiro/baixa.ts'
import { CEM_POR_CENTO, planejarParcelas, somarDias } from '../src/modules/financeiro/condicao.ts'
import {
  gerarContaAPagarDoRecebimento,
  gerarContaAReceberDoPedido,
  lancarTituloManual,
} from '../src/modules/financeiro/titulos.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco()
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** Trabalho na empresa Abacaxi, com a identidade de runtime. */
async function naAbacaxi<T>(trabalho: (cliente: PoolClient) => Promise<T>): Promise<T> {
  return comEmpresa(banco.runtime, banco.cenario.abacaxi, trabalho)
}

// --- 1. a regra pura: a soma tem de fechar ------------------------------------

describe('1. condição de pagamento vira parcelas', () => {
  it('três terços de R$ 1.000,00 somam R$ 1.000,00 — o resto vai na última', () => {
    const parcelas = planejarParcelas(100_000, '2026-08-01', [
      { sequence: 1, daysFromIssue: 30, percent: 333_333, amountCents: null },
      { sequence: 2, daysFromIssue: 60, percent: 333_333, amountCents: null },
      { sequence: 3, daysFromIssue: 90, percent: 333_334, amountCents: null },
    ])

    expect(parcelas.map((p) => p.amountCents)).toEqual([33_333, 33_333, 33_334])
    // A asserção que importa: nem um centavo a mais, nem um a menos.
    expect(parcelas.reduce((s, p) => s + p.amountCents, 0)).toBe(100_000)
    expect(parcelas.map((p) => p.dueDate)).toEqual(['2026-08-31', '2026-09-30', '2026-10-30'])
  })

  it('condição vazia é à vista: uma parcela, vencendo na emissão', () => {
    expect(planejarParcelas(50_000, '2026-08-01', [])).toEqual([
      { sequence: 1, dueDate: '2026-08-01', amountCents: 50_000 },
    ])
  })

  it('percentual que não soma 100% é recusado, e diz quanto somou', () => {
    expect(() =>
      planejarParcelas(100_000, '2026-08-01', [
        { sequence: 1, daysFromIssue: 30, percent: 500_000, amountCents: null },
        { sequence: 2, daysFromIssue: 60, percent: 400_000, amountCents: null },
      ]),
    ).toThrow(/somam 900000, não 1000000/)
  })

  it('parcela que ficaria com zero centavo é recusada ANTES do banco', () => {
    // R$ 0,10 em duas parcelas de 0,01% e 99,99%: a primeira arredonda para zero,
    // e o CHECK do banco diria só "violates check constraint".
    expect(() =>
      planejarParcelas(10, '2026-08-01', [
        { sequence: 1, daysFromIssue: 30, percent: 100, amountCents: null },
        { sequence: 2, daysFromIssue: 60, percent: CEM_POR_CENTO - 100, amountCents: null },
      ]),
    ).toThrow(/parcela 1 ficaria com 0 centavos/)
  })

  it('parcela de VALOR FIXO é recusada, e a recusa aponta a decisão que falta', () => {
    // A coluna existe porque o contrato a declara (`amountCents`, a entrada de
    // R$ 500 que não é fração do total). A REGRA de composição não existe — nem
    // aqui nem lá —, e inventar um arredondamento a fixaria no servidor para
    // sempre. Recusar deixa a falta visível; aparar em silêncio a esconderia
    // dentro de um documento assinado.
    expect(() =>
      planejarParcelas(100_000, '2026-08-01', [
        { sequence: 1, daysFromIssue: 0, percent: null, amountCents: 50_000 },
        { sequence: 2, daysFromIssue: 30, percent: 500_000, amountCents: null },
      ]),
    ).toThrow(/valor fixo.*ainda não foi decidida/s)
  })

  it('título grande não perde centavo no rateio — acima de MAX_SAFE_INTEGER', () => {
    // R$ 900 milhões em três terços. `total × percent` aqui é 9×10^16, muito
    // acima de `Number.MAX_SAFE_INTEGER`: em ponto flutuante o produto perde o
    // dígito final e a soma deixa de fechar. Com `BigInt` fecha.
    const total = 90_000_000_000
    const parcelas = planejarParcelas(total, '2026-08-01', [
      { sequence: 1, daysFromIssue: 30, percent: 333_333, amountCents: null },
      { sequence: 2, daysFromIssue: 60, percent: 333_333, amountCents: null },
      { sequence: 3, daysFromIssue: 90, percent: 333_334, amountCents: null },
    ])

    expect(parcelas.reduce((s, p) => s + p.amountCents, 0)).toBe(total)
    expect(parcelas[0]?.amountCents).toBe(29_999_970_000)
  })

  it('a data não escorrega no fim do mês nem no ano', () => {
    expect(somarDias('2026-01-31', 30)).toBe('2026-03-02')
    expect(somarDias('2026-12-15', 30)).toBe('2027-01-14')
    // Ano bissexto: 2028 tem 29 de fevereiro.
    expect(somarDias('2028-02-28', 1)).toBe('2028-02-29')
  })
})

// --- 2. o CR nasce do pedido de venda -----------------------------------------

describe('2. conta a receber nasce do pedido', () => {
  it('pedido com 3 parcelas vira CR com 3 parcelas, nas datas e nos valores certos', async () => {
    const { financeiroAbacaxi, parceiroAbacaxi } = banco.cenario

    const titulo = await naAbacaxi(async (cliente) => {
      const pedido = await criarPedido(cliente, {
        clienteId: parceiroAbacaxi,
        totalCents: 100_000,
        condicaoId: financeiroAbacaxi.condicao,
        emissao: '2026-08-01',
      })
      return gerarContaAReceberDoPedido(cliente, banco.cenario.abacaxi, pedido, {
        chartAccountId: financeiroAbacaxi.conta,
        costCenterId: financeiroAbacaxi.centroDeCusto,
        paymentModeId: financeiroAbacaxi.modo,
      })
    })

    expect(titulo).toBeDefined()
    expect(titulo?.direction).toBe('receivable')
    expect(titulo?.parcelas).toHaveLength(3)
    expect(titulo?.parcelas.map((p) => p.dueDate)).toEqual([
      '2026-08-31',
      '2026-09-30',
      '2026-10-30',
    ])
    expect(titulo?.parcelas.map((p) => p.amountCents)).toEqual([33_333, 33_333, 33_334])
    expect(titulo?.parcelas.reduce((s, p) => s + p.amountCents, 0)).toBe(titulo?.totalCents)

    // E as datas gravadas no banco são as mesmas que a função devolveu — `date`
    // atravessa o driver, e é aqui que um deslize de fuso apareceria.
    const gravadas = await naAbacaxi(async (cliente) => {
      const { rows } = await cliente.query<{ due_date: string; amount_cents: string }>(
        `SELECT to_char(due_date, 'YYYY-MM-DD') AS due_date, amount_cents
           FROM financial_installments WHERE title_id = $1 ORDER BY sequence`,
        [titulo?.id],
      )
      return rows
    })
    expect(gravadas.map((l) => l.due_date)).toEqual(['2026-08-31', '2026-09-30', '2026-10-30'])
  })

  it('pedido SEM condição vira parcela única, vencendo na emissão', async () => {
    const titulo = await naAbacaxi(async (cliente) => {
      const pedido = await criarPedido(cliente, {
        clienteId: banco.cenario.parceiroAbacaxi,
        totalCents: 45_000,
        condicaoId: null,
        emissao: '2026-08-10',
      })
      return gerarContaAReceberDoPedido(cliente, banco.cenario.abacaxi, pedido)
    })

    expect(titulo?.parcelas).toEqual([
      expect.objectContaining({ sequence: 1, dueDate: '2026-08-10', amountCents: 45_000 }),
    ])
  })

  it('o MESMO pedido não gera financeiro duas vezes — quem recusa é o banco', async () => {
    const pedido = await naAbacaxi(async (cliente) =>
      criarPedido(cliente, {
        clienteId: banco.cenario.parceiroAbacaxi,
        totalCents: 20_000,
        condicaoId: null,
        emissao: '2026-08-12',
      }),
    )

    // Positivo antes do negativo: a primeira passa.
    const primeiro = await naAbacaxi((cliente) =>
      gerarContaAReceberDoPedido(cliente, banco.cenario.abacaxi, pedido),
    )
    expect(primeiro).toBeDefined()

    const erro = await naAbacaxi(async (cliente) =>
      gerarContaAReceberDoPedido(cliente, banco.cenario.abacaxi, pedido).catch((e: Error) => e),
    )
    expect(String(erro)).toContain('ux_financial_titles_origem')
  })

  it('pedido que não existe nesta empresa devolve undefined, não exceção', async () => {
    const titulo = await naAbacaxi((cliente) =>
      gerarContaAReceberDoPedido(cliente, banco.cenario.abacaxi, randomUUID()),
    )
    expect(titulo).toBeUndefined()
  })
})

// --- 3. o CP nasce do recebimento ---------------------------------------------

describe('3. conta a pagar nasce do recebimento', () => {
  it('recebimento de mercadoria vira CP do fornecedor, amarrado ao movimento', async () => {
    const { financeiroAbacaxi, parceiroAbacaxi, abacaxi } = banco.cenario

    const { titulo, movimento } = await naAbacaxi(async (cliente) => {
      const movimento = await criarMovimento(cliente, abacaxi, 'purchase')
      const titulo = await gerarContaAPagarDoRecebimento(cliente, abacaxi, {
        movimentoId: movimento,
        partnerId: parceiroAbacaxi,
        partnerName: 'Fornecedor de Teste',
        totalCents: 250_000,
        paymentTermId: financeiroAbacaxi.condicao,
        chartAccountId: financeiroAbacaxi.conta,
      })
      return { titulo, movimento }
    })

    expect(titulo?.direction).toBe('payable')
    expect(titulo?.parcelas).toHaveLength(3)
    expect(titulo?.parcelas.reduce((s, p) => s + p.amountCents, 0)).toBe(250_000)

    const origem = await naAbacaxi(async (cliente) => {
      const { rows } = await cliente.query<{ source_type: string; source_id: string }>(
        'SELECT source_type, source_id FROM financial_titles WHERE id = $1',
        [titulo?.id],
      )
      return rows[0]
    })
    expect(origem).toEqual({ source_type: 'goods_receipt', source_id: movimento })
  })

  it('movimento que NÃO é de compra não gera conta a pagar', async () => {
    const titulo = await naAbacaxi(async (cliente) => {
      const movimento = await criarMovimento(cliente, banco.cenario.abacaxi, 'sale')
      return gerarContaAPagarDoRecebimento(cliente, banco.cenario.abacaxi, {
        movimentoId: movimento,
        partnerId: banco.cenario.parceiroAbacaxi,
        partnerName: 'Fornecedor de Teste',
        totalCents: 1_000,
      })
    })
    expect(titulo).toBeUndefined()
  })
})

// --- 4. a baixa ---------------------------------------------------------------

describe('4. baixa parcial, total e o que ela NÃO amortiza', () => {
  it('duas baixas parciais quitam a parcela, e o saldo anda certo', async () => {
    const parcela = await umaParcelaNova(50_000)

    const primeira = await naAbacaxi((cliente) =>
      baixar(cliente, banco.cenario.abacaxi, {
        installmentId: parcela,
        amountCents: 20_000,
        paymentModeId: banco.cenario.financeiroAbacaxi.modo,
        settledOn: '2026-09-01',
      }),
    )
    expect(primeira.remainingCents).toBe(30_000)
    expect(primeira.installmentSettled).toBe(false)

    const segunda = await naAbacaxi((cliente) =>
      baixar(cliente, banco.cenario.abacaxi, {
        installmentId: parcela,
        amountCents: 30_000,
        paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      }),
    )
    expect(segunda.remainingCents).toBe(0)
    // `status` é coluna GERADA — ninguém a escreveu, e ela mudou.
    expect(segunda.installmentSettled).toBe(true)
  })

  it('juros e multa NÃO amortizam principal; desconto também não', async () => {
    const parcela = await umaParcelaNova(10_000)

    const baixa = await naAbacaxi((cliente) =>
      baixar(cliente, banco.cenario.abacaxi, {
        installmentId: parcela,
        amountCents: 10_000,
        interestCents: 250,
        fineCents: 200,
        discountCents: 50,
        paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      }),
    )

    // Saiu do caixa: 10.000 + 250 + 200 − 50.
    expect(baixa.paidCents).toBe(10_400)
    // Amortizou do título: só o principal.
    expect(baixa.amountCents).toBe(10_000)
    expect(baixa.installmentSettled).toBe(true)

    const gravado = await naAbacaxi(async (cliente) => {
      const { rows } = await cliente.query<{ settled_cents: string }>(
        'SELECT settled_cents FROM financial_installments WHERE id = $1',
        [parcela],
      )
      return Number(rows[0]?.settled_cents)
    })
    expect(gravado).toBe(10_000)
  })

  it('baixa acima do saldo é recusada, e a recusa diz o saldo', async () => {
    const parcela = await umaParcelaNova(10_000)

    const erro = await naAbacaxi(async (cliente) =>
      baixar(cliente, banco.cenario.abacaxi, {
        installmentId: parcela,
        amountCents: 10_001,
        paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      }).catch((e: unknown) => e),
    )

    expect(erro).toBeInstanceOf(BaixaRecusada)
    expect((erro as BaixaRecusada).motivo).toBe('saldo-insuficiente')
    expect(String(erro)).toContain('10000 centavos')
  })

  it('parcela que não existe nesta empresa é recusada como inexistente', async () => {
    const erro = await naAbacaxi(async (cliente) =>
      baixar(cliente, banco.cenario.abacaxi, {
        installmentId: randomUUID(),
        amountCents: 100,
        paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      }).catch((e: unknown) => e),
    )
    expect((erro as BaixaRecusada).motivo).toBe('parcela-inexistente')
  })

  it('modo de USO INTERNO não quita — a regra que o legado escreveu como 1000/1001', async () => {
    const parcela = await umaParcelaNova(5_000)

    const erro = await naAbacaxi(async (cliente) =>
      baixar(cliente, banco.cenario.abacaxi, {
        installmentId: parcela,
        amountCents: 5_000,
        paymentModeId: banco.cenario.financeiroAbacaxi.modoInterno,
      }).catch((e: unknown) => e),
    )
    expect((erro as BaixaRecusada).motivo).toBe('modo-nao-quita')

    // E a parcela continua intocada: a recusa acontece antes do UPDATE.
    const saldo = await naAbacaxi(async (cliente) => {
      const { rows } = await cliente.query<{ settled_cents: string }>(
        'SELECT settled_cents FROM financial_installments WHERE id = $1',
        [parcela],
      )
      return Number(rows[0]?.settled_cents)
    })
    expect(saldo).toBe(0)
  })

  it('parcela de título CANCELADO não recebe baixa', async () => {
    // Dinheiro entrando num documento anulado. O `UPDATE` da baixa é quem
    // recusa, e não uma consulta anterior: entre ler o status e escrever cabe um
    // cancelamento.
    const { abacaxi, financeiroAbacaxi, parceiroAbacaxi } = banco.cenario

    const titulo = await naAbacaxi((cliente) =>
      lancarTituloManual(cliente, abacaxi, {
        direction: 'receivable',
        partnerId: parceiroAbacaxi,
        partnerName: 'Cliente de Teste',
        issuedAt: '2026-08-01',
        totalCents: 7_000,
      }),
    )
    const parcela = titulo.parcelas[0]?.id ?? ''

    await naAbacaxi((cliente) =>
      cliente.query("UPDATE financial_titles SET status = 'cancelled' WHERE id = $1", [titulo.id]),
    )

    const erro = await naAbacaxi(async (cliente) =>
      baixar(cliente, abacaxi, {
        installmentId: parcela,
        amountCents: 7_000,
        paymentModeId: financeiroAbacaxi.modo,
      }).catch((e: unknown) => e),
    )
    expect((erro as BaixaRecusada).motivo).toBe('titulo-cancelado')

    const saldo = await naAbacaxi(async (cliente) => {
      const { rows } = await cliente.query<{ settled_cents: string }>(
        'SELECT settled_cents FROM financial_installments WHERE id = $1',
        [parcela],
      )
      return Number(rows[0]?.settled_cents)
    })
    expect(saldo).toBe(0)
  })

  it('quitar a última parcela quita o TÍTULO', async () => {
    const { abacaxi, financeiroAbacaxi, parceiroAbacaxi } = banco.cenario

    const titulo = await naAbacaxi((cliente) =>
      lancarTituloManual(cliente, abacaxi, {
        direction: 'payable',
        partnerId: parceiroAbacaxi,
        partnerName: 'Fornecedor de Teste',
        issuedAt: '2026-08-01',
        totalCents: 60_000,
        paymentTermId: financeiroAbacaxi.condicao,
      }),
    )

    // Positivo antes do negativo: com uma parcela em aberto, o título é 'open'.
    await naAbacaxi((cliente) =>
      baixar(cliente, abacaxi, {
        installmentId: titulo.parcelas[0]?.id ?? '',
        amountCents: titulo.parcelas[0]?.amountCents ?? 0,
        paymentModeId: financeiroAbacaxi.modo,
      }),
    )
    expect(await statusDoTitulo(titulo.id)).toBe('open')

    for (const parcela of titulo.parcelas.slice(1)) {
      await naAbacaxi((cliente) =>
        baixar(cliente, abacaxi, {
          installmentId: parcela.id,
          amountCents: parcela.amountCents,
          paymentModeId: financeiroAbacaxi.modo,
        }),
      )
    }
    expect(await statusDoTitulo(titulo.id)).toBe('settled')
  })
})

// --- 5. quitação em lote ------------------------------------------------------

describe('5. quitação em lote', () => {
  it('quita N parcelas de uma vez, todas com o mesmo lote e pelo saldo integral', async () => {
    const { abacaxi, financeiroAbacaxi, parceiroAbacaxi } = banco.cenario

    const titulo = await naAbacaxi((cliente) =>
      lancarTituloManual(cliente, abacaxi, {
        direction: 'receivable',
        partnerId: parceiroAbacaxi,
        partnerName: 'Cliente de Teste',
        issuedAt: '2026-08-01',
        totalCents: 90_000,
        paymentTermId: financeiroAbacaxi.condicao,
      }),
    )

    const lote = await naAbacaxi((cliente) =>
      baixarEmLote(cliente, abacaxi, {
        installmentIds: titulo.parcelas.map((p) => p.id),
        paymentModeId: financeiroAbacaxi.modo,
        settledOn: '2026-09-15',
      }),
    )

    expect(lote.baixas).toHaveLength(3)
    expect(lote.totalCents).toBe(90_000)
    expect(lote.baixas.every((b) => b.installmentSettled)).toBe(true)
    expect(await statusDoTitulo(titulo.id)).toBe('settled')

    const doLote = await naAbacaxi(async (cliente) => {
      const { rows } = await cliente.query<{ n: string }>(
        'SELECT count(*) AS n FROM financial_settlements WHERE batch_id = $1',
        [lote.batchId],
      )
      return Number(rows[0]?.n)
    })
    expect(doLote).toBe(3)
  })

  it('lote com parcela já quitada é recusado INTEIRO — nada fica pago pela metade', async () => {
    const { abacaxi, financeiroAbacaxi } = banco.cenario
    const quitada = await umaParcelaNova(1_000)
    const aberta = await umaParcelaNova(2_000)

    await naAbacaxi((cliente) =>
      baixar(cliente, abacaxi, {
        installmentId: quitada,
        amountCents: 1_000,
        paymentModeId: financeiroAbacaxi.modo,
      }),
    )

    // **O `catch` mora DENTRO da transação de propósito** — é o que um handler
    // faria para responder 409 sem derrubar o request. Deixando o erro escapar,
    // o `ROLLBACK` do `comEmpresa` esconderia o defeito: o teste passaria mesmo
    // se o lote tivesse baixado a primeira antes de recusar a segunda. Foi assim
    // que este caso ficou vermelho na primeira medição, e é por isso que a
    // conferência do lote passou a acontecer inteira antes da primeira escrita.
    const erro = await naAbacaxi(async (cliente) =>
      baixarEmLote(cliente, abacaxi, {
        // A aberta vem PRIMEIRO: se o lote não fosse tudo-ou-nada, ela teria
        // sido baixada antes de a segunda ser recusada.
        installmentIds: [aberta, quitada],
        paymentModeId: financeiroAbacaxi.modo,
      }).catch((e: unknown) => e),
    )
    expect((erro as BaixaRecusada).motivo).toBe('saldo-insuficiente')

    const saldo = await naAbacaxi(async (cliente) => {
      const { rows } = await cliente.query<{ settled_cents: string }>(
        'SELECT settled_cents FROM financial_installments WHERE id = $1',
        [aberta],
      )
      return Number(rows[0]?.settled_cents)
    })
    // A transação COMMITOU (o erro foi capturado dentro dela) e mesmo assim nada
    // foi escrito: é a conferência prévia que garante isso, não o rollback.
    expect(saldo).toBe(0)
  })

  it('lote vazio é recusado, e não devolve um lote de zero baixas', async () => {
    const erro = await naAbacaxi(async (cliente) =>
      baixarEmLote(cliente, banco.cenario.abacaxi, {
        installmentIds: [],
        paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      }).catch((e: unknown) => e),
    )
    expect(erro).toBeInstanceOf(BaixaRecusada)
  })
})

// --- apoio --------------------------------------------------------------------

async function criarPedido(
  cliente: PoolClient,
  dados: {
    clienteId: string
    totalCents: number
    condicaoId: string | null
    emissao: string
  },
): Promise<string> {
  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO orders
       (tenant_id, customer_id, customer_name, total_cents, payment_term_id, issued_at)
     VALUES ($1, $2, 'Cliente de Teste', $3, $4, $5)
     RETURNING id`,
    [banco.cenario.abacaxi, dados.clienteId, dados.totalCents, dados.condicaoId, dados.emissao],
  )
  const id = rows[0]?.id
  if (id === undefined) throw new Error('seed do pedido não devolveu id')
  return id
}

async function criarMovimento(
  cliente: PoolClient,
  empresa: string,
  tipo: 'purchase' | 'sale',
): Promise<string> {
  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO stock_movements
       (tenant_id, variant_id, delta, balance_after, reason, location_id, source_type, source_id)
     VALUES ($1, $2, 5, 15, 'recebimento de teste', $3, $4, $5)
     RETURNING id`,
    [empresa, banco.cenario.varianteAbacaxi, banco.cenario.depositoAbacaxi, tipo, randomUUID()],
  )
  const id = rows[0]?.id
  if (id === undefined) throw new Error('seed do movimento não devolveu id')
  return id
}

/** Um título manual à vista, e a única parcela dele — o sujeito dos casos de baixa. */
async function umaParcelaNova(centavos: number): Promise<string> {
  const titulo = await naAbacaxi((cliente) =>
    lancarTituloManual(cliente, banco.cenario.abacaxi, {
      direction: 'receivable',
      partnerId: banco.cenario.parceiroAbacaxi,
      partnerName: 'Cliente de Teste',
      issuedAt: '2026-08-01',
      totalCents: centavos,
    }),
  )
  const parcela = titulo.parcelas[0]?.id
  if (parcela === undefined) throw new Error('título nasceu sem parcela')
  return parcela
}

async function statusDoTitulo(tituloId: string): Promise<string> {
  return naAbacaxi(async (cliente) => {
    const { rows } = await cliente.query<{ status: string }>(
      'SELECT status FROM financial_titles WHERE id = $1',
      [tituloId],
    )
    return rows[0]?.status ?? 'ausente'
  })
}
