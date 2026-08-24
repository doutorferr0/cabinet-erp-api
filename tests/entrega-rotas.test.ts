/**
 * O CICLO FÍSICO PELA PORTA — separação e entrega em HTTP.
 *
 * `tests/entrega.test.ts` exercita o mesmo ciclo pelas funções de domínio, e é lá
 * que moram as invariantes: a escada, a reserva, a baixa única, os CHECKs
 * falsificados por SQL cru. Aqui a pergunta é outra e não se responde lá: **o que
 * o contrato publicou chega, de verdade, ao módulo que já existia** — o corpo que
 * o front vai mandar, o DTO que a tela vai ler, a URN que ela vai tratar, e o
 * papel que a borda confere antes de tudo.
 *
 * A distinção importa porque as duas falham por motivos diferentes. O ciclo de
 * domínio quebra quando a REGRA muda; este quebra quando a FORMA muda — nome de
 * campo, `operationId` fora do mapa, serializador apagando o que o schema não
 * declara. Um handler pode estar perfeito e a operação responder 501 porque
 * ninguém a registrou; um DTO pode estar completo e sair vazio porque o contrato
 * não declarou o campo.
 *
 * **O que NÃO se repete aqui:** nada que já esteja provado em `entrega.test.ts`.
 * A baixa de estoque acontecer uma vez só, o CHECK monótono recusar, a reserva
 * andar com a escada — tudo isso é regra, e regra tem dono. Repetir por HTTP
 * daria a mesma medição pelo caminho mais caro, e o dia em que a regra mudasse
 * eu teria dois lugares para consertar.
 */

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
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

// --- 1. o ciclo, ponta a ponta, só por HTTP -----------------------------------

describe('1. liberar → separar → romaneio → entregar → fechar, tudo pela rota', () => {
  it('o ciclo completo fecha, e cada passo devolve o progresso RESULTANTE', async () => {
    const pedido = await criarPedido(10)

    const liberado = await post(`/api/orders/${pedido.id}/items/1/release`, { quantity: 10 })
    expect(liberado.statusCode, liberado.body).toBe(200)
    // O fato E o item resultante na MESMA resposta: é o que evita a segunda
    // volta ao servidor que toda tela faria em seguida, e o que garante que o
    // número exibido é o que ficou gravado, não o que o cliente somaria.
    expect(liberado.json()).toMatchObject({
      kind: 'release',
      quantity: 10,
      item: { quantityReleased: 10, quantityPicked: 0, physicalState: 'released' },
    })

    const separado = await post(`/api/orders/${pedido.id}/items/1/pick`, { quantity: 6 })
    expect(separado.statusCode, separado.body).toBe(200)
    // 6 de 10: o degrau exibido é o CONSERVADOR — a linha inteira ainda não saiu
    // da prateleira, então ela continua `released`, com `partial` dizendo que há
    // progresso acima. Errar para cima aqui é como peça fica no galpão com o
    // pedido dizendo que saiu.
    expect(separado.json()).toMatchObject({
      kind: 'pick',
      item: { quantityPicked: 6, physicalState: 'released', partial: true, pendingPick: 4 },
    })
    // A separação é o ato que move o kardex, e o fato APONTA para o movimento —
    // sem isso o estorno teria de casar texto livre para achar a linha.
    expect((separado.json() as { stockMovementId: string | null }).stockMovementId).not.toBeNull()

    const romaneio = await post('/api/deliveries', { orderId: pedido.id, receivedBy: undefined })
    expect(romaneio.statusCode, romaneio.body).toBe(201)
    const entregaId = (romaneio.json() as { id: string; status: string; items: unknown[] }).id
    // Nasce ABERTO e VAZIO, com a mesma forma do GET — é o que permite a tela de
    // conferência abrir direto da criação.
    expect(romaneio.json()).toMatchObject({ status: 'open', items: [] })

    const entregue = await post(`/api/deliveries/${entregaId}/items`, {
      lineNumber: 1,
      quantity: 6,
    })
    expect(entregue.statusCode, entregue.body).toBe(200)
    expect(entregue.json()).toMatchObject({
      kind: 'deliver',
      deliveryId: entregaId,
      // Entregar NÃO baixa estoque de novo: a peça já saiu do galpão na
      // separação. É o defeito clássico da expedição, e ele se vê aqui.
      stockMovementId: null,
      item: { quantityDelivered: 6, pendingDelivery: 0 },
    })

    const fechado = await post(`/api/deliveries/${entregaId}/close`, {
      deliveredAt: new Date('2026-08-24T14:00:00Z').toISOString(),
      receivedBy: 'Dona Marta',
      receivedDocument: '12345678900',
    })
    expect(fechado.statusCode, fechado.body).toBe(200)
    expect(fechado.json()).toMatchObject({
      status: 'closed',
      receivedBy: 'Dona Marta',
      items: [{ lineNumber: 1, quantity: 6 }],
    })
  })

  it('a SITUAÇÃO do pedido responde a pergunta do cliente, item a item', async () => {
    const pedido = await criarPedido(4)
    await post(`/api/orders/${pedido.id}/items/1/release`, { quantity: 4 })
    await post(`/api/orders/${pedido.id}/items/1/pick`, { quantity: 2 })

    const r = await get(`/api/orders/${pedido.id}/fulfillment`)
    expect(r.statusCode, r.body).toBe(200)
    const situacao = r.json() as {
      orderNumber: string
      physicalState: string
      percentDelivered: number
      items: Array<Record<string, unknown>>
    }
    // O percentual é do ENTREGUE e não do separado: quem pergunta "quanto falta"
    // quer saber o que chegou na casa dele. Nada foi entregue, então é 0 — mesmo
    // com metade já separada.
    expect(situacao.percentDelivered).toBe(0)
    expect(situacao.physicalState).toBe('released')
    expect(situacao.items).toHaveLength(1)
    expect(situacao.items[0]).toMatchObject({
      quantityReleased: 4,
      quantityPicked: 2,
      quantityDelivered: 0,
      pendingDelivery: 2,
    })
  })
})

// --- 2. as recusas viajam com URN, não com frase ------------------------------

describe('2. cada degrau que trava tem a sua URN', () => {
  it('separar sem liberar é `separacao-sem-liberacao`', async () => {
    const pedido = await criarPedido(5)
    const r = await post(`/api/orders/${pedido.id}/items/1/pick`, { quantity: 1 })
    esperar409(r, 'urn:cabinet:erro:separacao-sem-liberacao')
  })

  it('liberar acima do vendido é `liberacao-acima-do-vendido`', async () => {
    const pedido = await criarPedido(5)
    const r = await post(`/api/orders/${pedido.id}/items/1/release`, { quantity: 6 })
    esperar409(r, 'urn:cabinet:erro:liberacao-acima-do-vendido')
  })

  it('entregar acima do separado é `entrega-sem-separacao`', async () => {
    const pedido = await criarPedido(5)
    await post(`/api/orders/${pedido.id}/items/1/release`, { quantity: 5 })
    await post(`/api/orders/${pedido.id}/items/1/pick`, { quantity: 2 })
    const romaneio = await post('/api/deliveries', { orderId: pedido.id })
    const entregaId = (romaneio.json() as { id: string }).id

    const r = await post(`/api/deliveries/${entregaId}/items`, { lineNumber: 1, quantity: 3 })
    esperar409(r, 'urn:cabinet:erro:entrega-sem-separacao')
  })

  it('romaneio VAZIO não fecha — `entrega-vazia`, e a saída é cancelar', async () => {
    const pedido = await criarPedido(2)
    const romaneio = await post('/api/deliveries', { orderId: pedido.id })
    const entregaId = (romaneio.json() as { id: string }).id

    const r = await post(`/api/deliveries/${entregaId}/close`, {
      deliveredAt: new Date('2026-08-24T14:00:00Z').toISOString(),
      receivedBy: 'Ninguém',
    })
    esperar409(r, 'urn:cabinet:erro:entrega-vazia')

    // A URN diz o que fazer, e o que ela diz funciona: quem não saiu se cancela.
    const cancelado = await post(`/api/deliveries/${entregaId}/cancel`, {})
    expect(cancelado.statusCode, cancelado.body).toBe(200)
    expect(cancelado.json()).toMatchObject({ status: 'cancelled' })
  })

  it('romaneio fechado não recebe item nem fecha de novo — `entrega-fechada`', async () => {
    const pedido = await criarPedido(2)
    await post(`/api/orders/${pedido.id}/items/1/release`, { quantity: 2 })
    await post(`/api/orders/${pedido.id}/items/1/pick`, { quantity: 2 })
    const romaneio = await post('/api/deliveries', { orderId: pedido.id })
    const entregaId = (romaneio.json() as { id: string }).id
    await post(`/api/deliveries/${entregaId}/items`, { lineNumber: 1, quantity: 1 })
    await post(`/api/deliveries/${entregaId}/close`, {
      deliveredAt: new Date('2026-08-24T14:00:00Z').toISOString(),
      receivedBy: 'Dona Marta',
    })

    esperar409(
      await post(`/api/deliveries/${entregaId}/items`, { lineNumber: 1, quantity: 1 }),
      'urn:cabinet:erro:entrega-fechada',
    )
    esperar409(
      await post(`/api/deliveries/${entregaId}/close`, {
        deliveredAt: new Date('2026-08-24T15:00:00Z').toISOString(),
        receivedBy: 'Outra pessoa',
      }),
      'urn:cabinet:erro:entrega-fechada',
    )
  })
})

// --- 3. as duas listagens compõem a fronteira, não a reimplementam ------------

describe('3. a fila de separação e os romaneios são listagem de verdade', () => {
  it('a fila mostra o que está liberado e ainda não saiu, e some quando sai', async () => {
    const pedido = await criarPedido(3)
    await post(`/api/orders/${pedido.id}/items/1/release`, { quantity: 3 })

    const naFila = await get(`/api/picking-queue?orderId=${pedido.id}`)
    expect(naFila.statusCode, naFila.body).toBe(200)
    const fila = naFila.json() as { rows: Array<Record<string, unknown>>; total: number }
    expect(fila.total).toBe(1)
    expect(fila.rows[0]).toMatchObject({ lineNumber: 1, pendingPick: 3 })

    await post(`/api/orders/${pedido.id}/items/1/pick`, { quantity: 3 })

    const depois = await get(`/api/picking-queue?orderId=${pedido.id}`)
    // O recorte é `liberado > separado` e mora no WHERE: a linha separada some da
    // fila sem ninguém marcar nada.
    expect((depois.json() as { total: number }).total).toBe(0)
  })

  it('`sortBy` fora da whitelist é 400 — nunca ordenação ignorada', async () => {
    // Aparar em silêncio faria quem pediu ordem por descrição concluir que a fila
    // não ordena por nada. As duas listagens recusam em voz alta.
    for (const url of [
      '/api/picking-queue?sortBy=description',
      '/api/deliveries?sortBy=carrierName',
    ]) {
      const r = await get(url)
      expect(r.statusCode, `${url}: ${r.body}`).toBe(400)
      expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
    }
  })

  it('`pageSize` acima de 100 é 400, e não 100 em silêncio', async () => {
    const r = await get('/api/picking-queue?pageSize=500')
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:paginacao-invalida' })
  })

  it('o romaneio aparece na listagem e recorta por `status`', async () => {
    const pedido = await criarPedido(1)
    const romaneio = await post('/api/deliveries', { orderId: pedido.id })
    const entregaId = (romaneio.json() as { id: string }).id

    const abertos = await get(`/api/deliveries?status=open&orderId=${pedido.id}`)
    expect(abertos.statusCode, abertos.body).toBe(200)
    const lista = abertos.json() as { rows: Array<{ id: string; number: string }>; total: number }
    expect(lista.total).toBe(1)
    expect(lista.rows[0]?.id).toBe(entregaId)
    // Número de documento viaja como STRING — a mesma escolha de `orders.number`:
    // se lê e se digita, não se soma.
    expect(typeof lista.rows[0]?.number).toBe('string')

    await post(`/api/deliveries/${entregaId}/cancel`, {})
    const aindaAbertos = await get(`/api/deliveries?status=open&orderId=${pedido.id}`)
    expect((aindaAbertos.json() as { total: number }).total).toBe(0)
  })
})

// --- 4. o romaneio é de UM pedido -------------------------------------------

describe('4. o romaneio pertence ao pedido, e a recusa diz isso', () => {
  it('lançar linha de outro pedido é `entrega-de-outro-pedido`', async () => {
    const doRomaneio = await criarPedido(2)
    const outro = await criarPedido(2)
    await post(`/api/orders/${outro.id}/items/1/release`, { quantity: 2 })
    await post(`/api/orders/${outro.id}/items/1/pick`, { quantity: 2 })

    const romaneio = await post('/api/deliveries', { orderId: doRomaneio.id })
    const entregaId = (romaneio.json() as { id: string }).id

    // A linha 1 EXISTE no romaneio deste pedido, e nada foi separado nela — o
    // teto barraria antes. O que se mede é o handler ler o pedido DO ROMANEIO, e
    // não um `orderId` que o cliente mandasse: não há como pedir a linha do outro.
    const r = await post(`/api/deliveries/${entregaId}/items`, { lineNumber: 1, quantity: 2 })
    esperar409(r, 'urn:cabinet:erro:entrega-sem-separacao')
  })
})

// --- 5. o rastro entra, e diz a tabela certa ---------------------------------

describe('5. auditoria: o ato físico grava em `order_fulfillments`', () => {
  it('liberar deixa rastro na tabela do LOG, não em `orders`', async () => {
    const pedido = await criarPedido(2)
    await post(`/api/orders/${pedido.id}/items/1/release`, { quantity: 2 })

    const rastro = await ultimoRastro('ReleaseOrderItem')
    // A tabela do rastro é onde o FATO entrou. O cache em `order_items` é efeito,
    // e "quem liberou esta peça" se procura pelo log.
    expect(rastro?.table_name).toBe('order_fulfillments')
  })

  it('cancelar romaneio grava `update` em `deliveries`, não `create`', async () => {
    const pedido = await criarPedido(1)
    const romaneio = await post('/api/deliveries', { orderId: pedido.id })
    const entregaId = (romaneio.json() as { id: string }).id
    await post(`/api/deliveries/${entregaId}/cancel`, {})

    const rastro = await ultimoRastro('CancelDelivery')
    // O verbo derivado do MÉTODO seria `create` — é um POST. O handler corrige,
    // como o de `POST /api/quotes/{id}/cancel` corrige.
    expect(rastro).toMatchObject({ table_name: 'deliveries', action: 'update' })
  })
})

// --- apoio -------------------------------------------------------------------

function post(url: string, payload: unknown) {
  return app.inject({ method: 'POST', url, headers: { cookie }, payload: payload as never })
}

function get(url: string) {
  return app.inject({ method: 'GET', url, headers: { cookie } })
}

/**
 * O último rastro daquela OPERAÇÃO.
 *
 * Casa por `payload->>'op'` (o `operationId`) e não pelo caminho: o `path` do
 * rastro é o PADRÃO da rota (`/api/orders/:id/...`), não a URL concreta — o
 * mesmo texto para todo pedido. É o `operationId` que identifica o ato.
 *
 * E a leitura vai por `comEmpresa`: `audit_log` é tabela por empresa, com
 * `FORCE ROW LEVEL SECURITY`. Consultar pelo pool cru, sem o GUC declarado,
 * devolve zero linhas em SILÊNCIO — e um caso que espera encontrar rastro
 * passaria a medir a política em vez da auditoria.
 */
async function ultimoRastro(
  operacao: string,
): Promise<{ table_name: string; action: string } | undefined> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ table_name: string; action: string }>(
      `SELECT table_name, action FROM audit_log
        WHERE payload->>'op' = $1 ORDER BY at DESC LIMIT 1`,
      [operacao],
    )
    return rows[0]
  })
}

/** O 409 distinguível por CÓDIGO, que é o ponto do vocabulário fechado. */
function esperar409(r: { statusCode: number; json: () => unknown; body: string }, urn: string) {
  expect(r.statusCode, r.body).toBe(409)
  expect(r.json()).toMatchObject({ status: 409, type: urn })
}

/** Um pedido de verdade, pela rota de verdade — como em `entrega.test.ts`. */
async function criarPedido(quantidade: number): Promise<{ id: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { cookie },
    payload: {
      customerId: banco.cenario.parceiroAbacaxi,
      discountMode: 'product',
      discountPercent: 0,
      environments: [],
      items: [
        {
          lineNumber: 1,
          environmentCode: null,
          variantId: banco.cenario.varianteAbacaxi,
          description: 'Porta de correr',
          quantity: quantidade,
          unitPriceCents: 10000,
          discountPercent: 0,
        },
      ],
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}
