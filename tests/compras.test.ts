/**
 * A família `compras` por HTTP, contra Postgres de verdade — as 14 operações que
 * respondiam **501** até a api#162.
 *
 * O que esta bateria prova, em ordem de importância:
 *
 *   1. **O fluxo do DoD, ponta a ponta:** pedido de venda → pedido de compra com
 *      linha `sale` → ordem agrupando linhas → envio → previsão de chegada. É o
 *      caso que a issue pede provado, e é o único aqui que atravessa os dois
 *      documentos e as duas consultas.
 *   2. **As três recusas da ordem**, cada uma com a URN que o contrato declara:
 *      fornecedor divergente, item já em ordem, faturamento mínimo não atingido.
 *   3. **Cancelar a ordem DEVOLVE as linhas** — é a razão de a operação existir
 *      em vez de um `status` no PUT, e o defeito que ela impede (necessidade
 *      órfã) não tem sintoma até alguém procurar a peça que ninguém vai trazer.
 *   4. **O par destino × origem é 400 com `fields[]`**, não 500 de CHECK.
 *   5. A reposição consome `quantity_allocated` da `0035` — a coluna de RESERVA
 *      que, até este contrato, não saía por API nenhuma.
 *
 * Modo `nenhuma`: sabotagem não é o assunto. Quem mede política é
 * `tests/isolamento.test.ts`; aqui é o comportamento do contrato.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

/** Fornecedor SEM mínimo — o caminho feliz não pode depender da regra de dinheiro. */
let fornecedor: string
/** Fornecedor que exige R$ 3.000,00 de faturamento. */
let exigente: string
/** Um segundo fornecedor, para provar `fornecedor-divergente`. */
let outro: string
/** Pedido de VENDA da abacaxi, com duas linhas — a origem das encomendas. */
let venda: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)

  fornecedor = await semearFornecedor('Fornecedor Sem Mínimo', null)
  exigente = await semearFornecedor('Fornecedor Exigente', 300_000)
  outro = await semearFornecedor('Outro Fornecedor', null)
  venda = await semearVenda()

  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
}, 180_000)

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

// --- apoio -------------------------------------------------------------------

async function entrar(email: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: pessoas.senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

async function trocarPara(empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

/**
 * `partners` é da ORGANIZAÇÃO — sem `tenant_id`, sem RLS —, então o fornecedor é
 * semeado pelo dono e fora de `comEmpresa`. É o mesmo desenho que faz o mínimo do
 * fornecedor valer para o grupo inteiro.
 */
async function semearFornecedor(nome: string, minimoCents: number | null): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_supplier, minimum_billing_cents, delivery_days)
     VALUES ($1, true, $2, 30) RETURNING id`,
    [`${nome} ${randomUUID().slice(0, 6)}`, minimoCents],
  )
  return rows[0]?.id as string
}

/** Um pedido de venda de duas linhas, para as encomendas terem origem real. */
async function semearVenda(): Promise<string> {
  return await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, issued_at)
       VALUES ($1, $2, 'Cliente do teste', current_date) RETURNING id`,
      [banco.cenario.abacaxi, banco.cenario.parceiroAbacaxi],
    )
    const id = rows[0]?.id as string
    for (const linha of [1, 2]) {
      await cliente.query(
        `INSERT INTO order_items
           (tenant_id, order_id, line_number, variant_id, description, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5, 2, 10000)`,
        [banco.cenario.abacaxi, id, linha, banco.cenario.varianteAbacaxi, `Peça da linha ${linha}`],
      )
    }
    return id
  })
}

/**
 * Uma variante NOVA com saldo, mínimo e reserva próprios.
 *
 * `products` e `product_variants` são da ORGANIZAÇÃO; `product_tenant` e
 * `stock_balances` são da empresa e vão dentro de `comEmpresa`, que é a mesma
 * transação recortada que a borda abriria.
 */
async function semearVarianteComSaldo(qtds: {
  saldo: number
  minimo: number
  reservado: number
}): Promise<string> {
  const sufixo = randomUUID().slice(0, 8)
  const { rows: produto } = await banco.dono.query<{ id: string }>(
    `INSERT INTO products (code, description) VALUES ($1, $2) RETURNING id`,
    [`REP-${sufixo}`, `Produto de reposição ${sufixo}`],
  )
  const { rows: variante } = await banco.dono.query<{ id: string }>(
    `INSERT INTO product_variants (product_id, finish, size)
     VALUES ($1, 'Branco', 'Único') RETURNING id`,
    [produto[0]?.id],
  )
  const id = variante[0]?.id as string

  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
       VALUES ($1, $2, 10000, $3, $4)`,
      [banco.cenario.abacaxi, id, qtds.saldo, qtds.minimo],
    )
    await cliente.query(
      `INSERT INTO stock_balances (tenant_id, location_id, variant_id, qty, quantity_allocated)
       VALUES ($1, $2, $3, $4, $5)`,
      [banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, id, qtds.saldo, qtds.reservado],
    )
  })
  return id
}

type Resposta = { statusCode: number; body: string; json: () => Record<string, unknown> }

async function chamar(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  payload?: unknown,
): Promise<Resposta> {
  const r =
    payload === undefined
      ? await app.inject({ method, url, headers: { cookie } })
      : await app.inject({ method, url, headers: { cookie }, payload: payload as object })
  return r as unknown as Resposta
}

/** O corpo de um pedido de compra de reposição, com uma linha por fornecedor dado. */
function pedidoDeReposicao(...fornecedores: string[]): Record<string, unknown> {
  return {
    issuedAt: '2026-08-24',
    items: fornecedores.map((supplierId, i) => ({
      lineNumber: i + 1,
      variantId: banco.cenario.varianteAbacaxi,
      description: `Reposição ${i + 1}`,
      quantity: 4,
      destination: 'stock',
      supplierId,
    })),
  }
}

async function criarPedido(corpo: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await chamar('POST', '/api/purchase-requests', corpo)
  expect(r.statusCode, r.body).toBe(201)
  return r.json()
}

// ============================================================================

describe('1. o fluxo do DoD — venda → pedido de compra → ordem → previsão', () => {
  it('atravessa os dois documentos e chega na previsão de chegada', async () => {
    // A ENCOMENDA: linha `sale` apontando para a linha 1 do pedido de venda.
    const pedido = await criarPedido({
      issuedAt: '2026-08-24',
      orderId: venda,
      notes: 'Encomenda do cliente',
      items: [
        {
          lineNumber: 1,
          variantId: banco.cenario.varianteAbacaxi,
          description: 'Porta com puxador',
          finish: 'Branco',
          size: '60x220',
          unit: 'UN',
          quantity: 2,
          destination: 'sale',
          supplierId: fornecedor,
          sourceOrderItemLine: 1,
        },
      ],
    })

    // O número saiu do `nextval('purchase_request_number_seq')::text` que o
    // próprio `INSERT` do handler pede — a `0087` cria a SEQUÊNCIA e, de
    // propósito, NÃO põe `DEFAULT` na coluna (default de coluna textual quebra o
    // `db:pull`; a própria migração explica). Sem a sequência, este `INSERT`
    // teria morrido em `null value in column "number"`.
    expect(pedido.number, 'o pedido nasceu sem número').toBeTruthy()
    expect(pedido.status).toBe('open')
    expect(pedido.itemCount).toBe(1)
    // O cliente vem ECOADO do pedido de venda — a previsão precisa dele e não vai
    // buscar a venda inteira para ter um nome.
    expect(pedido.customerName).toBe('Cliente do teste')

    const linhas = pedido.items as Record<string, unknown>[]
    expect(linhas[0]?.supplierName, 'nome do fornecedor ecoado').toBeTruthy()
    expect(linhas[0]?.purchaseOrderId, 'linha aberta não tem ordem').toBeNull()

    // A ORDEM, agrupando a linha do pedido.
    const criada = await chamar('POST', '/api/purchase-orders', {
      supplierId: fornecedor,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      expectedAt: '2026-09-23',
      discountPercent: 0,
      surchargeCents: 0,
      items: [
        {
          lineNumber: 1,
          sourceRequestId: pedido.id,
          sourceLineNumber: 1,
          quantity: 2,
          unitCostCents: 45_000,
        },
      ],
    })
    expect(criada.statusCode, criada.body).toBe(201)
    const ordem = criada.json()
    expect(ordem.status).toBe('draft')
    expect(ordem.subtotalCents).toBe(90_000)
    expect(ordem.totalCents).toBe(90_000)
    // A descrição da linha foi COPIADA da origem, não do corpo — o contrato não
    // publica esses campos na escrita da ordem.
    const daOrdem = (ordem.items as Record<string, unknown>[])[0]
    expect(daOrdem?.description).toBe('Porta com puxador')
    expect(daOrdem?.destination).toBe('sale')
    expect(daOrdem?.sourceRequestNumber).toBe(pedido.number)

    // O pedido sentiu: a única linha foi levada, então ele fechou.
    const depois = await chamar('GET', `/api/purchase-requests/${pedido.id}`)
    expect(depois.json().status, 'pedido com todas as linhas em ordem').toBe('ordered')
    const linhaDepois = (depois.json().items as Record<string, unknown>[])[0]
    expect(linhaDepois?.status).toBe('ordered')
    expect(linhaDepois?.purchaseOrderNumber).toBe(ordem.number)

    // ANTES do envio a previsão não vê nada desta ordem: `draft` é intenção do
    // comprador, e mostrá-la como peça a caminho é o que faz o vendedor prometer
    // data com base numa ordem que ninguém mandou.
    const antesDoEnvio = await chamar('GET', '/api/purchases/arrival-forecast')
    const idsAntes = (antesDoEnvio.json().rows as Record<string, unknown>[]).map(
      (r) => r.purchaseOrderId,
    )
    expect(idsAntes, 'ordem em draft não é peça a caminho').not.toContain(ordem.id)

    // O ENVIO.
    const enviada = await chamar('POST', `/api/purchase-orders/${ordem.id}/send`, {
      sentAt: '2026-08-25',
    })
    expect(enviada.statusCode, enviada.body).toBe(200)
    expect(enviada.json().status).toBe('sent')
    expect(enviada.json().sentAt).toBe('2026-08-25')

    // A PREVISÃO, agora com a linha — e com o cliente que a espera.
    const previsao = await chamar('GET', '/api/purchases/arrival-forecast')
    expect(previsao.statusCode, previsao.body).toBe(200)
    const linha = (previsao.json().rows as Record<string, unknown>[]).find(
      (r) => r.purchaseOrderId === ordem.id,
    )
    expect(linha, 'a peça enviada não apareceu na previsão').toBeDefined()
    expect(linha?.expectedAt).toBe('2026-09-23')
    expect(linha?.originalExpectedAt, 'sem reagendamento, não há promessa anterior').toBeNull()
    expect(linha?.destination).toBe('sale')
    expect(linha?.customerName, 'quem está esperando').toBe('Cliente do teste')
    expect(linha?.orderId).toBe(venda)
  })
})

describe('2. as datas — reagendar guarda as DUAS', () => {
  it('a promessa original fica, e a previsão passa a mostrar as duas', async () => {
    const pedido = await criarPedido(pedidoDeReposicao(fornecedor))
    const ordem = (
      await chamar('POST', '/api/purchase-orders', {
        supplierId: fornecedor,
        buyingTenantId: banco.cenario.abacaxi,
        orderedAt: '2026-08-24',
        expectedAt: '2026-09-01',
        discountPercent: 0,
        surchargeCents: 0,
        items: [
          {
            lineNumber: 1,
            sourceRequestId: pedido.id,
            sourceLineNumber: 1,
            quantity: 4,
            unitCostCents: 1000,
          },
        ],
      })
    ).json()

    // Só ordem ENVIADA se reagenda: antes do envio não há promessa a quebrar.
    const cedo = await chamar('POST', `/api/purchase-orders/${ordem.id}/reschedule`, {
      expectedAt: '2026-09-20',
      reason: 'antes do envio',
    })
    expect(cedo.statusCode, cedo.body).toBe(409)
    expect(cedo.json().type).toBe('urn:cabinet:erro:transicao-invalida')

    await chamar('POST', `/api/purchase-orders/${ordem.id}/send`, {})
    const r = await chamar('POST', `/api/purchase-orders/${ordem.id}/reschedule`, {
      expectedAt: '2026-09-20',
      reason: 'fornecedor furou',
    })
    expect(r.statusCode, r.body).toBe(200)

    // **O ponto inteiro da operação.** Sobrescrever `expectedAt` faria a ordem
    // sempre parecer no prazo — o fornecedor que atrasou três vezes teria, no
    // fim, uma data cumprida.
    expect(r.json().expectedAt, 'a promessa ORIGINAL tem de ficar').toBe('2026-09-01')
    expect(r.json().rescheduledAt).toBe('2026-09-20')
    expect(r.json().rescheduleReason).toBe('fornecedor furou')
    expect(r.json().status, 'reagendar NÃO é status').toBe('sent')

    const previsao = await chamar('GET', '/api/purchases/arrival-forecast')
    const linha = (previsao.json().rows as Record<string, unknown>[]).find(
      (x) => x.purchaseOrderId === ordem.id,
    )
    expect(linha?.expectedAt, 'a data VÁLIDA é a reagendada').toBe('2026-09-20')
    expect(linha?.originalExpectedAt, 'e a original continua visível').toBe('2026-09-01')
  })
})

describe('3. as três recusas da ordem — cada uma com a URN do contrato', () => {
  it('fornecedor divergente: a linha vem de um pedido de outro fornecedor', async () => {
    const pedido = await criarPedido(pedidoDeReposicao(outro))
    const r = await chamar('POST', '/api/purchase-orders', {
      supplierId: fornecedor,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      discountPercent: 0,
      surchargeCents: 0,
      items: [
        {
          lineNumber: 1,
          sourceRequestId: pedido.id,
          sourceLineNumber: 1,
          quantity: 1,
          unitCostCents: 1000,
        },
      ],
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:fornecedor-divergente')
    expect(r.json().title).toBe('Fornecedor divergente')
  })

  it('item já em ordem: a corrida entre dois compradores', async () => {
    const pedido = await criarPedido(pedidoDeReposicao(fornecedor))
    const corpo = {
      supplierId: fornecedor,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      discountPercent: 0,
      surchargeCents: 0,
      items: [
        {
          lineNumber: 1,
          sourceRequestId: pedido.id,
          sourceLineNumber: 1,
          quantity: 1,
          unitCostCents: 1000,
        },
      ],
    }
    expect((await chamar('POST', '/api/purchase-orders', corpo)).statusCode).toBe(201)

    const segunda = await chamar('POST', '/api/purchase-orders', corpo)
    expect(segunda.statusCode, segunda.body).toBe(409)
    expect(segunda.json().type).toBe('urn:cabinet:erro:item-ja-em-ordem')
  })

  it('faturamento mínimo: a recusa diz QUANTO falta, porque a tela não sabe', async () => {
    const pedido = await criarPedido(pedidoDeReposicao(exigente))
    const r = await chamar('POST', '/api/purchase-orders', {
      supplierId: exigente,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      discountPercent: 0,
      surchargeCents: 0,
      items: [
        {
          lineNumber: 1,
          sourceRequestId: pedido.id,
          sourceLineNumber: 1,
          quantity: 1,
          unitCostCents: 100_000,
        },
      ],
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:faturamento-minimo-nao-atingido')
    // O `detail` é a única parte acionável da resposta: o mínimo é cadastro do
    // fornecedor, e a tela não tem como calculá-lo.
    // Sem separador de milhar: é como `emReais` de `faturamento-minimo.ts` já
    // formatava, e `tests/faturamento-minimo.test.ts` fixa esse formato desde a
    // api#135. A frase é conferida pelo VALOR, não pela pontuação.
    expect(String(r.json().detail)).toContain('faltam R$ 2000,00')
    expect(String(r.json().detail)).toContain('mínimo de R$ 3000,00')
  })

  it('o ACRÉSCIMO não completa o mínimo, e o desconto conta contra ele', async () => {
    const comFreteId = await criarPedido(pedidoDeReposicao(exigente))
    const comDescontoId = await criarPedido(pedidoDeReposicao(exigente))

    const ordemDe = (pedidoId: unknown, custoCents: number, extra: Record<string, unknown>) => ({
      supplierId: exigente,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      discountPercent: 0,
      surchargeCents: 0,
      items: [
        {
          lineNumber: 1,
          sourceRequestId: pedidoId,
          sourceLineNumber: 1,
          quantity: 1,
          unitCostCents: custoCents,
        },
      ],
      ...extra,
    })

    // R$ 2.900 de peça + R$ 150 de frete NÃO fazem R$ 3.000 de MERCADORIA. Deixar
    // o frete completar o mínimo faria o fornecedor recusar o faturamento que
    // este servidor tinha aprovado.
    const comFrete = await chamar(
      'POST',
      '/api/purchase-orders',
      ordemDe(comFreteId.id, 290_000, { surchargeCents: 15_000 }),
    )
    expect(comFrete.statusCode, comFrete.body).toBe(409)
    expect(comFrete.json().type).toBe('urn:cabinet:erro:faturamento-minimo-nao-atingido')

    // A simétrica: R$ 3.000 com 5% de desconto viram R$ 2.850 para o fornecedor,
    // e é contra o que ele RECEBE que o mínimo dele é medido. `50000` é a escala
    // da casa — 4 casas implícitas, que a `0057` corrigiu na coluna.
    const comDesconto = await chamar(
      'POST',
      '/api/purchase-orders',
      ordemDe(comDescontoId.id, 300_000, { discountPercent: 50_000 }),
    )
    expect(comDesconto.statusCode, comDesconto.body).toBe(409)
    expect(comDesconto.json().type).toBe('urn:cabinet:erro:faturamento-minimo-nao-atingido')
    expect(String(comDesconto.json().detail), 'faltam os 5% descontados').toContain(
      'faltam R$ 150,00',
    )
  })
})

describe('4. cancelar a ordem DEVOLVE as linhas', () => {
  it('a necessidade volta a ficar aberta, e a linha pode entrar noutra ordem', async () => {
    const pedido = await criarPedido(pedidoDeReposicao(fornecedor))
    const item = {
      lineNumber: 1,
      sourceRequestId: pedido.id,
      sourceLineNumber: 1,
      quantity: 4,
      unitCostCents: 1000,
    }
    const base = {
      supplierId: fornecedor,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      discountPercent: 0,
      surchargeCents: 0,
      items: [item],
    }
    const primeira = (await chamar('POST', '/api/purchase-orders', base)).json()

    const cancelada = await chamar('POST', `/api/purchase-orders/${primeira.id}/cancel`)
    expect(cancelada.statusCode, cancelada.body).toBe(200)
    expect(cancelada.json().status).toBe('cancelled')

    // A necessidade voltou. Sem isto, a peça ficaria presa a um documento morto —
    // esperada pelo cliente, trazida por ninguém, invisível em toda tela.
    const reaberto = await chamar('GET', `/api/purchase-requests/${pedido.id}`)
    expect(reaberto.json().status, 'o pedido tem de reabrir').toBe('open')
    const linha = (reaberto.json().items as Record<string, unknown>[])[0]
    expect(linha?.status).toBe('open')
    expect(linha?.purchaseOrderId, 'a ordem cancelada não a reserva mais').toBeNull()

    // E ela entra numa SEGUNDA ordem: o índice único da `0057` é parcial sobre
    // `released_at IS NULL`, então cancelar não queima a linha para sempre.
    const segunda = await chamar('POST', '/api/purchase-orders', base)
    expect(segunda.statusCode, segunda.body).toBe(201)

    // Cancelar duas vezes é 409, não 200 silencioso.
    const denovo = await chamar('POST', `/api/purchase-orders/${primeira.id}/cancel`)
    expect(denovo.statusCode).toBe(409)
  })
})

describe('5. o pedido preso a uma ordem não se reescreve nem se cancela', () => {
  it('as duas saídas são 409 com `item-ja-em-ordem`, e a saída é cancelar a ORDEM', async () => {
    const pedido = await criarPedido(pedidoDeReposicao(fornecedor))
    await chamar('POST', '/api/purchase-orders', {
      supplierId: fornecedor,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      discountPercent: 0,
      surchargeCents: 0,
      items: [
        {
          lineNumber: 1,
          sourceRequestId: pedido.id,
          sourceLineNumber: 1,
          quantity: 4,
          unitCostCents: 1000,
        },
      ],
    })

    const put = await chamar(
      'PUT',
      `/api/purchase-requests/${pedido.id}`,
      pedidoDeReposicao(fornecedor),
    )
    expect(put.statusCode, put.body).toBe(409)
    expect(put.json().type).toBe('urn:cabinet:erro:item-ja-em-ordem')

    const cancel = await chamar('POST', `/api/purchase-requests/${pedido.id}/cancel`)
    expect(cancel.statusCode, cancel.body).toBe(409)
    expect(cancel.json().type).toBe('urn:cabinet:erro:item-ja-em-ordem')
  })
})

describe('6. a ordem enviada não se reescreve nem se reenvia', () => {
  it('PUT e segundo `send` respondem 409 com `ordem-ja-enviada`', async () => {
    const pedido = await criarPedido(pedidoDeReposicao(fornecedor))
    const corpo = {
      supplierId: fornecedor,
      buyingTenantId: banco.cenario.abacaxi,
      orderedAt: '2026-08-24',
      discountPercent: 0,
      surchargeCents: 0,
      items: [
        {
          lineNumber: 1,
          sourceRequestId: pedido.id,
          sourceLineNumber: 1,
          quantity: 4,
          unitCostCents: 1000,
        },
      ],
    }
    const ordem = (await chamar('POST', '/api/purchase-orders', corpo)).json()
    await chamar('POST', `/api/purchase-orders/${ordem.id}/send`, {})

    const put = await chamar('PUT', `/api/purchase-orders/${ordem.id}`, corpo)
    expect(put.statusCode, put.body).toBe(409)
    expect(put.json().type).toBe('urn:cabinet:erro:ordem-ja-enviada')

    const reenvio = await chamar('POST', `/api/purchase-orders/${ordem.id}/send`, {})
    expect(reenvio.statusCode, reenvio.body).toBe(409)
    expect(reenvio.json().type).toBe('urn:cabinet:erro:ordem-ja-enviada')
  })
})

describe('7. o par destino × origem é 400 com `fields[]`, não 500 de CHECK', () => {
  it('encomenda sem a linha de venda, e reposição COM ela', async () => {
    const semOrigem = await chamar('POST', '/api/purchase-requests', {
      issuedAt: '2026-08-24',
      orderId: venda,
      items: [
        {
          lineNumber: 1,
          description: 'Encomenda sem venda',
          quantity: 1,
          destination: 'sale',
          supplierId: fornecedor,
        },
      ],
    })
    expect(semOrigem.statusCode, semOrigem.body).toBe(400)
    expect(semOrigem.json().type).toBe('urn:cabinet:erro:campos-invalidos')
    const campos = semOrigem.json().fields as { path: string }[]
    expect(campos.map((c) => c.path)).toContain('items[0].sourceOrderItemLine')

    // A simétrica: reposição não tem venda de origem.
    const reposicaoComOrigem = await chamar('POST', '/api/purchase-requests', {
      issuedAt: '2026-08-24',
      orderId: venda,
      items: [
        {
          lineNumber: 1,
          description: 'Reposição com venda',
          quantity: 1,
          destination: 'stock',
          supplierId: fornecedor,
          sourceOrderItemLine: 1,
        },
      ],
    })
    expect(reposicaoComOrigem.statusCode, reposicaoComOrigem.body).toBe(400)

    // E a linha de venda tem de EXISTIR: a FK composta da `0057` cobraria com
    // 500, e aqui a mesma pergunta sai 400 nomeando o campo.
    const linhaInexistente = await chamar('POST', '/api/purchase-requests', {
      issuedAt: '2026-08-24',
      orderId: venda,
      items: [
        {
          lineNumber: 1,
          description: 'Encomenda de linha que não existe',
          quantity: 1,
          destination: 'sale',
          supplierId: fornecedor,
          sourceOrderItemLine: 99,
        },
      ],
    })
    expect(linhaInexistente.statusCode, linhaInexistente.body).toBe(400)
  })
})

describe('8. a listagem de pedidos — os recortes que a tela de montar ordem usa', () => {
  it('`supplierId` recorta por LINHA, e `sortBy` fora da whitelist é 400', async () => {
    const soDoOutro = await criarPedido(pedidoDeReposicao(outro))

    const doOutro = await chamar('GET', `/api/purchase-requests?supplierId=${outro}`)
    expect(doOutro.statusCode, doOutro.body).toBe(200)
    const ids = (doOutro.json().rows as Record<string, unknown>[]).map((r) => r.id)
    expect(ids, 'o pedido do fornecedor pedido tem de aparecer').toContain(soDoOutro.id)

    const doOutroFornecedor = await chamar('GET', `/api/purchase-requests?supplierId=${exigente}`)
    const idsExigente = (doOutroFornecedor.json().rows as Record<string, unknown>[]).map(
      (r) => r.id,
    )
    expect(idsExigente, 'recorte por linha não pode trazer pedido alheio').not.toContain(
      soDoOutro.id,
    )

    // Fora da whitelist é 400 em voz alta, nunca ordenação ignorada.
    const errada = await chamar('GET', '/api/purchase-requests?sortBy=orderNumber')
    expect(errada.statusCode, errada.body).toBe(400)
    expect(errada.json().type).toBe('urn:cabinet:erro:ordenacao-invalida')

    // Teto do `pageSize`: recusado, não aparado em silêncio.
    const grande = await chamar('GET', '/api/purchase-requests?pageSize=500')
    expect(grande.statusCode).toBe(400)
    expect(grande.json().type).toBe('urn:cabinet:erro:paginacao-invalida')
  })
})

describe('9. a reposição consome a RESERVA da 0035', () => {
  it('`qtyAvailable` é o saldo menos o reservado, e a sugestão sai dele', async () => {
    // **Variante PRÓPRIA, e não a do cenário.** Os casos acima enviam ordens da
    // variante compartilhada, e ordem enviada entra em `qtyOnOrder` — um número
    // fixo sobre ela mediria a semente e os vizinhos, não a operação. Aqui o
    // saldo, o mínimo e a reserva são desta variante e de mais ninguém.
    const variante = await semearVarianteComSaldo({ saldo: 10, minimo: 2, reservado: 9 })

    const r = await chamar('GET', '/api/purchases/stock-replenishment')
    expect(r.statusCode, r.body).toBe(200)
    const linha = (r.json().rows as Record<string, unknown>[]).find((x) => x.variantId === variante)
    expect(linha, 'a variante da empresa tem de aparecer no quadro').toBeDefined()
    expect(linha?.qtyOnHand).toBe(10)
    expect(linha?.qtyAllocated, 'a coluna de reserva da 0035').toBe(9)
    expect(linha?.qtyAvailable, 'saldo menos reserva — o que dá para prometer hoje').toBe(1)
    expect(linha?.minimumQty).toBe(2)
    expect(linha?.qtyOnOrder, 'nenhuma ordem leva esta variante').toBe(0)
    // Sem a reserva, "disponível" seria 10 e a sugestão seria 0: o comprador
    // reporia peça que já está prometida a um cliente que ainda não a levou.
    expect(linha?.qtySuggested, 'falta 1 para o mínimo de 2').toBe(1)

    // `belowMinimumOnly` é o recorte de trabalho: só o que falta.
    const soFaltando = await chamar(
      'GET',
      '/api/purchases/stock-replenishment?belowMinimumOnly=true',
    )
    const faltando = (soFaltando.json().rows as Record<string, unknown>[]).map((x) => x.variantId)
    expect(faltando, 'a variante em falta tem de estar no recorte').toContain(variante)
  })
})

describe('10. sem empresa ativa — lista vazia na LISTA, 409 no resto', () => {
  it('as quatro leituras de lista devolvem `{rows:[],total:0}`', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    for (const url of [
      '/api/purchase-requests',
      '/api/purchase-orders',
      '/api/purchases/arrival-forecast',
      '/api/purchases/stock-replenishment',
    ]) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie: semEmpresa } })
      expect(r.statusCode, `${url}: ${r.body}`).toBe(200)
      expect(r.json(), url).toEqual({ rows: [], total: 0 })
    }

    // Detalhe por id e escrita são 409 — o código que o contrato reserva para
    // "este recurso exige empresa".
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/purchase-requests/${randomUUID()}`,
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode, detalhe.body).toBe(409)
    expect(detalhe.json().type).toBe('urn:cabinet:erro:sem-empresa-ativa')
  })
})

describe('11. documento de outra empresa não existe', () => {
  it('o pedido da vizinha responde 404, e não 403', async () => {
    const daAbacaxi = await criarPedido(pedidoDeReposicao(fornecedor))

    await trocarPara(banco.cenario.uva)
    const r = await chamar('GET', `/api/purchase-requests/${daAbacaxi.id}`)
    // "Não existe nesta empresa" e "não existe" são a mesma resposta de
    // propósito: distinguir os dois casos contaria a quem pediu que o id existe
    // em outro lugar.
    expect(r.statusCode, r.body).toBe(404)

    await trocarPara(banco.cenario.abacaxi)
    expect((await chamar('GET', `/api/purchase-requests/${daAbacaxi.id}`)).statusCode).toBe(200)
  })
})
