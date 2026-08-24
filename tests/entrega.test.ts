/**
 * SEPARAÇÃO e ENTREGA (`0062`) — o ciclo físico do pedido, provado ponta a ponta.
 *
 * O pedido é criado pela ROTA REAL (`POST /api/orders`), e daí para baixo o
 * ciclo é exercitado pelas funções de domínio, porque **não há rota nenhuma de
 * separação ou entrega no contrato** — medido na `main` do `cabinet-erp-web`
 * (65 caminhos / 95 operações, 2026-08-22): zero caminho casando
 * `pick|separ|deliver|entreg|ship|fulfil|release|liber`. A FASE A é PR no front,
 * e ela não existe.
 *
 * **Por que a bateria entra assim, e não espera.** O bloqueio de contrato impede
 * a ROTA, não a REGRA — e a regra aqui carrega o risco inteiro: baixar estoque
 * duas vezes, entregar peça que ninguém separou, deixar reserva presa num
 * depósito. Nada disso depende de como o corpo do POST vai se chamar. É a
 * calibragem já paga neste repo (`api#38` acertou, `api#45` errou apostando na
 * FORMA): regra decidível entra, forma indecidível espera.
 *
 * **O que NÃO se testa aqui, e é o ponto:** nenhum campo novo em resposta HTTP.
 * `OrderItemDto` não declara `quantityReleased` e o serializador do Fastify apaga
 * em silêncio o que não está no schema. Há caso cobrando que o `GET /api/orders/
 * {id}` continue SEM os campos — ele fica vermelho no dia em que a PR do web
 * entrar, que é o efeito desejado.
 *
 * Modo `nenhuma`: sabotagem é assunto de `tests/isolamento.test.ts`, e é lá que
 * moram o recorte por empresa e o append-only por GRANT das duas tabelas novas.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { situacaoDaLinha, tetoDoAto } from '../src/modules/entrega/estados.ts'
import {
  type Ator,
  abrirEntrega,
  cancelarEntrega,
  entregarItem,
  fecharEntrega,
  liberarItem,
  separarItem,
} from '../src/modules/entrega/fluxo.ts'
import {
  contadoresFisicos,
  filaDeSeparacao,
  situacaoDoPedido,
} from '../src/modules/entrega/situacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string
let ator: Ator

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: pessoas.operador.email, password: pessoas.senha },
  })
  expect(login.statusCode, login.body).toBe(200)
  const c = login.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  cookie = `${c.name}=${c.value}`

  const troca = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: banco.cenario.abacaxi },
  })
  expect(troca.statusCode, troca.body).toBe(204)

  ator = { empresa: banco.cenario.abacaxi, employeeId: pessoas.operador.id }
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

// --- 1. o ciclo completo ------------------------------------------------------

describe('1. pedido → liberar → separar → entregar → fechar', () => {
  it('o ciclo inteiro fecha, e o estoque baixa UMA vez, na separação', async () => {
    const pedido = await criarPedido({ quantidade: 10 })
    const saldoAntes = await lerSaldo(banco.cenario.varianteAbacaxi)

    await naTransacao(async (banco2) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }

      // LIBERAR: reserva, e nada sai da prateleira.
      await liberarItem(banco2, ator, alvo, 10)
    })
    const depoisDeLiberar = await lerSaldo(banco.cenario.varianteAbacaxi)
    expect(depoisDeLiberar.qty, 'liberar NÃO baixa estoque').toBe(saldoAntes.qty)
    expect(depoisDeLiberar.allocated, 'liberar RESERVA').toBe(saldoAntes.allocated + 10)

    // SEPARAR: aqui a peça sai, e a reserva morre junto.
    await naTransacao(async (banco2) => {
      await separarItem(banco2, ator, { orderId: pedido.id, lineNumber: 1 }, 10)
    })
    const depoisDeSeparar = await lerSaldo(banco.cenario.varianteAbacaxi)
    expect(depoisDeSeparar.qty, 'separar BAIXA estoque').toBe(saldoAntes.qty - 10)
    expect(depoisDeSeparar.allocated, 'separar CONSOME a reserva').toBe(saldoAntes.allocated)

    // ENTREGAR + FECHAR.
    const fechada = await naTransacao(async (banco2) => {
      const entrega = await abrirEntrega(banco2, ator, {
        orderId: pedido.id,
        carrierName: 'Transportes Sol',
      })
      await entregarItem(banco2, ator, { orderId: pedido.id, lineNumber: 1 }, 10, entrega.id)
      return await fecharEntrega(banco2, ator, entrega.id, {
        deliveredAt: '2026-08-22T14:00:00.000Z',
        receivedBy: 'Porteiro do prédio',
        receivedDocument: '12345678900',
      })
    })

    expect(fechada.status).toBe('closed')
    expect(fechada.closed_at).not.toBeNull()
    expect(fechada.received_by).toBe('Porteiro do prédio')

    // ENTREGAR não mexe em estoque: a peça já saiu na separação. Baixar de novo
    // aqui é o defeito clássico do módulo de expedição.
    const fim = await lerSaldo(banco.cenario.varianteAbacaxi)
    expect(fim.qty, 'entregar NÃO baixa de novo').toBe(saldoAntes.qty - 10)

    const situacao = await naTransacao((b) => situacaoDoPedido(b, pedido.id))
    expect(situacao?.estado).toBe('delivered')
    expect(situacao?.percentualEntregue).toBe(100)
  })

  it('a baixa da separação nasce com a ORIGEM tipada — `sale` + o pedido', async () => {
    // É o que a `0035` criou e declarou que só ganharia sentido aqui. Sem isto o
    // estorno voltaria a caçar `reason`, que é texto livre digitado por gente.
    const pedido = await criarPedido({ quantidade: 4 })
    await naTransacao(async (b) => {
      await liberarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 4)
      await separarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 4)
    })

    const movimentos = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{
        source_type: string
        source_id: string
        delta: string
      }>('SELECT source_type, source_id, delta FROM stock_movements WHERE source_id = $1', [
        pedido.id,
      ])
      return rows
    })

    expect(movimentos).toHaveLength(1)
    expect(movimentos[0]?.source_type).toBe('sale')
    expect(movimentos[0]?.source_id).toBe(pedido.id)
    expect(Number(movimentos[0]?.delta), 'a venda SAI do estoque').toBe(-4)
  })

  it('o fato de separação aponta para o movimento que ele causou', async () => {
    // O fio nos dois sentidos: daqui para o kardex, e do kardex para cá pela
    // origem. Sem ele, "qual movimento foi desta separação" seria adivinhação
    // por horário.
    const pedido = await criarPedido({ quantidade: 3 })
    const fato = await naTransacao(async (b) => {
      await liberarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 3)
      return await separarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 3)
    })

    expect(fato.stock_movement_id).not.toBeNull()
    const existe = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query('SELECT 1 FROM stock_movements WHERE id = $1', [
        fato.stock_movement_id,
      ])
      return rows.length
    })
    expect(existe).toBe(1)
  })
})

// --- 2. o parcial, que é o caso normal da loja --------------------------------

describe('2. parcial por item', () => {
  it('10 liberadas, 6 separadas e 2 entregues convivem na mesma linha', async () => {
    const pedido = await criarPedido({ quantidade: 10 })
    await naTransacao(async (b) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }
      await liberarItem(b, ator, alvo, 10)
      await separarItem(b, ator, alvo, 6)
      const entrega = await abrirEntrega(b, ator, { orderId: pedido.id })
      await entregarItem(b, ator, alvo, 2, entrega.id)
    })

    const situacao = await naTransacao((b) => situacaoDoPedido(b, pedido.id))
    const item = situacao?.itens[0]
    expect(item?.quantityReleased).toBe(10)
    expect(item?.quantityPicked).toBe(6)
    expect(item?.quantityDelivered).toBe(2)
    // O degrau exibido é o mais avançado que cobre a linha INTEIRA. Exibir
    // "entregue" aqui é como peça fica no galpão com o pedido dizendo que saiu.
    expect(item?.estado).toBe('released')
    expect(item?.parcial, 'há progresso acima do degrau exibido').toBe(true)
    expect(item?.aSeparar).toBe(4)
    expect(item?.aEntregar).toBe(4)
    expect(item?.percentualEntregue).toBe(20)
  })

  it('a separação em duas viagens soma, e o cache bate com o LOG', async () => {
    // A reconciliação que o desenho promete: `order_items.quantity_*` é derivado
    // de `order_fulfillments`, como `stock_balances` é do kardex. Divergir é bug.
    const pedido = await criarPedido({ quantidade: 9 })
    await naTransacao(async (b) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }
      await liberarItem(b, ator, alvo, 9)
      await separarItem(b, ator, alvo, 4)
      await separarItem(b, ator, alvo, 3)
    })

    const conferencia = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ cache: string; log: string }>(
        `SELECT oi.quantity_picked AS cache,
                coalesce(sum(f.quantity) FILTER (WHERE f.kind = 'pick'), 0) AS log
           FROM order_items oi
           LEFT JOIN order_fulfillments f
             ON f.order_id = oi.order_id AND f.line_number = oi.line_number
          WHERE oi.order_id = $1
          GROUP BY oi.quantity_picked`,
        [pedido.id],
      )
      return rows[0]
    })

    expect(Number(conferencia?.cache)).toBe(7)
    expect(Number(conferencia?.log), 'cache derivado bate com o log').toBe(7)
  })
})

// --- 3. a escada recusa, e diz QUAL degrau travou -----------------------------

describe('3. a ordem da escada', () => {
  it('separar o que não foi liberado é recusado, nomeando a liberação', async () => {
    const pedido = await criarPedido({ quantidade: 5 })
    const erro = await capturar(() =>
      naTransacao((b) => separarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 1)),
    )
    // A frase nomeia o degrau. "Quantidade excede o disponível" mandaria o
    // operador adivinhar qual dos três travou.
    expect(erro.message).toMatch(/liberado/i)
  })

  it('entregar o que não foi separado é recusado, nomeando a separação', async () => {
    const pedido = await criarPedido({ quantidade: 5 })
    const erro = await capturar(() =>
      naTransacao(async (b) => {
        await liberarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 5)
        const entrega = await abrirEntrega(b, ator, { orderId: pedido.id })
        await entregarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 1, entrega.id)
      }),
    )
    expect(erro.message).toMatch(/separad/i)
  })

  it('liberar mais do que foi vendido é recusado', async () => {
    const pedido = await criarPedido({ quantidade: 5 })
    const erro = await capturar(() =>
      naTransacao((b) => liberarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 6)),
    )
    expect(erro.message).toMatch(/vendido/i)
  })

  it('quantidade zero ou negativa é recusada antes de qualquer escrita', async () => {
    const pedido = await criarPedido({ quantidade: 5 })
    for (const invalida of [0, -3]) {
      const erro = await capturar(() =>
        naTransacao((b) => liberarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, invalida)),
      )
      expect(erro.message).toMatch(/maior que zero/i)
    }
  })

  it('**o CHECK do BANCO recusa mesmo quem não passa pelo módulo**', async () => {
    // É esta a diferença entre regra de negócio e invariante. O módulo pode ser
    // contornado por um script de carga que ninguém revisa; o CHECK não.
    const pedido = await criarPedido({ quantidade: 5 })
    const erro = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      try {
        await cliente.query(
          'UPDATE order_items SET quantity_picked = 3 WHERE order_id = $1 AND line_number = 1',
          [pedido.id],
        )
        return undefined
      } catch (e) {
        return e as Error & { constraint?: string }
      }
    })
    expect(erro?.constraint).toBe('ck_order_items_fisico_monotono')
  })

  it('pedido CANCELADO não movimenta separação nem entrega', async () => {
    const pedido = await criarPedido({ quantidade: 5 })
    const cancelamento = await app.inject({
      method: 'POST',
      url: `/api/orders/${pedido.id}/cancel`,
      headers: { cookie },
      payload: {},
    })
    expect(cancelamento.statusCode, cancelamento.body).toBe(200)

    const erro = await capturar(() =>
      naTransacao((b) => liberarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 1)),
    )
    expect(erro.message).toMatch(/cancelado/i)
  })
})

// --- 4. o romaneio ------------------------------------------------------------

describe('4. a entrega como documento', () => {
  it('romaneio VAZIO não fecha — assinar papel em branco', async () => {
    const pedido = await criarPedido({ quantidade: 2 })
    const erro = await capturar(() =>
      naTransacao(async (b) => {
        const entrega = await abrirEntrega(b, ator, { orderId: pedido.id })
        await fecharEntrega(b, ator, entrega.id, {
          deliveredAt: '2026-08-22T10:00:00.000Z',
          receivedBy: 'Alguém',
        })
      }),
    )
    expect(erro.message).toMatch(/sem itens/i)
  })

  it('fechar sem dizer QUEM recebeu é recusado', async () => {
    const pedido = await criarPedido({ quantidade: 2 })
    const erro = await capturar(() =>
      naTransacao(async (b) => {
        const alvo = { orderId: pedido.id, lineNumber: 1 }
        await liberarItem(b, ator, alvo, 2)
        await separarItem(b, ator, alvo, 2)
        const entrega = await abrirEntrega(b, ator, { orderId: pedido.id })
        await entregarItem(b, ator, alvo, 2, entrega.id)
        await fecharEntrega(b, ator, entrega.id, {
          deliveredAt: '2026-08-22T10:00:00.000Z',
          receivedBy: '   ',
        })
      }),
    )
    expect(erro.message).toMatch(/quem recebeu/i)
  })

  it('**o CHECK do banco também recusa o fechamento incompleto**', async () => {
    // A mesma regra nos dois lugares, e é o banco que manda: `closed` sem
    // `closed_at`/`received_by` é papel assinado em branco, e seis meses depois é
    // essa linha que responde quando o cliente diz que não recebeu.
    const pedido = await criarPedido({ quantidade: 2 })
    const entrega = await naTransacao((b) => abrirEntrega(b, ator, { orderId: pedido.id }))

    const erro = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      try {
        await cliente.query("UPDATE deliveries SET status = 'closed' WHERE id = $1", [entrega.id])
        return undefined
      } catch (e) {
        return e as Error & { constraint?: string }
      }
    })
    expect(erro?.constraint).toBe('ck_deliveries_fechamento_completo')
  })

  it('entrega FECHADA não recebe item novo', async () => {
    const pedido = await criarPedido({ quantidade: 4 })
    const entregaId = await naTransacao(async (b) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }
      await liberarItem(b, ator, alvo, 4)
      await separarItem(b, ator, alvo, 4)
      const entrega = await abrirEntrega(b, ator, { orderId: pedido.id })
      await entregarItem(b, ator, alvo, 2, entrega.id)
      await fecharEntrega(b, ator, entrega.id, {
        deliveredAt: '2026-08-22T10:00:00.000Z',
        receivedBy: 'Cliente',
      })
      return entrega.id
    })

    const erro = await capturar(() =>
      naTransacao((b) =>
        entregarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 2, entregaId),
      ),
    )
    expect(erro.message).toMatch(/ABERTA/i)
  })

  it('romaneio de OUTRO pedido é recusado', async () => {
    const a = await criarPedido({ quantidade: 2 })
    const b2 = await criarPedido({ quantidade: 2 })
    const erro = await capturar(() =>
      naTransacao(async (b) => {
        const alvo = { orderId: a.id, lineNumber: 1 }
        await liberarItem(b, ator, alvo, 2)
        await separarItem(b, ator, alvo, 2)
        const entrega = await abrirEntrega(b, ator, { orderId: b2.id })
        await entregarItem(b, ator, alvo, 2, entrega.id)
      }),
    )
    expect(erro.message).toMatch(/outro pedido/i)
  })

  it('entrega com item lançado não se CANCELA — estorna-se', async () => {
    const pedido = await criarPedido({ quantidade: 2 })
    const entregaId = await naTransacao(async (b) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }
      await liberarItem(b, ator, alvo, 2)
      await separarItem(b, ator, alvo, 2)
      const entrega = await abrirEntrega(b, ator, { orderId: pedido.id })
      await entregarItem(b, ator, alvo, 2, entrega.id)
      return entrega.id
    })
    const erro = await capturar(() => naTransacao((b) => cancelarEntrega(b, ator, entregaId)))
    expect(erro.message).toMatch(/estorne/i)
  })

  it('romaneio vazio CANCELA, e o número não volta atrás', async () => {
    const pedido = await criarPedido({ quantidade: 2 })
    const cancelada = await naTransacao(async (b) => {
      const entrega = await abrirEntrega(b, ator, { orderId: pedido.id })
      return await cancelarEntrega(b, ator, entrega.id)
    })
    expect(cancelada.status).toBe('cancelled')
  })
})

// --- 5. a linha de SERVIÇO -----------------------------------------------------

describe('5. linha sem variante', () => {
  it('separa sem mover peça nenhuma — e sem apontar depósito', async () => {
    // Instalação não sai de prateleira. Resolver depósito para ela apontaria a
    // montagem de uma cozinha para um galpão.
    const pedido = await criarPedido({ quantidade: 1, semVariante: true })
    const fato = await naTransacao(async (b) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }
      await liberarItem(b, ator, alvo, 1)
      return await separarItem(b, ator, alvo, 1)
    })

    expect(fato.stock_movement_id, 'serviço não baixa estoque').toBeNull()
    expect(fato.location_id, 'serviço não tem depósito').toBeNull()
  })
})

// --- 6. as consultas -----------------------------------------------------------

describe('6. situação do pedido e fila de separação', () => {
  it('a fila mostra o que está liberado e ainda não separado', async () => {
    const pedido = await criarPedido({ quantidade: 8 })
    await naTransacao(async (b) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }
      await liberarItem(b, ator, alvo, 8)
      await separarItem(b, ator, alvo, 3)
    })

    const fila = await naTransacao((b) => filaDeSeparacao(b))
    const linha = fila.find((x) => x.orderId === pedido.id)
    expect(linha, 'o item liberado e não separado está na fila').toBeDefined()
    expect(linha?.aSeparar).toBe(5)
  })

  it('o item totalmente separado SAI da fila', async () => {
    const pedido = await criarPedido({ quantidade: 2 })
    await naTransacao(async (b) => {
      const alvo = { orderId: pedido.id, lineNumber: 1 }
      await liberarItem(b, ator, alvo, 2)
      await separarItem(b, ator, alvo, 2)
    })
    const fila = await naTransacao((b) => filaDeSeparacao(b))
    expect(fila.find((x) => x.orderId === pedido.id)).toBeUndefined()
  })

  it('a data do item HERDA a do ambiente quando ele não tem a sua', async () => {
    const pedido = await criarPedido({ quantidade: 2, comAmbiente: true })
    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query(
        "UPDATE order_environments SET scheduled_delivery_at = '2026-09-10' WHERE order_id = $1",
        [pedido.id],
      )
    })

    const situacao = await naTransacao((b) => situacaoDoPedido(b, pedido.id))
    const item = situacao?.itens[0]
    expect(item?.scheduledDeliveryAt).toBe('2026-09-10')
    expect(item?.dataHerdada, 'a data veio do ambiente, não da linha').toBe(true)
  })

  it('a data do ITEM ganha da do ambiente quando ambas existem', async () => {
    const pedido = await criarPedido({ quantidade: 2, comAmbiente: true })
    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query(
        "UPDATE order_environments SET scheduled_delivery_at = '2026-09-10' WHERE order_id = $1",
        [pedido.id],
      )
      await cliente.query(
        "UPDATE order_items SET scheduled_delivery_at = '2026-09-03' WHERE order_id = $1",
        [pedido.id],
      )
    })

    const situacao = await naTransacao((b) => situacaoDoPedido(b, pedido.id))
    expect(situacao?.itens[0]?.scheduledDeliveryAt).toBe('2026-09-03')
    expect(situacao?.itens[0]?.dataHerdada).toBe(false)
  })

  it('os contadores do painel são EXCLUSIVOS — cada pedido conta uma vez só', async () => {
    // Painel cujos números somam mais que o total de pedidos é painel que
    // ninguém confia.
    const contadores = await naTransacao((b) => contadoresFisicos(b))
    const soma =
      contadores.aLiberar + contadores.aSeparar + contadores.aEntregar + contadores.concluidos

    const ativos = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ total: string }>(
        "SELECT count(*) AS total FROM orders WHERE status = 'active'",
      )
      return Number(rows[0]?.total ?? 0)
    })
    expect(soma).toBe(ativos)
  })
})

// --- 7. o degrau é derivado, e nunca incoerente --------------------------------

describe('7. a derivação do estado (sem banco)', () => {
  it.each([
    [{ quantity: 10, quantity_released: 0, quantity_picked: 0, quantity_delivered: 0 }, 'pending'],
    [{ quantity: 10, quantity_released: 3, quantity_picked: 0, quantity_delivered: 0 }, 'pending'],
    [
      { quantity: 10, quantity_released: 10, quantity_picked: 0, quantity_delivered: 0 },
      'released',
    ],
    [
      { quantity: 10, quantity_released: 10, quantity_picked: 9, quantity_delivered: 0 },
      'released',
    ],
    [{ quantity: 10, quantity_released: 10, quantity_picked: 10, quantity_delivered: 9 }, 'picked'],
    [
      { quantity: 10, quantity_released: 10, quantity_picked: 10, quantity_delivered: 10 },
      'delivered',
    ],
  ])('%o → %s', (progresso, esperado) => {
    expect(situacaoDaLinha(progresso).estado).toBe(esperado)
  })

  it('o teto de cada ato é o degrau de baixo menos o de cima', () => {
    const linha = { quantity: 10, quantity_released: 7, quantity_picked: 4, quantity_delivered: 1 }
    expect(tetoDoAto('release', linha)).toBe(3)
    expect(tetoDoAto('pick', linha)).toBe(3)
    expect(tetoDoAto('deliver', linha)).toBe(3)
  })

  it('`delivered` nunca é parcial — não há degrau acima em que sobre progresso', () => {
    const cheia = {
      quantity: 4,
      quantity_released: 4,
      quantity_picked: 4,
      quantity_delivered: 4,
    }
    expect(situacaoDaLinha(cheia).parcial).toBe(false)
  })
})

// --- 8. o blocker de contrato, escrito como asserção ---------------------------

describe('8. nada disso sai pela API — e é o efeito desejado', () => {
  it('o contrato NÃO tem caminho de separação ou entrega', async () => {
    // Tripwire que DESCOBRE em vez de afirmar a ausência de um nome específico —
    // é a lição medida da `api#45`, cujo tripwire afirmava que nenhum schema
    // `Partner*` tinha `contacts`, o contrato publicou SUB-RECURSO, a afirmação
    // seguiu verdadeira e três rotas ficaram em 501 sem ninguém notar.
    //
    // Aqui a varredura é por PADRÃO sobre o contrato inteiro. No dia em que a
    // FASE A entrar, este caso fica VERMELHO nomeando as operações novas — e a
    // mensagem diz o que escrever.
    const contrato = (await import('../contracts/openapi-v1.json', { with: { type: 'json' } }))
      .default as { paths: Record<string, Record<string, { operationId?: string }>> }

    const PADRAO = /pick|separ|deliver|entreg|ship|fulfil|dispatch|release|liber|romaneio/i
    const achadas: string[] = []
    for (const [caminho, metodos] of Object.entries(contrato.paths)) {
      for (const [metodo, operacao] of Object.entries(metodos)) {
        const id = operacao?.operationId
        if (id === undefined) continue
        if (PADRAO.test(caminho) || PADRAO.test(id)) {
          achadas.push(`${metodo.toUpperCase()} ${caminho} (${id})`)
        }
      }
    }

    // **A FASE A CHEGOU** — `web#342`, sincronizada pela api#184 (trilho de
    // preço) em 2026-08-24. O tripwire disparou como foi desenhado para
    // disparar, e o que ele descobriu está aqui, literal:
    const DA_FASE_A = [
      'GET /api/orders/{id}/fulfillment (GetOrderFulfillment)',
      'POST /api/orders/{id}/items/{lineNumber}/release (ReleaseOrderItem)',
      'POST /api/orders/{id}/items/{lineNumber}/pick (PickOrderItem)',
      'GET /api/picking-queue (ListPickingQueue)',
      'GET /api/deliveries (ListDeliveries)',
      'POST /api/deliveries (CreateDelivery)',
      'GET /api/deliveries/{id} (GetDelivery)',
      'POST /api/deliveries/{id}/items (AddDeliveryItem)',
      'POST /api/deliveries/{id}/close (CloseDelivery)',
      'POST /api/deliveries/{id}/cancel (CancelDelivery)',
    ]

    // O caso MUDOU DE SINAL, e continua sendo o mesmo tripwire: antes cobrava a
    // ausência, agora cobra que o que apareceu seja EXATAMENTE o que já tem dono
    // declarado. Operação nova de entrega que o front publicar amanhã reprova
    // aqui de novo — e é o comportamento desejado, porque ela nasceria sem
    // ninguém para implementá-la.
    //
    // **As dez estão declaradas como dívida em `AINDA_SEM_HANDLER`
    // (`tests/cobertura-do-contrato.test.ts`), `PENDENTES`
    // (`inventario-de-501`) e nas irmãs, com dono api#120.** Não foram
    // implementadas aqui de propósito: quem sincroniza o contrato paga a
    // DECLARAÇÃO, não o módulo do trilho alheio.
    //
    // Quando a api#120 ligar as rotas, este caso fica vermelho pedindo a remoção
    // da lista acima — e aí valem os quatro passos que a mensagem antiga listava:
    // handler no mapa de `servidor.ts`, linha na matriz de `classificacao.ts`, a
    // permissão `venda:liberar-entrega` (hoje sem caminho que a exija) e os
    // campos `quantityReleased/Picked/Delivered` no DTO — momento em que o caso
    // seguinte, que cobra que eles NÃO saem, também muda de sinal.
    expect(
      achadas.sort(),
      [
        'Operação de separação/entrega no contrato que não está na lista deste caso.',
        'Ou ela é nova (declare-a em `AINDA_SEM_HANDLER` e acrescente aqui, com dono),',
        'ou a api#120 a implementou (tire-a das duas listas, no mesmo commit).',
        `Achadas: ${achadas.join(', ')}`,
      ].join('\n'),
    ).toEqual([...DA_FASE_A].sort())
  })

  it('`GET /api/orders/{id}` NÃO devolve o progresso físico', async () => {
    // Enquanto `OrderItemDto` não declarar os campos, o serializador do Fastify
    // os apagaria em silêncio mesmo que o handler os devolvesse. O caso existe
    // ao contrário: prova que o 200 continua com a forma de hoje, e fica vermelho
    // no dia em que a PR do web entrar.
    const pedido = await criarPedido({ quantidade: 3 })
    await naTransacao((b) => liberarItem(b, ator, { orderId: pedido.id, lineNumber: 1 }, 3))

    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${pedido.id}`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    const item = (r.json() as { items: Record<string, unknown>[] }).items[0]
    expect(item).toBeDefined()
    expect(item).not.toHaveProperty('quantityReleased')
    expect(item).not.toHaveProperty('quantityPicked')
    expect(item).not.toHaveProperty('quantityDelivered')
  })
})

// --- apoio ---------------------------------------------------------------------

/**
 * Um pedido de verdade, pela rota de verdade. O ciclo físico só significa alguma
 * coisa sobre um documento que a aplicação criou como cria todo dia.
 */
async function criarPedido(opcoes: {
  quantidade: number
  semVariante?: boolean
  comAmbiente?: boolean
}): Promise<{ id: string }> {
  const ambiente = opcoes.comAmbiente
    ? [{ code: crypto.randomUUID(), name: 'Cozinha', order: 0 }]
    : []

  const r = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { cookie },
    payload: {
      customerId: banco.cenario.parceiroAbacaxi,
      discountMode: 'product',
      discountPercent: 0,
      environments: ambiente,
      items: [
        {
          lineNumber: 1,
          environmentCode: ambiente[0]?.code ?? null,
          variantId: opcoes.semVariante ? null : banco.cenario.varianteAbacaxi,
          description: opcoes.semVariante ? 'Instalação' : 'Porta de correr',
          quantity: opcoes.quantidade,
          unitPriceCents: 10000,
          discountPercent: 0,
        },
      ],
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

/** Uma transação recortada pela empresa do teste, com o Drizzle por cima — é o
 *  que a borda entrega ao handler, e é onde as funções de domínio rodam. */
async function naTransacao<T>(
  fn: (banco: ReturnType<typeof bancoTipado>) => Promise<T>,
): Promise<T> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    return await fn(bancoTipado(cliente))
  })
}

async function lerSaldo(variantId: string): Promise<{ qty: number; allocated: number }> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ qty: string; quantity_allocated: string }>(
      `SELECT coalesce(sum(qty), 0) AS qty,
              coalesce(sum(quantity_allocated), 0) AS quantity_allocated
         FROM stock_balances WHERE variant_id = $1`,
      [variantId],
    )
    return {
      qty: Number(rows[0]?.qty ?? 0),
      allocated: Number(rows[0]?.quantity_allocated ?? 0),
    }
  })
}

/**
 * O erro que a chamada lançou. `ErroHttp` faz `super(detalhe)`, então a frase em
 * PT-BR é o próprio `message` — é ela que os casos leem, e não o status: o que
 * se está medindo é se o operador fica sabendo QUAL degrau travou.
 */
async function capturar(fn: () => Promise<unknown>): Promise<Error> {
  let capturado: unknown
  try {
    await fn()
  } catch (erro) {
    capturado = erro
  }
  if (capturado === undefined) throw new Error('esperava erro, e nada foi lançado')
  return capturado as Error
}
