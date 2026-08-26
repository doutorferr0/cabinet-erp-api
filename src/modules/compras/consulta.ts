/**
 * O SQL de leitura do módulo de compras — os dois documentos e as duas
 * consultas.
 *
 * Nenhuma consulta aqui escreve `WHERE tenant_id`: as quatro tabelas estão sob
 * `FORCE ROW LEVEL SECURITY`, e quem recorta é a política, sobre a empresa que a
 * borda declarou na transação deste request.
 *
 * **Datas saem como `::text`.** O contrato declara `format: date` — dia sem hora
 * —, e o driver devolveria `Date`, que o serializador transformaria em
 * `2026-08-19T00:00:00.000Z`. Uma ordem emitida dia 19 apareceria como 18 para
 * quem lê em fuso negativo.
 *
 * **`numeric` chega do `pg` em string** e vira `Number` aqui: o contrato declara
 * `quantity` como `number`. Dinheiro é `bigint` no banco e também chega string;
 * vira `Number` pelo mesmo motivo, e a conta que o produz é feita em inteiro —
 * nunca em float.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'
import type { Parametros } from '../../core/listagem/parametros.ts'

// ============================================================================
// O PEDIDO DE COMPRA
// ============================================================================

/**
 * A whitelist que o contrato PUBLICA para `ListPurchaseRequests`, palavra por
 * palavra: "`number`, `issuedAt`, `status`, `itemCount`".
 *
 * `orderNumber` fica de fora, e o contrato diz por quê: é ECOADO do pedido de
 * venda, e ordenar por coluna de outra tabela num recurso paginado transforma
 * listagem em junção obrigatória. Quem procura pelo pedido de venda usa `q`.
 *
 * `itemCount` ordena por uma expressão AGREGADA, não por coluna — ver
 * `ITENS_DO_PEDIDO`. É a única da lista que não é coluna física, e é o contrato
 * quem a pede.
 */
export const CAMPOS_DO_PEDIDO: MapaDeCampos = {
  number: { coluna: 'r.number', variante: 'text' },
  issuedAt: { coluna: 'r.issued_at', variante: 'date' },
  status: {
    coluna: 'r.status',
    variante: 'text',
    valores: ['open', 'partially_ordered', 'ordered', 'cancelled'],
  },
  itemCount: { coluna: 'contagem.total', variante: 'number' },
}

/**
 * Onde o `q` procura no pedido: o número dele, o número do pedido de VENDA de
 * origem e o nome do cliente.
 *
 * Os dois últimos existem porque o contrato os tirou do `sortBy` mandando quem
 * procura pelo pedido de venda usar `q` — uma busca que não alcançasse o que a
 * ordenação recusou deixaria o campo inalcançável pelos dois caminhos.
 */
const BUSCA_NO_PEDIDO = ['r.number', 'venda.number', 'venda.customer_name'] as const

/**
 * A contagem de linhas do pedido, como junção lateral e não subconsulta
 * correlacionada no `SELECT`.
 *
 * Correlacionada no `SELECT` ela não poderia ser ordenada sem repetir a
 * expressão inteira no `ORDER BY` — e `itemCount` está na whitelist de `sortBy`.
 * Como junção, a coluna tem nome e a ordenação a alcança pelo nome.
 */
const ITENS_DO_PEDIDO = `LEFT JOIN LATERAL (
         SELECT count(*)::int AS total
           FROM purchase_request_items i
          WHERE i.purchase_request_id = r.id
       ) contagem ON true`

const DE_PEDIDO = `FROM purchase_requests r
       LEFT JOIN orders venda ON venda.tenant_id = r.tenant_id AND venda.id = r.order_id
       ${ITENS_DO_PEDIDO}`

const COLUNAS_DO_PEDIDO = `r.id, r.number, r.status,
       r.issued_at::text AS issued_at,
       r.order_id, venda.number AS order_number,
       venda.customer_id, venda.customer_name,
       contagem.total AS item_count,
       r.notes`

export type LinhaDoPedido = {
  id: string
  number: string
  status: string
  issued_at: string
  order_id: string | null
  order_number: string | null
  customer_id: string | null
  customer_name: string | null
  item_count: number
  notes: string | null
}

export type LinhaDoItemDoPedido = {
  purchase_request_id: string
  line_number: number
  variant_id: string | null
  description: string
  finish: string | null
  size: string | null
  unit: string | null
  quantity: string
  destination: string
  supplier_id: string
  supplier_name: string
  source_order_item_line: number | null
  purchase_order_id: string | null
  purchase_order_number: string | null
  status: string
  notes: string | null
}

/**
 * As linhas de N pedidos de uma vez.
 *
 * `= ANY($1)` e não uma consulta por pedido: a listagem traz `items` de toda a
 * página (decisão do contrato), e N+1 consultas numa página de 50 é o que faz a
 * tela de compras abrir devagar sem que nada apareça errado.
 *
 * **`purchaseOrderId` é DERIVADO** — a linha do pedido não guarda a ordem que a
 * levou. Quem sabe é `purchase_order_items`, pelo par (pedido, linha), e só
 * enquanto a reserva vale: `released_at IS NULL`. Sem esse recorte, a linha
 * devolvida por uma ordem cancelada continuaria mostrando o número dela, e o
 * comprador veria como comprada uma peça que voltou para a fila.
 */
export async function itensDosPedidos(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<LinhaDoItemDoPedido[]> {
  if (ids.length === 0) return []
  const { rows } = await cliente.query<LinhaDoItemDoPedido>(
    `SELECT i.purchase_request_id, i.line_number, i.variant_id, i.description,
            i.finish, i.size, i.unit, i.quantity, i.destination,
            i.supplier_id, forn.legal_name AS supplier_name,
            i.source_order_item_line, i.status, i.notes,
            oi.purchase_order_id, o.number AS purchase_order_number
       FROM purchase_request_items i
       JOIN partners forn ON forn.id = i.supplier_id
       LEFT JOIN purchase_order_items oi
              ON oi.tenant_id = i.tenant_id
             AND oi.source_request_id = i.purchase_request_id
             AND oi.source_line_number = i.line_number
             AND oi.released_at IS NULL
       LEFT JOIN purchase_orders o
              ON o.tenant_id = oi.tenant_id AND o.id = oi.purchase_order_id
      WHERE i.purchase_request_id = ANY($1)
      ORDER BY i.purchase_request_id, i.line_number`,
    [ids],
  )
  return rows
}

/**
 * `status`, `supplierId` e `onlyOpenItems` são parâmetros PRÓPRIOS do contrato,
 * não `filters` — esta família não publica filtro estruturado.
 *
 * Os dois últimos recortam por LINHA e o resultado é o CABEÇALHO, então são
 * `EXISTS` e não junção: junção multiplicaria o pedido pelo número de linhas que
 * casassem, e `total` passaria a contar linhas em vez de pedidos.
 */
export type RecorteDoPedido = PedidoDeLista & {
  status?: string
  supplierId?: string
  onlyOpenItems?: boolean
}

export function recortarPedidos(pedido: RecorteDoPedido): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DO_PEDIDO,
    buscaEm: BUSCA_NO_PEDIDO,
    ordemPadrao: 'issuedAt',
    fixas: (p: Parametros) => {
      const condicoes: string[] = []
      if (pedido.status !== undefined) {
        condicoes.push(`r.status = ${p.proximo(pedido.status)}`)
      }
      if (pedido.supplierId !== undefined) {
        condicoes.push(`EXISTS (SELECT 1 FROM purchase_request_items i
                                 WHERE i.purchase_request_id = r.id
                                   AND i.supplier_id = ${p.proximo(pedido.supplierId)})`)
      }
      if (pedido.onlyOpenItems === true) {
        condicoes.push(`EXISTS (SELECT 1 FROM purchase_request_items i
                                 WHERE i.purchase_request_id = r.id
                                   AND i.status = 'open')`)
      }
      return condicoes
    },
  })
}

export async function listarPedidos(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDoPedido[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDoPedido & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS_DO_PEDIDO}
       ${DE_PEDIDO}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/** `undefined` = não existe NESTA empresa. Documento de outra empresa não é visível. */
export async function pedidoPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDoPedido | undefined> {
  const { rows } = await cliente.query<LinhaDoPedido>(
    `SELECT ${COLUNAS_DO_PEDIDO} ${DE_PEDIDO} WHERE r.id = $1`,
    [id],
  )
  return rows[0]
}

export function pedidoParaDto(
  cabecalho: LinhaDoPedido,
  itens: readonly LinhaDoItemDoPedido[],
): Record<string, unknown> {
  return {
    id: cabecalho.id,
    number: cabecalho.number,
    status: cabecalho.status,
    issuedAt: cabecalho.issued_at,
    orderId: cabecalho.order_id,
    orderNumber: cabecalho.order_number,
    customerId: cabecalho.customer_id,
    customerName: cabecalho.customer_name,
    itemCount: cabecalho.item_count,
    notes: cabecalho.notes,
    items: itens.map(itemDoPedidoParaDto),
  }
}

function itemDoPedidoParaDto(linha: LinhaDoItemDoPedido): Record<string, unknown> {
  return {
    lineNumber: linha.line_number,
    variantId: linha.variant_id,
    description: linha.description,
    finish: linha.finish,
    size: linha.size,
    unit: linha.unit,
    quantity: Number(linha.quantity),
    destination: linha.destination,
    supplierId: linha.supplier_id,
    supplierName: linha.supplier_name,
    sourceOrderItemLine: linha.source_order_item_line,
    purchaseOrderId: linha.purchase_order_id,
    purchaseOrderNumber: linha.purchase_order_number,
    status: linha.status,
    notes: linha.notes,
  }
}

// ============================================================================
// A ORDEM DE COMPRA
// ============================================================================

/**
 * A whitelist do contrato para `ListPurchaseOrders`: "`number`, `orderedAt`,
 * `sentAt`, `expectedAt`, `status`, `totalCents`".
 *
 * `supplierName` fica de fora por ser eco de outra tabela. `rescheduledAt`
 * também, e por motivo próprio, escrito no contrato: ele é nulo na maioria das
 * linhas, e ordenar por coluna majoritariamente nula agrupa o irrelevante numa
 * ponta e parece defeito.
 */
export const CAMPOS_DA_ORDEM: MapaDeCampos = {
  number: { coluna: 'o.number', variante: 'text' },
  orderedAt: { coluna: 'o.ordered_at', variante: 'date' },
  sentAt: { coluna: 'o.sent_at', variante: 'date' },
  expectedAt: { coluna: 'o.expected_at', variante: 'date' },
  status: { coluna: 'o.status', variante: 'text', valores: ['draft', 'sent', 'cancelled'] },
  totalCents: { coluna: 'o.total_cents', variante: 'number' },
}

const BUSCA_NA_ORDEM = ['o.number', 'forn.legal_name'] as const

const DE_ORDEM = `FROM purchase_orders o
       JOIN partners forn ON forn.id = o.supplier_id
       JOIN tenants compradora ON compradora.id = o.buying_tenant_id
       LEFT JOIN partners      transp ON transp.id = o.carrier_id
       LEFT JOIN payment_terms cond   ON cond.tenant_id = o.tenant_id
                                     AND cond.id = o.payment_term_id`

const COLUNAS_DA_ORDEM = `o.id, o.number, o.status,
       o.supplier_id, forn.legal_name AS supplier_name,
       o.buying_tenant_id, compradora.name AS buying_tenant_name,
       o.ordered_at::text     AS ordered_at,
       o.sent_at::text        AS sent_at,
       o.expected_at::text    AS expected_at,
       o.rescheduled_at::text AS rescheduled_at,
       o.reschedule_reason,
       o.minimum_billing_cents,
       o.carrier_id, transp.legal_name AS carrier_name,
       o.payment_term_id, cond.name AS payment_term_name,
       o.discount_percent, o.surcharge_cents,
       o.subtotal_cents, o.total_cents, o.notes`

export type LinhaDaOrdem = {
  id: string
  number: string
  status: string
  supplier_id: string
  supplier_name: string
  buying_tenant_id: string
  buying_tenant_name: string
  ordered_at: string
  sent_at: string | null
  expected_at: string | null
  rescheduled_at: string | null
  reschedule_reason: string | null
  minimum_billing_cents: string | null
  carrier_id: string | null
  carrier_name: string | null
  payment_term_id: string | null
  payment_term_name: string | null
  discount_percent: number
  surcharge_cents: string
  subtotal_cents: string
  total_cents: string
  notes: string | null
}

export type LinhaDoItemDaOrdem = {
  purchase_order_id: string
  line_number: number
  source_request_id: string
  source_request_number: string
  source_line_number: number
  variant_id: string | null
  description: string
  finish: string | null
  size: string | null
  unit: string | null
  quantity: string
  unit_cost_cents: string
  total_cents: string
  destination: string
  product_group_id: string | null
  product_group_name: string | null
}

export async function itensDasOrdens(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<LinhaDoItemDaOrdem[]> {
  if (ids.length === 0) return []
  const { rows } = await cliente.query<LinhaDoItemDaOrdem>(
    `SELECT i.purchase_order_id, i.line_number,
            i.source_request_id, origem.number AS source_request_number,
            i.source_line_number,
            i.variant_id, i.description, i.finish, i.size, i.unit,
            i.quantity, i.unit_cost_cents, i.total_cents, i.destination,
            i.product_group_id, grupo.name AS product_group_name
       FROM purchase_order_items i
       JOIN purchase_requests origem
             ON origem.tenant_id = i.tenant_id AND origem.id = i.source_request_id
       LEFT JOIN catalog_lookups grupo ON grupo.id = i.product_group_id
      WHERE i.purchase_order_id = ANY($1)
      ORDER BY i.purchase_order_id, i.line_number`,
    [ids],
  )
  return rows
}

export type RecorteDaOrdem = PedidoDeLista & { status?: string; supplierId?: string }

export function recortarOrdens(pedido: RecorteDaOrdem): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_ORDEM,
    buscaEm: BUSCA_NA_ORDEM,
    ordemPadrao: 'orderedAt',
    fixas: (p: Parametros) => {
      const condicoes: string[] = []
      if (pedido.status !== undefined) condicoes.push(`o.status = ${p.proximo(pedido.status)}`)
      if (pedido.supplierId !== undefined) {
        condicoes.push(`o.supplier_id = ${p.proximo(pedido.supplierId)}`)
      }
      return condicoes
    },
  })
}

export async function listarOrdens(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaOrdem[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaOrdem & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS_DA_ORDEM}
       ${DE_ORDEM}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export async function ordemPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDaOrdem | undefined> {
  const { rows } = await cliente.query<LinhaDaOrdem>(
    `SELECT ${COLUNAS_DA_ORDEM} ${DE_ORDEM} WHERE o.id = $1`,
    [id],
  )
  return rows[0]
}

export function ordemParaDto(
  cabecalho: LinhaDaOrdem,
  itens: readonly LinhaDoItemDaOrdem[],
): Record<string, unknown> {
  return {
    id: cabecalho.id,
    number: cabecalho.number,
    status: cabecalho.status,
    supplierId: cabecalho.supplier_id,
    supplierName: cabecalho.supplier_name,
    buyingTenantId: cabecalho.buying_tenant_id,
    buyingTenantName: cabecalho.buying_tenant_name,
    orderedAt: cabecalho.ordered_at,
    sentAt: cabecalho.sent_at,
    expectedAt: cabecalho.expected_at,
    rescheduledAt: cabecalho.rescheduled_at,
    rescheduleReason: cabecalho.reschedule_reason,
    minimumBillingCents:
      cabecalho.minimum_billing_cents === null ? null : Number(cabecalho.minimum_billing_cents),
    carrierId: cabecalho.carrier_id,
    carrierName: cabecalho.carrier_name,
    paymentTermId: cabecalho.payment_term_id,
    paymentTermName: cabecalho.payment_term_name,
    discountPercent: cabecalho.discount_percent,
    surchargeCents: Number(cabecalho.surcharge_cents),
    subtotalCents: Number(cabecalho.subtotal_cents),
    totalCents: Number(cabecalho.total_cents),
    notes: cabecalho.notes,
    items: itens.map(itemDaOrdemParaDto),
  }
}

function itemDaOrdemParaDto(linha: LinhaDoItemDaOrdem): Record<string, unknown> {
  return {
    lineNumber: linha.line_number,
    sourceRequestId: linha.source_request_id,
    sourceRequestNumber: linha.source_request_number,
    sourceLineNumber: linha.source_line_number,
    variantId: linha.variant_id,
    description: linha.description,
    finish: linha.finish,
    size: linha.size,
    unit: linha.unit,
    quantity: Number(linha.quantity),
    // `quantityReceived` chegou OBRIGATÓRIO pelo `sync:contract` da fase C do
    // G10 (api#163) e derrubava `POST /api/purchase-orders` com 500 — campo novo
    // obrigatório mata a rota velha, e esta é a segunda desta PR (a outra foi
    // `/health`).
    //
    // **É ZERO por ARITMÉTICA, não por marcador de pendência**, e a diferença
    // importa. O contrato define o campo como *"a soma dos recebimentos LANÇADOS
    // que a apontam (`GoodsReceiptItemDto.purchaseOrderId` + `purchaseOrderLine`)"*.
    // Medido nesta base: `goods_receipts` e `goods_receipt_items` EXISTEM, mas
    // **nenhuma das duas tem coluna de ordem de compra** — o par que o contrato
    // nomeia não tem nada por baixo. E as seis operações de recebimento
    // respondem 501, nomeadas em `AINDA_SEM_HANDLER`: não há como lançar um
    // recebimento. Somar sobre um conjunto vazio dá zero, e é o que sai.
    //
    // Quem ligar o recebimento troca esta linha por um `SUM` — e a hora de
    // notar é essa, não a de uma tela mostrando "0 recebido" para uma ordem que
    // chegou inteira. Dono: o trilho de recebimento (`web#343`).
    quantityReceived: 0,
    unitCostCents: Number(linha.unit_cost_cents),
    totalCents: Number(linha.total_cents),
    destination: linha.destination,
    productGroupId: linha.product_group_id,
    productGroupName: linha.product_group_name,
  }
}

// ============================================================================
// PREVISÃO DE CHEGADA
// ============================================================================

/**
 * A DATA VÁLIDA da ordem: a reagendada quando existe, a prometida quando não.
 *
 * Expressão repetida em três lugares (whitelist, recorte e coluna), e por isso
 * mora numa constante: escrita três vezes, ela diverge no dia em que alguém
 * ajustar uma. `COALESCE` e não `CASE` porque é exatamente o que a operação é —
 * "a primeira que não for nula".
 */
const DATA_VALIDA = 'COALESCE(o.rescheduled_at, o.expected_at)'

/**
 * Dias de ATRASO contra a data válida, e `null` quando ela ainda não venceu.
 *
 * Calculado no servidor porque "hoje" na tela é o relógio do navegador, e num
 * ERP multiusuário isso já basta para duas pessoas verem atrasos diferentes.
 *
 * `current_date` e não `now()`: a comparação é de DIA, e `now()` faria a mesma
 * ordem aparecer com um dia a mais de atraso conforme a hora da consulta.
 */
const DIAS_DE_ATRASO = `CASE WHEN ${DATA_VALIDA} IS NOT NULL AND ${DATA_VALIDA} < current_date
              THEN (current_date - ${DATA_VALIDA})::int END`

/**
 * A whitelist do contrato: "`expectedAt`, `sentAt`, `purchaseOrderNumber`,
 * `daysLate`". O padrão é `expectedAt` crescente — a tela abre no que chega
 * primeiro.
 */
export const CAMPOS_DA_PREVISAO: MapaDeCampos = {
  expectedAt: { coluna: DATA_VALIDA, variante: 'date' },
  sentAt: { coluna: 'o.sent_at', variante: 'date' },
  purchaseOrderNumber: { coluna: 'o.number', variante: 'text' },
  daysLate: { coluna: DIAS_DE_ATRASO, variante: 'number' },
}

const BUSCA_NA_PREVISAO = [
  'o.number',
  'forn.legal_name',
  'i.description',
  'venda.customer_name',
] as const

/**
 * **Só item de ordem ENVIADA entra**, e o contrato diz por quê: ordem em `draft`
 * é intenção do comprador, e mostrá-la como peça a caminho é o que faz o
 * vendedor prometer data ao cliente com base numa ordem que ninguém mandou.
 * `cancelled` sai pela mesma porta — `status = 'sent'` já exclui as duas.
 *
 * O cliente vem por TRÊS saltos, e é a razão de a linha do pedido carregar
 * `source_order_id` desde a `0057`: item da ordem → linha do pedido de compra →
 * linha do pedido de venda → cabeçalho da venda. Sem a coluna, o último salto
 * dependeria do `order_id` do CABEÇALHO do pedido de compra, que é nullable — e
 * a peça `sale` de um pedido de reposição apareceria prometida a ninguém.
 */
const DE_PREVISAO = `FROM purchase_order_items i
       JOIN purchase_orders o
             ON o.tenant_id = i.tenant_id AND o.id = i.purchase_order_id
            AND o.status = 'sent'
       JOIN partners forn ON forn.id = o.supplier_id
       JOIN purchase_request_items origem
             ON origem.tenant_id = i.tenant_id
            AND origem.purchase_request_id = i.source_request_id
            AND origem.line_number = i.source_line_number
       LEFT JOIN orders venda
             ON venda.tenant_id = origem.tenant_id AND venda.id = origem.source_order_id`

export type RecorteDaPrevisao = PedidoDeLista & {
  supplierId?: string
  customerId?: string
  destination?: string
  lateOnly?: boolean
  from?: string
  to?: string
}

export function recortarPrevisao(pedido: RecorteDaPrevisao): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_PREVISAO,
    buscaEm: BUSCA_NA_PREVISAO,
    ordemPadrao: 'expectedAt',
    fixas: (p: Parametros) => {
      const condicoes: string[] = []
      if (pedido.supplierId !== undefined) {
        condicoes.push(`o.supplier_id = ${p.proximo(pedido.supplierId)}`)
      }
      // Recorta os itens `sale`: linha de reposição não tem cliente e some deste
      // recorte, que é o comportamento certo (contrato).
      if (pedido.customerId !== undefined) {
        condicoes.push(`venda.customer_id = ${p.proximo(pedido.customerId)}`)
      }
      if (pedido.destination !== undefined) {
        condicoes.push(`i.destination = ${p.proximo(pedido.destination)}`)
      }
      if (pedido.lateOnly === true) {
        condicoes.push(`${DATA_VALIDA} < current_date`)
      }
      if (pedido.from !== undefined) condicoes.push(`${DATA_VALIDA} >= ${p.proximo(pedido.from)}`)
      if (pedido.to !== undefined) condicoes.push(`${DATA_VALIDA} <= ${p.proximo(pedido.to)}`)
      return condicoes
    },
  })
}

export type LinhaDaPrevisao = {
  purchase_order_id: string
  purchase_order_number: string
  supplier_id: string
  supplier_name: string
  sent_at: string | null
  expected_at: string | null
  original_expected_at: string | null
  days_late: number | null
  variant_id: string | null
  description: string
  finish: string | null
  size: string | null
  quantity: string
  destination: string
  order_id: string | null
  order_number: string | null
  customer_id: string | null
  customer_name: string | null
}

export async function listarPrevisao(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaPrevisao[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaPrevisao & { total: string }>(
    `SELECT count(*) OVER () AS total,
            i.purchase_order_id, o.number AS purchase_order_number,
            o.supplier_id, forn.legal_name AS supplier_name,
            o.sent_at::text AS sent_at,
            ${DATA_VALIDA}::text AS expected_at,
            -- A promessa ORIGINAL só aparece quando houve reagendamento: o
            -- contrato pede nulo quando expectedAt já é a original, para a tela
            -- destacar apenas a linha reagendada.
            CASE WHEN o.rescheduled_at IS NOT NULL THEN o.expected_at::text END
              AS original_expected_at,
            ${DIAS_DE_ATRASO} AS days_late,
            i.variant_id, i.description, i.finish, i.size, i.quantity, i.destination,
            origem.source_order_id AS order_id, venda.number AS order_number,
            venda.customer_id, venda.customer_name
       ${DE_PREVISAO}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export function previsaoParaDto(linha: LinhaDaPrevisao): Record<string, unknown> {
  return {
    purchaseOrderId: linha.purchase_order_id,
    purchaseOrderNumber: linha.purchase_order_number,
    supplierId: linha.supplier_id,
    supplierName: linha.supplier_name,
    sentAt: linha.sent_at,
    expectedAt: linha.expected_at,
    originalExpectedAt: linha.original_expected_at,
    daysLate: linha.days_late,
    variantId: linha.variant_id,
    description: linha.description,
    finish: linha.finish,
    size: linha.size,
    quantity: Number(linha.quantity),
    destination: linha.destination,
    orderId: linha.order_id,
    orderNumber: linha.order_number,
    customerId: linha.customer_id,
    customerName: linha.customer_name,
  }
}

// ============================================================================
// COMPRAS PARA ESTOQUE / RESERVA
// ============================================================================

/**
 * A whitelist do contrato: "`description`, `qtyOnHand`, `qtyAllocated`,
 * `qtyAvailable`, `qtyOnOrder`, `qtySuggested`". O padrão é `qtySuggested`
 * DECRESCENTE — a tela abre no que mais falta.
 *
 * **`ordemPadrao` nomeia o campo, e a direção padrão é ASC no núcleo de
 * listagem.** Para abrir no que mais falta sem depender de `sortDesc`, o handler
 * inverte o padrão — ver `recortarReposicao`. Uma coluna negada aqui
 * (`-qtySuggested`) resolveria a ordenação e quebraria o `filters`, que compara
 * o valor da mesma expressão.
 */
export const CAMPOS_DA_REPOSICAO: MapaDeCampos = {
  description: { coluna: 'v.descricao', variante: 'text' },
  qtyOnHand: { coluna: 'saldo.qty_on_hand', variante: 'number' },
  qtyAllocated: { coluna: 'saldo.qty_allocated', variante: 'number' },
  qtyAvailable: { coluna: 'saldo.qty_on_hand - saldo.qty_allocated', variante: 'number' },
  qtyOnOrder: { coluna: 'caminho.qty_on_order', variante: 'number' },
  qtySuggested: { coluna: 'sugestao.qty', variante: 'number' },
}

const BUSCA_NA_REPOSICAO = ['v.descricao'] as const

export type RecorteDaReposicao = PedidoDeLista & {
  supplierId?: string
  locationId?: string
  belowMinimumOnly?: boolean
}

export function recortarReposicao(pedido: RecorteDaReposicao): Recorte {
  // O contrato manda abrir no que MAIS falta. `sortDesc` explícito do cliente
  // manda; a inversão só vale para o padrão, e só quando ele é o padrão — quem
  // pedir `sortBy=description` recebe A→Z, não Z→A.
  const semOrdemPedida = pedido.sortBy === undefined && pedido.sortDesc === undefined
  return recortar(semOrdemPedida ? { ...pedido, sortDesc: true } : pedido, {
    campos: CAMPOS_DA_REPOSICAO,
    buscaEm: BUSCA_NA_REPOSICAO,
    ordemPadrao: 'qtySuggested',
    fixas: (p: Parametros) => {
      const condicoes: string[] = []
      if (pedido.supplierId !== undefined) {
        condicoes.push(`v.fornecedor_padrao = ${p.proximo(pedido.supplierId)}`)
      }
      if (pedido.belowMinimumOnly === true) condicoes.push('sugestao.qty > 0')
      return condicoes
    },
  })
}

export type LinhaDaReposicao = {
  variant_id: string
  description: string
  finish: string | null
  size: string | null
  qty_on_hand: string
  qty_allocated: string
  qty_available: string
  qty_on_order: string
  qty_suggested: string
  minimum_qty: string | null
  supplier_id: string | null
  supplier_name: string | null
}

/**
 * O quadro de reposição, variante a variante.
 *
 * **O universo é `product_tenant`** — as variantes que a EMPRESA ATIVA carrega,
 * com o mínimo dela. Não é `product_variants` (que é da organização e traria o
 * catálogo inteiro do grupo) nem `stock_balances` (que traria só o que já teve
 * movimento, escondendo justamente a variante zerada que mais precisa ser
 * comprada).
 *
 * **`qtyOnOrder` conta ordem ENVIADA e não desconta o já recebido, e isto é
 * dívida DECLARADA.** O contrato define o campo como "ordem enviada e ainda não
 * recebida"; o elo que permitiria descontar não existe: `goods_receipt_items`
 * (`0047`) não tem `purchase_order_id` — aquela migração escreveu, por extenso,
 * que "quando o G2 entrar, entram `purchase_order_id` e `purchase_order_line` por
 * `ADD COLUMN`". Casar recebimento com ordem por VARIANTE seria o casamento por
 * semelhança que o par tipado `(source_type, source_id)` da `0035` existe para
 * não repetir.
 *
 * **O erro que isso produz tem direção conhecida:** a peça que já entrou no
 * estoque conta duas vezes — uma em `qtyOnHand`, outra em `qtyOnOrder` —, então a
 * sugestão sai MENOR que a real e o comprador compra de menos. Fica escrito aqui
 * e no `## Para o hub` da PR; a coluna nasce no trilho que a preenche, não neste,
 * porque coluna que ninguém escreve é pior que conta declarada.
 */
export async function listarReposicao(
  cliente: PoolClient,
  recorte: Recorte,
  locationId: string | undefined,
): Promise<{ linhas: LinhaDaReposicao[]; total: number }> {
  const p = recorte.valores.length
  const deposito = `$${p + 1}`
  const limite = `$${p + 2}`
  const deslocamento = `$${p + 3}`
  const { rows } = await cliente.query<LinhaDaReposicao & { total: string }>(
    `WITH v AS (
       SELECT pt.variant_id,
              prod.description || ' ' || var.finish || ' ' || var.size AS descricao,
              prod.description AS produto,
              var.finish, var.size,
              pt.min_stock,
              (SELECT ps.supplier_id FROM product_suppliers ps
                WHERE ps.product_id = prod.id AND ps.is_default AND ps.active
                LIMIT 1) AS fornecedor_padrao
         FROM product_tenant   pt
         JOIN product_variants var  ON var.id  = pt.variant_id
         JOIN products         prod ON prod.id = var.product_id
     )
     SELECT count(*) OVER () AS total,
            v.variant_id, v.descricao AS description, v.finish, v.size,
            saldo.qty_on_hand::text   AS qty_on_hand,
            saldo.qty_allocated::text AS qty_allocated,
            (saldo.qty_on_hand - saldo.qty_allocated)::text AS qty_available,
            caminho.qty_on_order::text AS qty_on_order,
            sugestao.qty::text         AS qty_suggested,
            -- Nulo na variante sem mínimo, e não zero: o contrato distingue
            -- "não há alvo contra o qual faltar" de "o alvo é zero".
            CASE WHEN v.min_stock > 0 THEN v.min_stock::text END AS minimum_qty,
            v.fornecedor_padrao AS supplier_id,
            forn.legal_name     AS supplier_name
       FROM v
       LEFT JOIN partners forn ON forn.id = v.fornecedor_padrao
       CROSS JOIN LATERAL (
         SELECT COALESCE(sum(b.qty), 0)                AS qty_on_hand,
                COALESCE(sum(b.quantity_allocated), 0) AS qty_allocated
           FROM stock_balances b
          WHERE b.variant_id = v.variant_id
            AND (${deposito}::uuid IS NULL OR b.location_id = ${deposito}::uuid)
       ) saldo
       CROSS JOIN LATERAL (
         SELECT COALESCE(sum(i.quantity), 0) AS qty_on_order
           FROM purchase_order_items i
           JOIN purchase_orders o
                 ON o.tenant_id = i.tenant_id AND o.id = i.purchase_order_id
                AND o.status = 'sent'
          WHERE i.variant_id = v.variant_id
       ) caminho
       CROSS JOIN LATERAL (
         SELECT GREATEST(
                  v.min_stock - (saldo.qty_on_hand - saldo.qty_allocated) - caminho.qty_on_order,
                  0
                ) AS qty
       ) sugestao
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, locationId ?? null, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export function reposicaoParaDto(linha: LinhaDaReposicao): Record<string, unknown> {
  return {
    variantId: linha.variant_id,
    description: linha.description,
    finish: linha.finish,
    size: linha.size,
    qtyOnHand: Number(linha.qty_on_hand),
    qtyAllocated: Number(linha.qty_allocated),
    qtyAvailable: Number(linha.qty_available),
    qtyOnOrder: Number(linha.qty_on_order),
    qtySuggested: Number(linha.qty_suggested),
    minimumQty: linha.minimum_qty === null ? null : Number(linha.minimum_qty),
    supplierId: linha.supplier_id,
    supplierName: linha.supplier_name,
  }
}
