/**
 * A COMPLEMENTAÇÃO (`0077`) — a peça mandada de graça para consertar a entrega.
 *
 * **Nenhum caso aqui passa por rota**, pelo mesmo motivo da devolução e do
 * crédito: o contrato não declara complementação (ZERO caminhos casando
 * `complement`), e rota que não está nele responde 501. O que se prova é a
 * REGRA e o SCHEMA, pela identidade de RUNTIME — sem `BYPASSRLS`, dona de nada.
 *
 * **E há uma razão a mais para a bateria ser densa aqui:** `Saida_complementacao`
 * tem ZERO linhas em 11 anos de legado. Não existe dado de produção para
 * conferir a forma contra, nem operador que já a tenha usado. Onde a devolução
 * pôde ser medida, esta só pode ser PROVADA — e o que não estiver num caso
 * abaixo não está garantido por mais nada.
 */

import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import type { ErroHttp } from '../src/core/http/problema.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import {
  cancelarComplementacao,
  registrarComplementacao,
} from '../src/modules/complementacao/registro.ts'
import { darSaidaNoEstoque } from '../src/modules/complementacao/saida.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
})

afterAll(async () => {
  await banco?.encerrar()
})

// --- 1. gravar o documento ----------------------------------------------------

describe('1. gravar a complementação', () => {
  it('grava cabeçalho e grade, congelando o cliente DO PEDIDO', async () => {
    const { abacaxi, varianteAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)

    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: pedido.id,
        description: 'Faltou a cúpula',
        itens: [
          {
            variantId: varianteAbacaxi,
            orderLineNumber: 1,
            description: 'Cúpula de teste',
            quantity: '2.000',
            unitCostCents: 1_500n,
          },
          { description: 'Parafuso avulso', quantity: '10.000' },
        ],
      }),
    )

    // Numeração do BANCO e do GRUPO — a sequência é quem numera.
    expect(Number(gravada.number)).toBeGreaterThan(0)
    expect(gravada.linhas).toBe(2)
    // O cliente veio do PEDIDO, não do argumento: não há como passá-lo.
    expect(gravada.customerId).toBe(pedido.cliente)

    const salvo = await comoRuntime(abacaxi, async (b) => {
      const cabecalho = await b.execute<{
        customer_id: string
        customer_name: string
        status: string
        order_id: string
      }>(
        sqlCru(`SELECT customer_id, customer_name, status, order_id
                  FROM sales_complements WHERE id = '${gravada.id}'`),
      )
      const itens = await b.execute<{
        line_number: number
        unit_cost_cents: string
        stock_exit_at: string | null
        order_line_number: number | null
      }>(
        sqlCru(`SELECT line_number, unit_cost_cents, stock_exit_at, order_line_number
                  FROM sales_complement_items WHERE complement_id = '${gravada.id}'
                 ORDER BY line_number`),
      )
      return { cabecalho: cabecalho.rows[0], itens: itens.rows }
    })

    expect(salvo.cabecalho?.order_id).toBe(pedido.id)
    expect(salvo.cabecalho?.customer_name).toBe('Cliente de Teste')
    expect(salvo.cabecalho?.status).toBe('active')
    // `line_number` sai do ÍNDICE: 1 e 2, e o cliente não escolhe.
    expect(salvo.itens.map((i) => i.line_number)).toEqual([1, 2])
    expect(Number(salvo.itens[0]?.unit_cost_cents)).toBe(1_500)
    // A linha sem custo declarado fica em ZERO, não em nulo — a coluna é
    // `NOT NULL DEFAULT 0`, e prejuízo desconhecido é zero até alguém medir.
    expect(Number(salvo.itens[1]?.unit_cost_cents)).toBe(0)
    // A peça que não estava na venda não aponta linha nenhuma.
    expect(salvo.itens[1]?.order_line_number).toBeNull()
    // **Nasce sem carimbo:** a peça foi prometida, não separada.
    expect(salvo.itens.every((i) => i.stock_exit_at === null)).toBe(true)
  })

  it('sem itens é 409 — documento vazio é tela que alguém abriu e fechou', async () => {
    const { abacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)
    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarComplementacao(b, abacaxi, { orderId: pedido.id, itens: [] }),
      ),
    )
    expect(erro.status).toBe(409)
  })

  it('pedido inexistente é 404, e não 409', async () => {
    const { abacaxi } = banco.cenario
    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarComplementacao(b, abacaxi, {
          orderId: '00000000-0000-0000-0000-000000000000',
          itens: [{ description: 'Peça', quantity: '1.000' }],
        }),
      ),
    )
    expect(erro.status).toBe(404)
  })

  it('pedido CANCELADO recusa; pedido CONCLUÍDO aceita', async () => {
    // A borda que a `0063` pagou no rebase: `status !== 'active'` bloquearia o
    // caso NORMAL — é de entrega concluída que falta peça.
    const { abacaxi } = banco.cenario

    const concluido = await pedidoDeTeste(abacaxi)
    await mudarStatus(abacaxi, concluido.id, 'concluded')
    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: concluido.id,
        itens: [{ description: 'Peça que faltou', quantity: '1.000' }],
      }),
    )
    expect(gravada.linhas).toBe(1)

    const cancelado = await pedidoDeTeste(abacaxi)
    await mudarStatus(abacaxi, cancelado.id, 'cancelled')
    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        registrarComplementacao(b, abacaxi, {
          orderId: cancelado.id,
          itens: [{ description: 'Peça', quantity: '1.000' }],
        }),
      ),
    )
    expect(erro.status).toBe(409)
  })

  it('o pedido de origem é OBRIGATÓRIO — é o que a separa da devolução', async () => {
    // `sales_returns.order_id` é NULÁVEL (peça trocada no balcão volta sem venda
    // de origem); aqui é `NOT NULL`, porque complementa-se ALGO. Saída de
    // estoque sem causa já tem nome desde a `0069`: `requisition`.
    const { abacaxi } = banco.cenario
    await expect(
      comEmpresa(banco.runtime, abacaxi, (c) =>
        c.query(
          `INSERT INTO sales_complements (tenant_id, order_id, customer_id, customer_name)
           VALUES ($1, NULL, $2, 'X')`,
          [abacaxi, banco.cenario.parceiroAbacaxi],
        ),
      ),
    ).rejects.toThrow(/null value in column "order_id"|violates not-null/i)
  })

  it('a complementação da abacaxi não pode apontar para o pedido da uva', async () => {
    // A FK COMPOSTA, e o RLS NÃO pega isto: ele filtra LINHA e não valida
    // REFERÊNCIA. Sem `tenant_id` na chave, o `WITH CHECK` aprovaria — a linha é
    // legitimamente da abacaxi. Quem recusa é a chave.
    const { abacaxi, uva, parceiroAbacaxi } = banco.cenario
    const daUva = await pedidoDeTeste(uva)

    await expect(
      comEmpresa(banco.runtime, abacaxi, (c) =>
        c.query(
          `INSERT INTO sales_complements (tenant_id, order_id, customer_id, customer_name)
           VALUES ($1, $2, $3, 'Cliente de Teste')`,
          [abacaxi, daUva.id, parceiroAbacaxi],
        ),
      ),
    ).rejects.toThrow(/violates foreign key constraint/i)
  })
})

// --- 2. a saída no estoque ----------------------------------------------------

describe('2. a peça sai da prateleira', () => {
  it('o carimbo baixa o saldo e grava o movimento com origem `complement`', async () => {
    const { abacaxi, varianteAbacaxi, depositoAbacaxi, funcionario } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)
    await semearSaldo(abacaxi, varianteAbacaxi, depositoAbacaxi, 10)

    const antes = await saldo(abacaxi, varianteAbacaxi, depositoAbacaxi)
    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: pedido.id,
        itens: [{ variantId: varianteAbacaxi, description: 'Cúpula', quantity: '3.000' }],
      }),
    )

    const saida = await comoRuntime(abacaxi, (b) =>
      darSaidaNoEstoque(b, abacaxi, {
        complementacaoId: gravada.id,
        lineNumber: 1,
        localId: depositoAbacaxi,
        funcionarioId: funcionario,
      }),
    )

    // **Saída é NEGATIVO**, e o sinal sai do módulo e não do chamador — origem
    // que decide o próprio sinal é como uma tela de complementação acaba
    // SOMANDO estoque.
    expect(Number(saida.movimento?.delta)).toBe(-3)
    const depois = await saldo(abacaxi, varianteAbacaxi, depositoAbacaxi)
    expect(Number(antes) - Number(depois)).toBe(3)

    const origem = await comoRuntime(abacaxi, async (b) => {
      const { rows } = await b.execute<{ source_type: string; source_id: string }>(
        sqlCru(`SELECT source_type, source_id FROM stock_movements
                 WHERE id = '${saida.movimento?.id}'`),
      )
      return rows[0]
    })
    // A palavra nova da `0077`. Não é `sale` (nada foi cobrado) nem
    // `requisition` (o cliente ficou com a peça).
    expect(origem?.source_type).toBe('complement')
    expect(origem?.source_id).toBe(gravada.id)
  })

  it('carimbar DUAS vezes a mesma linha é 409 — a idempotência é do banco', async () => {
    // A guarda foi provada VERMELHA antes do verde: sem o
    // `WHERE stock_exit_at IS NULL`, o segundo carimbo lança o movimento de
    // novo e a MESMA peça sai duas vezes do kardex — o erro que o inventário
    // descobre meses depois.
    const { abacaxi, varianteAbacaxi, depositoAbacaxi, funcionario } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)
    await semearSaldo(abacaxi, varianteAbacaxi, depositoAbacaxi, 10)
    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: pedido.id,
        itens: [{ variantId: varianteAbacaxi, description: 'Cúpula', quantity: '1.000' }],
      }),
    )
    const alvo = {
      complementacaoId: gravada.id,
      lineNumber: 1,
      localId: depositoAbacaxi,
      funcionarioId: funcionario,
    }

    await comoRuntime(abacaxi, (b) => darSaidaNoEstoque(b, abacaxi, alvo))
    const antes = await saldo(abacaxi, varianteAbacaxi, depositoAbacaxi)

    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) => darSaidaNoEstoque(b, abacaxi, alvo)),
    )
    expect(erro.status).toBe(409)
    expect(erro.message).toMatch(/já teve saída/i)
    // E o saldo não se mexeu na segunda tentativa.
    expect(await saldo(abacaxi, varianteAbacaxi, depositoAbacaxi)).toBe(antes)
  })

  it('linha SEM variante carimba e não move estoque', async () => {
    // Peça digitada à mão sai no papel e não tem o que baixar em saldo nenhum. O
    // carimbo acontece do mesmo jeito: ele é sobre a SEPARAÇÃO, não sobre o
    // kardex.
    const { abacaxi, funcionario, depositoAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)
    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: pedido.id,
        itens: [{ description: 'Parafuso avulso', quantity: '5.000' }],
      }),
    )

    const saida = await comoRuntime(abacaxi, (b) =>
      darSaidaNoEstoque(b, abacaxi, {
        complementacaoId: gravada.id,
        lineNumber: 1,
        localId: depositoAbacaxi,
        funcionarioId: funcionario,
      }),
    )
    expect(saida.movimento).toBeNull()
    expect(saida.quantidade).toBe('5.000')

    const carimbo = await comoRuntime(abacaxi, async (b) => {
      const { rows } = await b.execute<{
        stock_exit_at: string | null
        stock_exit_by: string | null
      }>(
        sqlCru(`SELECT stock_exit_at, stock_exit_by FROM sales_complement_items
                 WHERE complement_id = '${gravada.id}' AND line_number = 1`),
      )
      return rows[0]
    })
    // O par é completo ou não existe — o CHECK recusaria o contrário.
    expect(carimbo?.stock_exit_at).not.toBeNull()
    expect(carimbo?.stock_exit_by).toBe(funcionario)
  })

  it('linha inexistente é 404; documento cancelado é 409 — respostas diferentes', async () => {
    // Sem a explicação, "já separado", "cancelado" e "não existe" responderiam a
    // mesma coisa, e o operador tentaria de novo nos três casos.
    const { abacaxi, funcionario, depositoAbacaxi, varianteAbacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)
    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: pedido.id,
        itens: [{ variantId: varianteAbacaxi, description: 'Cúpula', quantity: '1.000' }],
      }),
    )

    const inexistente = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        darSaidaNoEstoque(b, abacaxi, {
          complementacaoId: gravada.id,
          lineNumber: 99,
          localId: depositoAbacaxi,
          funcionarioId: funcionario,
        }),
      ),
    )
    expect(inexistente.status).toBe(404)

    await comoRuntime(abacaxi, (b) => cancelarComplementacao(b, gravada.id))
    const cancelada = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        darSaidaNoEstoque(b, abacaxi, {
          complementacaoId: gravada.id,
          lineNumber: 1,
          localId: depositoAbacaxi,
          funcionarioId: funcionario,
        }),
      ),
    )
    expect(cancelada.status).toBe(409)
    expect(cancelada.message).toMatch(/cancelada/i)
  })

  it('cancelar duas vezes é 409, e cancelar o que não existe é 404', async () => {
    const { abacaxi } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)
    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: pedido.id,
        itens: [{ description: 'Peça', quantity: '1.000' }],
      }),
    )

    await comoRuntime(abacaxi, (b) => cancelarComplementacao(b, gravada.id))
    const repetido = await capturar(() =>
      comoRuntime(abacaxi, (b) => cancelarComplementacao(b, gravada.id)),
    )
    expect(repetido.status).toBe(409)

    const sumido = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        cancelarComplementacao(b, '00000000-0000-0000-0000-000000000000'),
      ),
    )
    expect(sumido.status).toBe(404)
  })

  it('a complementação não deixa o saldo NEGATIVO', async () => {
    // `permitirNegativo` existe em `lancarMovimento` e a separação de venda é a
    // única origem que o liga — peça vendida sai antes de a nota do fornecedor
    // ser lançada, e isso é rotina de loja. Complementação não tem essa pressa:
    // mandar peça que o sistema diz não existir é o momento de parar e conferir.
    const { abacaxi, varianteAbacaxi, depositoAbacaxi, funcionario } = banco.cenario
    const pedido = await pedidoDeTeste(abacaxi)
    const disponivel = Number(await saldo(abacaxi, varianteAbacaxi, depositoAbacaxi))

    const gravada = await comoRuntime(abacaxi, (b) =>
      registrarComplementacao(b, abacaxi, {
        orderId: pedido.id,
        itens: [
          {
            variantId: varianteAbacaxi,
            description: 'Cúpula',
            quantity: `${disponivel + 5}.000`,
          },
        ],
      }),
    )

    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        darSaidaNoEstoque(b, abacaxi, {
          complementacaoId: gravada.id,
          lineNumber: 1,
          localId: depositoAbacaxi,
          funcionarioId: funcionario,
        }),
      ),
    )
    expect(erro.status).toBe(409)
    expect(erro.message).toMatch(/negativo/i)
  })
})

// --- apoio --------------------------------------------------------------------

/**
 * Um pedido NOVO por caso, com uma linha.
 *
 * Semear no cenário base faria cada caso medir a semente e os vizinhos, e a
 * falha apontaria o inocente — a armadilha que `tests/devolucao.test.ts` já
 * documenta.
 */
async function pedidoDeTeste(empresa: string): Promise<{ id: string; cliente: string }> {
  const cliente =
    empresa === banco.cenario.abacaxi ? banco.cenario.parceiroAbacaxi : banco.cenario.parceiroUva
  const variante =
    empresa === banco.cenario.abacaxi ? banco.cenario.varianteAbacaxi : banco.cenario.varianteUva

  const id = await comEmpresa(banco.dono, empresa, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, project_name)
       VALUES ($1, $2, 'Cliente de Teste', 'Obra da complementação') RETURNING id`,
      [empresa, cliente],
    )
    const pedido = rows[0]?.id as string
    await c.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, variant_id,
                                description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Luminária de teste', 5, 5000, 25000)`,
      [empresa, pedido, variante],
    )
    return pedido
  })
  return { id, cliente }
}

async function mudarStatus(empresa: string, pedido: string, status: string): Promise<void> {
  await comEmpresa(banco.dono, empresa, (c) =>
    c.query('UPDATE orders SET status = $1 WHERE id = $2', [status, pedido]),
  )
}

/** Saldo de entrada, pelo DONO: a semente não é o que está sendo provado. */
async function semearSaldo(
  empresa: string,
  variante: string,
  local: string,
  quantidade: number,
): Promise<void> {
  await comEmpresa(banco.dono, empresa, (c) =>
    c.query(
      `INSERT INTO stock_balances (tenant_id, variant_id, location_id, qty)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, variant_id, location_id)
       DO UPDATE SET qty = stock_balances.qty + EXCLUDED.qty`,
      [empresa, variante, local, quantidade],
    ),
  )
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
 * `uuid` que este arquivo acabou de gerar. Nenhum vem de fora.
 */
function sqlCru(texto: string) {
  return sql.raw(texto)
}
