/**
 * As três correções da `0057`, medidas contra o banco — não contra a intenção.
 *
 * Nenhuma delas tem rota: a `0037` e a `0038` publicaram as tabelas e o módulo
 * de compras ainda não tem handler. Por isso este arquivo fala SQL direto, como
 * `tests/isolamento.test.ts`: o que está sendo afirmado é invariante de banco, e
 * invariante de banco tem de continuar valendo no dia em que o handler chegar
 * escrito por outra pessoa.
 *
 * `subirBanco('nenhuma')` porque nada aqui mede recorte entre empresas — o RLS
 * dessas tabelas já tem caso próprio na bateria de isolamento.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
let empresa: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  empresa = banco.cenario.abacaxi
}, 300_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** Um pedido de VENDA com uma linha — a origem que o destino `sale` exige. */
async function venda(): Promise<{ orderId: string; linha: number }> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, total_cents, issued_at)
       VALUES ($1, $2, 'Cliente da Compra', 100000, current_date) RETURNING id`,
      [empresa, banco.cenario.parceiroAbacaxi],
    )
    const orderId = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, description, quantity, unit_price_cents)
       VALUES ($1, $2, 1, 'Pendente Órbita', 2, 50000)`,
      [empresa, orderId],
    )
    return { orderId, linha: 1 }
  })
}

let numero = 0
function proximoNumero(prefixo: string): string {
  numero += 1
  return `${prefixo}-${String(numero).padStart(4, '0')}`
}

/** Requisição de compra com UMA linha de destino `sale`, ligada a uma venda. */
async function requisicao(): Promise<{ requestId: string; linha: number }> {
  const { orderId, linha } = await venda()
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO purchase_requests (tenant_id, number, issued_at, order_id)
       VALUES ($1, $2, current_date, $3) RETURNING id`,
      [empresa, proximoNumero('REQ'), orderId],
    )
    const requestId = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO purchase_request_items
         (tenant_id, purchase_request_id, line_number, description, quantity,
          destination, supplier_id, source_order_id, source_order_item_line)
       VALUES ($1, $2, 1, 'Pendente Órbita', 2, 'sale', $3, $4, $5)`,
      [empresa, requestId, banco.cenario.parceiroAbacaxi, orderId, linha],
    )
    return { requestId, linha: 1 }
  })
}

/** Uma ordem de compra consumindo a linha indicada da requisição. */
async function ordem(requestId: string, linhaDaRequisicao: number): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO purchase_orders (tenant_id, number, supplier_id, buying_tenant_id, ordered_at)
       VALUES ($1, $2, $3, $1, current_date) RETURNING id`,
      [empresa, proximoNumero('OC'), banco.cenario.parceiroAbacaxi],
    )
    const id = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO purchase_order_items
         (tenant_id, purchase_order_id, line_number, source_request_id, source_line_number,
          description, quantity, unit_cost_cents, total_cents, destination)
       VALUES ($1, $2, 1, $3, $4, 'Pendente Órbita', 2, 30000, 60000, 'sale')`,
      [empresa, id, requestId, linhaDaRequisicao],
    )
    return id
  })
}

// --- 1. a escala do desconto -------------------------------------------------

describe('1. o desconto da ordem de compra usa a escala do projeto', () => {
  it('aceita 100% na escala de quatro casas (1000000)', async () => {
    await comEmpresa(banco.dono, empresa, async (cliente) => {
      await cliente.query(
        `INSERT INTO purchase_orders
           (tenant_id, number, supplier_id, buying_tenant_id, ordered_at, discount_percent)
         VALUES ($1, $2, $3, $1, current_date, 1000000)`,
        [empresa, proximoNumero('OC'), banco.cenario.parceiroAbacaxi],
      )
    })
  })

  it('recusa acima de 100%', async () => {
    await expect(
      comEmpresa(banco.dono, empresa, async (cliente) => {
        await cliente.query(
          `INSERT INTO purchase_orders
             (tenant_id, number, supplier_id, buying_tenant_id, ordered_at, discount_percent)
           VALUES ($1, $2, $3, $1, current_date, 1000001)`,
          [empresa, proximoNumero('OC'), banco.cenario.parceiroAbacaxi],
        )
      }),
    ).rejects.toThrow(/ck_purchase_orders_desconto/)
  })
})

// --- 2. a linha volta a ficar livre -----------------------------------------

describe('2. ordem cancelada devolve a linha da requisição', () => {
  it('duas ordens VIVAS na mesma linha continuam recusadas', async () => {
    const { requestId, linha } = await requisicao()
    await ordem(requestId, linha)
    await expect(ordem(requestId, linha)).rejects.toThrow(/uq_purchase_order_items_origem/)
  })

  it('cancelar a primeira libera a linha para a segunda', async () => {
    const { requestId, linha } = await requisicao()
    const primeira = await ordem(requestId, linha)

    await comEmpresa(banco.dono, empresa, async (cliente) => {
      await cliente.query(`UPDATE purchase_orders SET status = 'cancelled' WHERE id = $1`, [
        primeira,
      ])
    })

    // O gatilho carimba a liberação no MESMO comando que cancela: quem libera é
    // o banco, e não o caminho da aplicação que lembrou de fazê-lo.
    const liberados = await comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ released_at: Date | null }>(
        'SELECT released_at FROM purchase_order_items WHERE purchase_order_id = $1',
        [primeira],
      )
      return rows
    })
    expect(liberados).toHaveLength(1)
    expect(liberados[0]?.released_at).not.toBeNull()

    // E a linha entra na ordem nova — o defeito que a revisão do #135 achou era
    // exatamente este INSERT falhando para sempre.
    const segunda = await ordem(requestId, linha)
    expect(segunda).toBeTruthy()

    // O item da ordem cancelada CONTINUA lá: liberar não é apagar histórico.
    const sobrou = await comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ n: string }>(
        'SELECT count(*) AS n FROM purchase_order_items WHERE purchase_order_id = $1',
        [primeira],
      )
      return Number(rows[0]?.n ?? 0)
    })
    expect(sobrou).toBe(1)
  })
})

// --- 3. a origem de venda EXISTE --------------------------------------------

describe('3. destino `sale` aponta para uma linha de venda que existe', () => {
  it('recusa item `sale` sem o pedido de origem', async () => {
    const { orderId } = await venda()
    await expect(
      comEmpresa(banco.dono, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>(
          `INSERT INTO purchase_requests (tenant_id, number, issued_at, order_id)
           VALUES ($1, $2, current_date, $3) RETURNING id`,
          [empresa, proximoNumero('REQ'), orderId],
        )
        await cliente.query(
          `INSERT INTO purchase_request_items
             (tenant_id, purchase_request_id, line_number, description, quantity,
              destination, supplier_id, source_order_item_line)
           VALUES ($1, $2, 1, 'Sem origem', 1, 'sale', $3, 7)`,
          [empresa, rows[0]?.id, banco.cenario.parceiroAbacaxi],
        )
      }),
    ).rejects.toThrow(/ck_purchase_request_items_destino_e_origem/)
  })

  it('recusa item `sale` apontando para linha de venda inexistente', async () => {
    const { orderId } = await venda()
    await expect(
      comEmpresa(banco.dono, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>(
          `INSERT INTO purchase_requests (tenant_id, number, issued_at, order_id)
           VALUES ($1, $2, current_date, $3) RETURNING id`,
          [empresa, proximoNumero('REQ'), orderId],
        )
        await cliente.query(
          `INSERT INTO purchase_request_items
             (tenant_id, purchase_request_id, line_number, description, quantity,
              destination, supplier_id, source_order_id, source_order_item_line)
           VALUES ($1, $2, 1, 'Linha que não existe', 1, 'sale', $3, $4, 99)`,
          [empresa, rows[0]?.id, banco.cenario.parceiroAbacaxi, orderId],
        )
      }),
    ).rejects.toThrow(/fk_purchase_request_items_origem_venda/)
  })

  it('aceita reposição (`stock`) com as duas colunas de origem nulas', async () => {
    await comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO purchase_requests (tenant_id, number, issued_at)
         VALUES ($1, $2, current_date) RETURNING id`,
        [empresa, proximoNumero('REQ')],
      )
      await cliente.query(
        `INSERT INTO purchase_request_items
           (tenant_id, purchase_request_id, line_number, description, quantity,
            destination, supplier_id)
         VALUES ($1, $2, 1, 'Reposição de galpão', 5, 'stock', $3)`,
        [empresa, rows[0]?.id, banco.cenario.parceiroAbacaxi],
      )
    })
  })
})
