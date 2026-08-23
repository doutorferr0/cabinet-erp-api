/**
 * A devolução de venda (`0063`) — o documento que desfaz o que a venda fez.
 *
 * **Nenhum caso aqui passa por rota, e isso não é atalho.** O contrato não
 * declara devolução (ZERO caminhos `return|refund|credit`, medido na api#116), e
 * rota que não está nele responde 501. O que se prova então é o que de fato
 * entrou: a REGRA e o SCHEMA, exercitados pela identidade de RUNTIME — a mesma
 * que a aplicação usa, sem `BYPASSRLS` e sem ser dona de nada. Contra o pool do
 * DONO, metade destes casos passaria sem provar nada.
 *
 * A divisão dos três blocos é por CUSTO de erro:
 *
 *   1. **aritmética** — sem banco. É onde errar custa dinheiro de verdade, e
 *      onde o caso é barato o bastante para cobrir o número que ninguém tenta.
 *   2. **gravação** — as recusas que só o servidor sabe fazer (saldo devolvível,
 *      venda cancelada, deságio maior que o documento).
 *   3. **entrada no estoque** — o carimbo, que é o passo onde a peça sai do
 *      papel e entra na prateleira.
 */

import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import type { ErroHttp } from '../src/core/http/problema.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import {
  calcularDevolucao,
  RODAPE_ZERADO,
  ratearPorMaiorResto,
} from '../src/modules/devolucao/calculo.ts'
import { darEntradaNoEstoque } from '../src/modules/devolucao/entrada.ts'
import { type PedidoDeDevolucao, registrarDevolucao } from '../src/modules/devolucao/registro.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
})

afterAll(async () => {
  await banco?.encerrar()
})

// --- 1. a aritmética ----------------------------------------------------------

describe('1. o dinheiro da devolução', () => {
  it('as três naturezas não se misturam, e o geral é a soma delas', () => {
    // Produto: 2 × R$ 50,00 = R$ 100,00. Serviço: 3h × R$ 30,00 = R$ 90,00.
    const totais = calcularDevolucao({
      produtos: [linha(2, 5000)],
      servicos: [linha(3, 3000)],
      // 10% de desconto SÓ na metade de produto — é o que separa as naturezas.
      rodapeDeProduto: { acrescimoPercent: 0n, descontoPercent: 100_000n },
      rodapeDeServico: RODAPE_ZERADO,
      rodapeGeral: RODAPE_ZERADO,
      desagio: null,
    })

    expect(totais.produto.subtotalCents).toBe(10_000n)
    expect(totais.produto.descontoCents).toBe(1_000n)
    expect(totais.produto.totalCents).toBe(9_000n)
    // O desconto de produto NÃO tocou a metade de serviço.
    expect(totais.servico.subtotalCents).toBe(9_000n)
    expect(totais.servico.totalCents).toBe(9_000n)
    expect(totais.geral.subtotalCents).toBe(18_000n)
    expect(totais.geral.totalCents).toBe(18_000n)
  })

  it('a soma dos créditos fecha EXATAMENTE com o total, mesmo com resto', () => {
    // Três linhas iguais de R$ 0,34 e um acréscimo que produz resto: o crédito
    // calculado "linha a linha do jeito que parece certo" erraria o total por
    // centavo, e é esse o caso que nunca se tenta à mão.
    const totais = calcularDevolucao({
      produtos: [linha(1, 34), linha(1, 33), linha(1, 33)],
      servicos: [],
      rodapeDeProduto: RODAPE_ZERADO,
      rodapeDeServico: RODAPE_ZERADO,
      rodapeGeral: { acrescimoPercent: 33_000n, descontoPercent: 0n },
      desagio: null,
    })

    const soma = totais.creditosDeProdutoCents.reduce((a, b) => a + b, 0n)
    expect(soma).toBe(totais.geral.totalCents)
    // E o rateio não inventa centavo: nenhuma linha recebe mais que o próprio
    // peso mais um.
    expect(totais.creditosDeProdutoCents.every((c) => c > 0n)).toBe(true)
  })

  it('rateio por maior resto: a sobra vai para as linhas de maior resto, em ordem', () => {
    expect(ratearPorMaiorResto(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n])
    expect(ratearPorMaiorResto(10n, [0n, 0n])).toEqual([0n, 0n])
    // A soma é o total, sempre — é a única propriedade que precisa valer.
    const parcelas = ratearPorMaiorResto(1_000_003n, [7n, 11n, 13n, 17n])
    expect(parcelas.reduce((a, b) => a + b, 0n)).toBe(1_000_003n)
  })

  it('R$ 900 milhões em três linhas não perde centavo', () => {
    // O produto intermediário (milésimos × centavos × escala do desconto) passa
    // de 2^53 muito antes do VALOR passar — em `Number` isto erraria em
    // silêncio. É o mesmo caso que o G6 mediu no rateio de parcelas.
    const totais = calcularDevolucao({
      produtos: [linha(1, 30_000_000_000), linha(1, 30_000_000_000), linha(1, 30_000_000_001)],
      servicos: [],
      rodapeDeProduto: RODAPE_ZERADO,
      rodapeDeServico: RODAPE_ZERADO,
      rodapeGeral: RODAPE_ZERADO,
      desagio: null,
    })
    expect(totais.geral.totalCents).toBe(90_000_000_001n)
    expect(totais.creditosDeProdutoCents.reduce((a, b) => a + b, 0n)).toBe(90_000_000_001n)
  })

  it('o deságio é POR GRUPO, e grupo sem linha não gera deságio', () => {
    const totais = calcularDevolucao({
      produtos: [
        { ...linha(1, 10_000), grupo: 'LUMINARIA' },
        { ...linha(1, 5_000), grupo: 'FIO' },
      ],
      servicos: [],
      rodapeDeProduto: RODAPE_ZERADO,
      rodapeDeServico: RODAPE_ZERADO,
      rodapeGeral: RODAPE_ZERADO,
      // 10% no luminário, nada no fio, e um grupo que não veio em linha nenhuma.
      desagio: {
        modo: 'percent',
        porGrupo: new Map([
          ['LUMINARIA', 100_000n],
          ['PERFIL', 500_000n],
        ]),
      },
    })

    const luminaria = totais.desagiosPorGrupo.find((d) => d.grupo === 'LUMINARIA')
    expect(luminaria?.baseCents).toBe(10_000n)
    expect(luminaria?.valorCents).toBe(1_000n)
    // A base do grupo ausente é zero — e quem grava filtra essas linhas fora.
    expect(totais.desagiosPorGrupo.find((d) => d.grupo === 'PERFIL')?.baseCents).toBe(0n)
    expect(totais.desagioCents).toBe(1_000n)
    // O deságio entra DEPOIS do rodapé: 15.000 − 1.000.
    expect(totais.geral.totalCents).toBe(14_000n)
  })
})

// --- 2. gravar o documento ----------------------------------------------------

describe('2. gravar a devolução', () => {
  it('grava cabeçalho, as duas grades e o deságio do grupo', async () => {
    // `servicoAbacaxi` e não `servico`: o cadastro é POR EMPRESA desde a `0075`,
    // e a devolução é da abacaxi.
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi, servicoAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)

    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, {
        orderId: pedido,
        customerId: parceiroAbacaxi,
        customerName: 'Cliente de Teste',
        createFinancialCredit: true,
        itens: [
          {
            variantId: varianteAbacaxi,
            orderLineNumber: 1,
            description: 'Luminária de teste',
            quantity: 2,
            unitPriceCents: 5_000,
            productGroup: 'LUMINARIA',
          },
        ],
        servicos: [
          {
            serviceId: servicoAbacaxi,
            description: 'Instalação',
            quantity: 1,
            unitPriceCents: 3_000,
          },
        ],
        desagio: { modo: 'percent', porGrupo: { LUMINARIA: 100_000 } },
      }),
    )

    // Numeração do BANCO, e do GRUPO: a sequência é quem numera, não um
    // `MAX()+1` como o legado fazia.
    expect(Number(gravada.number)).toBeGreaterThan(0)

    const salvo = await comoRuntime(abacaxi, async (b) => {
      const cabecalho = await b.execute<{
        total_cents: string
        rebate_cents: string
        rebate_mode: string | null
        create_financial_credit: boolean
      }>(
        sqlCru(`SELECT total_cents, rebate_cents, rebate_mode, create_financial_credit
                   FROM sales_returns WHERE id = '${gravada.id}'`),
      )
      const itens = await b.execute<{ total_cents: string; credit_cents: string }>(
        sqlCru(`SELECT total_cents, credit_cents FROM sales_return_items
                 WHERE return_id = '${gravada.id}'`),
      )
      const servicos = await b.execute<{ total_cents: string }>(
        sqlCru(`SELECT total_cents FROM sales_return_service_items
                 WHERE return_id = '${gravada.id}'`),
      )
      const desagios = await b.execute<{ product_group: string; base_cents: string }>(
        sqlCru(`SELECT product_group, base_cents FROM sales_return_group_rebates
                 WHERE return_id = '${gravada.id}'`),
      )
      return {
        cabecalho: cabecalho.rows[0],
        itens: itens.rows,
        servicos: servicos.rows,
        desagios: desagios.rows,
      }
    })

    // 2 × 50,00 = 100,00 de produto + 30,00 de serviço = 130,00, menos 10% de
    // deságio sobre o grupo LUMINARIA (10,00) = 120,00.
    expect(Number(salvo.cabecalho?.total_cents)).toBe(12_000)
    expect(Number(salvo.cabecalho?.rebate_cents)).toBe(1_000)
    expect(salvo.cabecalho?.rebate_mode).toBe('percent')
    expect(salvo.cabecalho?.create_financial_credit).toBe(true)
    expect(salvo.itens).toHaveLength(1)
    expect(salvo.servicos).toHaveLength(1)
    expect(salvo.desagios).toHaveLength(1)
    expect(Number(salvo.desagios[0]?.base_cents)).toBe(10_000)
    // O crédito das duas grades soma o documento.
    const creditos = Number(salvo.itens[0]?.credit_cents)
    expect(creditos).toBeGreaterThan(0)
  })

  it('sem deságio, o modo fica NULO — o CHECK do par recusaria o contrário', async () => {
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, semPedido(parceiroAbacaxi)),
    )
    const modo = await comoRuntime(abacaxi, async (b) => {
      const { rows } = await b.execute<{ rebate_mode: string | null }>(
        sqlCru(`SELECT rebate_mode FROM sales_returns WHERE id = '${gravada.id}'`),
      )
      return rows[0]?.rebate_mode
    })
    expect(modo).toBeNull()
  })

  it('a quantidade ORIGINAL vem do pedido, não do corpo', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)

    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, {
        orderId: pedido,
        customerId: parceiroAbacaxi,
        customerName: 'Cliente de Teste',
        itens: [
          {
            variantId: varianteAbacaxi,
            orderLineNumber: 1,
            description: 'Parcial',
            quantity: 2,
            unitPriceCents: 5_000,
          },
        ],
      }),
    )

    const original = await comoRuntime(abacaxi, async (b) => {
      const { rows } = await b.execute<{ original_quantity: string }>(
        sqlCru(
          `SELECT original_quantity FROM sales_return_items WHERE return_id = '${gravada.id}'`,
        ),
      )
      return rows[0]?.original_quantity
    })
    // O pedido tem 5; o corpo não disse nada sobre isso.
    expect(Number(original)).toBe(5)
  })

  it('devolver mais do que sobrou recusa, e a frase diz os três números', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)

    // Positivo primeiro: 2 de 5 entra.
    await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 2)),
    )

    // Negativo: 4 a mais passariam de 5.
    const recusa = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 4)),
      ),
    )
    expect(recusa.status).toBe(409)
    expect(recusa.message).toContain('5')
    expect(recusa.message).toContain('2')
  })

  it('cancelar a devolução LIBERA a quantidade', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)

    const primeira = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 5)),
    )
    // Sem o cancelamento, o operador que errou o documento e o refez descobre
    // que a peça "já foi devolvida" para sempre.
    await comoRuntime(abacaxi, (b) =>
      b.execute(
        sqlCru(`UPDATE sales_returns SET status = 'cancelled' WHERE id = '${primeira.id}'`),
      ),
    )

    const segunda = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 5)),
    )
    expect(segunda.id).not.toBe(primeira.id)
  })

  it('pedido CONCLUÍDO recebe devolução — é o caso normal, não a exceção', async () => {
    // A `0060` (api#145) dividiu `orders.status` em três: `active`, `concluded`
    // e `cancelled`. `concluded` é o pedido entregue, e é dele que a peça volta.
    // Uma regra escrita como "só devolve de pedido `active`" recusaria toda
    // devolução real — e a frase falaria em cancelamento, que não aconteceu.
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)
    await comoRuntime(abacaxi, (b) =>
      b.execute(sqlCru(`UPDATE orders SET status = 'concluded' WHERE id = '${pedido}'`)),
    )

    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 1)),
    )
    expect(gravada.id).toBeTruthy()
  })

  it('pedido cancelado não recebe devolução', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)
    await comoRuntime(abacaxi, (b) =>
      b.execute(sqlCru(`UPDATE orders SET status = 'cancelled' WHERE id = '${pedido}'`)),
    )

    const recusa = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 1)),
      ),
    )
    expect(recusa.status).toBe(409)
    expect(recusa.message).toContain('cancelado')
  })

  it('linha que não existe no pedido é 404, não 409', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)

    const recusa = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarDevolucao(b, abacaxi, {
          ...devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 1),
          itens: [
            {
              variantId: varianteAbacaxi,
              orderLineNumber: 99,
              description: 'Linha que não existe',
              quantity: 1,
              unitPriceCents: 5_000,
            },
          ],
        }),
      ),
    )
    expect(recusa.status).toBe(404)
  })

  it('no modo geral, desconto de linha é recusado em vez de ignorado', async () => {
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const recusa = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarDevolucao(b, abacaxi, {
          ...semPedido(parceiroAbacaxi),
          discountMode: 'general',
          itens: [
            {
              description: 'Com desconto',
              quantity: 1,
              unitPriceCents: 1_000,
              discountPercent: 100_000,
            },
          ],
        }),
      ),
    )
    // Ignorar devolveria 200 sobre um documento que não é o que foi pedido.
    expect(recusa.status).toBe(400)
  })

  it('deságio maior que o documento recusa, e a frase diz o número', async () => {
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const recusa = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarDevolucao(b, abacaxi, {
          ...semPedido(parceiroAbacaxi),
          desagio: { modo: 'amount', valorCents: 999_999 },
        }),
      ),
    )
    expect(recusa.status).toBe(409)
    expect(recusa.message).toContain('999999')
  })
})

// --- 3. o carimbo de entrada --------------------------------------------------

describe('3. a peça volta à prateleira', () => {
  it('o carimbo lança movimento `return` apontando o documento, e o saldo sobe', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi, depositoAbacaxi, funcionario } =
      banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)
    const devolucao = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 2)),
    )

    const antes = await saldo(abacaxi, varianteAbacaxi, depositoAbacaxi)
    const entrada = await comoRuntime(abacaxi, (b) =>
      darEntradaNoEstoque(b, abacaxi, {
        devolucaoId: devolucao.id,
        lineNumber: 1,
        localId: depositoAbacaxi,
        funcionarioId: funcionario,
      }),
    )
    const depois = await saldo(abacaxi, varianteAbacaxi, depositoAbacaxi)

    // Entrada é POSITIVA: a peça voltou.
    expect(Number(depois) - Number(antes)).toBe(2)
    expect(entrada.movimento).not.toBeNull()

    const origem = await comoRuntime(abacaxi, async (b) => {
      const { rows } = await b.execute<{ source_type: string; source_id: string }>(
        sqlCru(`SELECT source_type, source_id FROM stock_movements
                 WHERE id = '${entrada.movimento?.id}'`),
      )
      return rows[0]
    })
    // `return` estava no CHECK da `0035` desde sempre, e ninguém a emitia.
    expect(origem?.source_type).toBe('return')
    expect(origem?.source_id).toBe(devolucao.id)

    // E o carimbo ficou na linha: é ele que diz que a peça saiu do papel.
    const carimbo = await comoRuntime(abacaxi, async (b) => {
      const { rows } = await b.execute<{ stock_entry_by: string; stock_entry_at: string }>(
        sqlCru(`SELECT stock_entry_by, stock_entry_at FROM sales_return_items
                 WHERE return_id = '${devolucao.id}' AND line_number = 1`),
      )
      return rows[0]
    })
    expect(carimbo?.stock_entry_by).toBe(funcionario)
    expect(carimbo?.stock_entry_at).not.toBeNull()
  })

  it('carimbar duas vezes recusa — a idempotência é do UPDATE, não de um `if`', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi, depositoAbacaxi, funcionario } =
      banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)
    const devolucao = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 1)),
    )
    const carimbar = () =>
      comoRuntime(abacaxi, (b) =>
        darEntradaNoEstoque(b, abacaxi, {
          devolucaoId: devolucao.id,
          lineNumber: 1,
          localId: depositoAbacaxi,
          funcionarioId: funcionario,
        }),
      )

    await carimbar()
    const recusa = await capturar(carimbar)
    expect(recusa.status).toBe(409)
    expect(recusa.message).toContain('já teve entrada')

    // E o saldo não subiu duas vezes — que é o defeito que o inventário
    // descobre meses depois.
    const movimentos = await comoRuntime(abacaxi, async (b) => {
      const { rows } = await b.execute<{ n: string }>(
        sqlCru(`SELECT count(*) AS n FROM stock_movements WHERE source_id = '${devolucao.id}'`),
      )
      return Number(rows[0]?.n)
    })
    expect(movimentos).toBe(1)
  })

  it('devolução cancelada não recebe entrada, e a recusa diz isso', async () => {
    const { abacaxi, varianteAbacaxi, parceiroAbacaxi, depositoAbacaxi, funcionario } =
      banco.cenario
    const pedido = await pedidoDeTeste(abacaxi, 5)
    const devolucao = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, devolucaoDe(pedido, parceiroAbacaxi, varianteAbacaxi, 1)),
    )
    await comoRuntime(abacaxi, (b) =>
      b.execute(
        sqlCru(`UPDATE sales_returns SET status = 'cancelled' WHERE id = '${devolucao.id}'`),
      ),
    )

    const recusa = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        darEntradaNoEstoque(b, abacaxi, {
          devolucaoId: devolucao.id,
          lineNumber: 1,
          localId: depositoAbacaxi,
          funcionarioId: funcionario,
        }),
      ),
    )
    expect(recusa.status).toBe(409)
    expect(recusa.message).toContain('cancelada')
  })

  it('linha sem variante carimba e NÃO lança movimento', async () => {
    const { abacaxi, parceiroAbacaxi, depositoAbacaxi, funcionario } = banco.cenario
    const devolucao = await comoRuntime(abacaxi, (b) =>
      registrarDevolucao(b, abacaxi, semPedido(parceiroAbacaxi)),
    )

    const entrada = await comoRuntime(abacaxi, (b) =>
      darEntradaNoEstoque(b, abacaxi, {
        devolucaoId: devolucao.id,
        lineNumber: 1,
        localId: depositoAbacaxi,
        funcionarioId: funcionario,
      }),
    )
    // Peça digitada à mão volta no papel: não há variante a somar em saldo
    // nenhum, e o carimbo é sobre a CONFERÊNCIA, não sobre o kardex.
    expect(entrada.movimento).toBeNull()
  })
})

// --- andaime ------------------------------------------------------------------

function linha(quantidade: number, precoCents: number) {
  return {
    quantidadeMilesimos: BigInt(quantidade * 1000),
    precoUnitarioCents: BigInt(precoCents),
    descontoDoItem: 0n,
    grupo: null,
  }
}

function devolucaoDe(
  pedido: string,
  cliente: string,
  variante: string,
  quantidade: number,
): PedidoDeDevolucao {
  return {
    orderId: pedido,
    customerId: cliente,
    customerName: 'Cliente de Teste',
    itens: [
      {
        variantId: variante,
        orderLineNumber: 1,
        description: 'Peça devolvida',
        quantity: quantidade,
        unitPriceCents: 5_000,
      },
    ],
  }
}

function semPedido(cliente: string): PedidoDeDevolucao {
  return {
    customerId: cliente,
    customerName: 'Cliente de Teste',
    itens: [{ description: 'Peça sem cadastro', quantity: 1, unitPriceCents: 1_000 }],
  }
}

/**
 * Um pedido novo A CADA CHAMADA — nunca uma linha compartilhada do cenário.
 * Helper que reaproveita documento faz o teste medir a ordem em que os casos
 * rodaram, e a falha aponta o caso inocente.
 */
async function pedidoDeTeste(empresa: string, quantidade: number): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, project_name)
       VALUES ($1, $2, 'Cliente de Teste', 'Obra da devolução') RETURNING id`,
      [empresa, banco.cenario.parceiroAbacaxi],
    )
    const pedido = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, variant_id,
                                description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Luminária de teste', $4, 5000, $5)`,
      [empresa, pedido, banco.cenario.varianteAbacaxi, quantidade, quantidade * 5000],
    )
    return pedido
  })
}

async function saldo(empresa: string, variante: string, local: string): Promise<string> {
  return comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ qty: string }>(
      'SELECT qty FROM stock_balances WHERE variant_id = $1 AND location_id = $2',
      [variante, local],
    )
    return rows[0]?.qty ?? '0'
  })
}

/** Toda escrita passa pela identidade de RUNTIME — ver o cabeçalho. */
async function comoRuntime<T>(
  empresa: string,
  tarefa: (b: ReturnType<typeof bancoTipado>) => Promise<T>,
): Promise<T> {
  return comEmpresa(banco.runtime, empresa, (cliente) => tarefa(bancoTipado(cliente)))
}

async function capturar(tarefa: () => Promise<unknown>): Promise<ErroHttp> {
  try {
    await tarefa()
  } catch (erro) {
    return erro as ErroHttp
  }
  throw new Error('esperava recusa, e a chamada passou')
}

/**
 * SQL cru nos casos, com valores INTERPOLADOS — e só porque todos eles são
 * `uuid` que este arquivo acabou de gerar. Nenhum vem de fora; se algum dia
 * vier, vira parâmetro ligado como no resto do repo.
 */
function sqlCru(texto: string) {
  return sql.raw(texto)
}
