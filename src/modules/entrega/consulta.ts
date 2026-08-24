/**
 * As LISTAGENS do bloco físico: a fila de separação e os romaneios.
 *
 * As duas COMPÕEM `src/core/listagem/` e não reimplementam página, teto, `sortBy`
 * nem `q` — fronteira em duas cópias vira duas fronteiras, e o dia em que uma
 * recusar `pageSize: 500` e a outra aparar em silêncio, o defeito aparece como
 * lista curta demais numa tela só.
 *
 * **Nada aqui escreve `WHERE tenant_id`.** Quem recorta é a política do Postgres
 * sobre a empresa que a borda declarou na transação. O `WHERE` daqui é sobre o
 * DOCUMENTO e sobre o que o operador pediu.
 *
 * ## Por que a fila não reusa `filaDeSeparacao` de `situacao.ts`
 *
 * Aquela função é a fila INTEIRA, com limite fixo e ordem fixa — a que a bateria
 * exercita e que o painel usa. Esta pagina, ordena pelo que o contrato publica e
 * conta o total, e as duas coisas mudam o SQL: `count(*) OVER ()` e `ORDER BY`
 * vindo de whitelist não cabem numa assinatura que só recebe `limite`. Elas
 * respondem à MESMA pergunta com contratos diferentes, e o recorte
 * (`quantity_released > quantity_picked` e pedido ativo) é o mesmo nas duas —
 * está escrito aqui e lá, e é a única duplicação que este arquivo aceita, porque
 * é a definição do que "estar na fila" significa.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'

// --- a FILA DE SEPARAÇÃO ---------------------------------------------------

/**
 * A whitelist que o contrato PUBLICA para `/api/picking-queue`, palavra por
 * palavra: `scheduledDeliveryAt`, `orderNumber`, `customerName`, `pendingPick`.
 *
 * **`description` fica de fora, e o motivo está no contrato:** ordenar a fila do
 * galpão por nome de peça embaralha as linhas do mesmo pedido, que é justamente
 * o agrupamento que quem separa usa para não fazer duas viagens.
 *
 * `scheduledDeliveryAt` é a data JÁ herdada do ambiente, e por isso a coluna é
 * o `coalesce` e não `oi.scheduled_delivery_at`: ordenar pela coluna crua poria
 * o item que herda a data da cozinha no fim da fila, como se não tivesse prazo.
 */
export const CAMPOS_DA_FILA: MapaDeCampos = {
  scheduledDeliveryAt: {
    coluna: 'coalesce(oi.scheduled_delivery_at, oe.scheduled_delivery_at)',
    variante: 'date',
  },
  orderNumber: { coluna: 'o.number', variante: 'number' },
  customerName: { coluna: 'o.customer_name', variante: 'text' },
  pendingPick: { coluna: '(oi.quantity_released - oi.quantity_picked)', variante: 'number' },
}

const DE_FILA = `FROM order_items oi
   JOIN orders o ON o.id = oi.order_id
   LEFT JOIN order_environments oe
     ON oe.order_id = oi.order_id AND oe.code = oi.environment_code`

/**
 * O RECORTE que define a fila, e ele mora no `WHERE`.
 *
 * A fila de uma loja com dois anos de pedidos é uma varredura de todas as linhas
 * já vendidas se a conta subir para a aplicação — e a conta é subtração de duas
 * colunas, exatamente o tipo de coisa que parece barato fazer em memória.
 */
const FILA_ABERTA = `o.status = 'active' AND oi.quantity_released > oi.quantity_picked`

export type LinhaDaFila = {
  order_id: string
  order_number: string
  customer_name: string
  line_number: number
  description: string
  environment_name: string | null
  pending_pick: string
  scheduled_delivery_at: string | null
}

export function recorteDaFila(pedido: PedidoDeLista, orderId?: string): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_FILA,
    // O contrato NÃO publica `filters` nesta listagem, e a ausência é
    // declarada: filtro que chegasse seria 400 em voz alta, em vez de recortar
    // por campo que a tela não sabe que existe.
    buscaEm: ['o.number::text', 'o.customer_name', 'oi.description'],
    ordemPadrao: 'scheduledDeliveryAt',
    fixas: (p) => {
      const condicoes = [FILA_ABERTA]
      if (orderId !== undefined) condicoes.push(`oi.order_id = ${p.proximo(orderId)}`)
      return condicoes
    },
  })
}

export async function listarFila(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaFila[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaFila & { total: string }>(
    `SELECT count(*) OVER () AS total,
            oi.order_id,
            o.number AS order_number,
            o.customer_name,
            oi.line_number,
            oi.description,
            oe.name AS environment_name,
            (oi.quantity_released - oi.quantity_picked) AS pending_pick,
            coalesce(oi.scheduled_delivery_at, oe.scheduled_delivery_at) AS scheduled_delivery_at
       ${DE_FILA}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

// --- os ROMANEIOS ----------------------------------------------------------

/**
 * A whitelist de `/api/deliveries`: `number`, `scheduledFor`, `deliveredAt`,
 * `status`.
 *
 * `customerName` e `carrierName` ficam de fora pelo motivo de sempre — o
 * primeiro é eco de `orders` por junção, o segundo é nome congelado na própria
 * linha, e ordenar por texto congelado põe o romaneio da transportadora
 * renomeada num lugar que a lista de hoje não explica.
 */
export const CAMPOS_DA_ENTREGA: MapaDeCampos = {
  number: { coluna: 'd.number', variante: 'number' },
  scheduledFor: { coluna: 'd.scheduled_for', variante: 'date' },
  deliveredAt: { coluna: 'd.delivered_at', variante: 'date' },
  status: {
    coluna: 'd.status',
    variante: 'text',
    valores: ['open', 'closed', 'cancelled'],
  },
}

const DE_ENTREGA = `FROM deliveries d JOIN orders o ON o.id = d.order_id`

export type LinhaDaEntrega = {
  id: string
  number: string
  order_id: string
  order_number: string
  customer_name: string
  status: string
  scheduled_for: string | null
  delivered_at: string | null
  carrier_id: string | null
  carrier_name: string | null
  received_by: string | null
  received_document: string | null
  signature_ref: string | null
  closed_at: string | null
  notes: string | null
}

const COLUNAS_DA_ENTREGA = `d.id, d.number, d.order_id, o.number AS order_number,
       o.customer_name, d.status, d.scheduled_for, d.delivered_at,
       d.carrier_id, d.carrier_name, d.received_by, d.received_document,
       d.signature_ref, d.closed_at, d.notes`

export function recorteDeEntregas(
  pedido: PedidoDeLista,
  filtros: { status?: string; orderId?: string },
): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_ENTREGA,
    buscaEm: ['d.number::text', 'o.number::text', 'o.customer_name', 'd.carrier_name'],
    // Número DESC: o romaneio de hoje é o que a expedição abre, e a ordem
    // crescente enterraria os abertos sob dois anos de fechados.
    ordemPadrao: 'number',
    fixas: (p) => {
      const condicoes: string[] = []
      if (filtros.status !== undefined) condicoes.push(`d.status = ${p.proximo(filtros.status)}`)
      if (filtros.orderId !== undefined) {
        condicoes.push(`d.order_id = ${p.proximo(filtros.orderId)}`)
      }
      return condicoes
    },
  })
}

export async function listarEntregas(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaEntrega[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaEntrega & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS_DA_ENTREGA}
       ${DE_ENTREGA}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/** `undefined` = romaneio que a empresa declarada não tem. */
export async function entregaPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDaEntrega | undefined> {
  const { rows } = await cliente.query<LinhaDaEntrega>(
    `SELECT ${COLUNAS_DA_ENTREGA} ${DE_ENTREGA} WHERE d.id = $1`,
    [id],
  )
  return rows[0]
}

export type LinhaDoRomaneio = {
  line_number: number
  description: string
  environment_name: string | null
  quantity: string
  occurred_at: string
  notes: string | null
}

/**
 * O CONTEÚDO do romaneio — e ele sai do log, não de uma tabela própria.
 *
 * Não existe `delivery_items` (diverge do `ShipmentItem` do OFBiz): o que saiu
 * numa viagem SÃO os fatos `deliver` que apontam para ela. Uma segunda lista
 * teria de ser mantida igual à primeira, e o dia em que divergissem ninguém
 * saberia qual das duas o cliente assinou.
 *
 * A ordem é a do LANÇAMENTO e não a do pedido: o romaneio é o papel que foi
 * conferido item a item, na ordem em que a peça entrou no caminhão.
 */
export async function itensDoRomaneio(
  cliente: PoolClient,
  entregaId: string,
): Promise<LinhaDoRomaneio[]> {
  const { rows } = await cliente.query<LinhaDoRomaneio>(
    `SELECT f.line_number,
            oi.description,
            oe.name AS environment_name,
            f.quantity,
            f.occurred_at,
            f.notes
       FROM order_fulfillments f
       JOIN order_items oi
         ON oi.order_id = f.order_id AND oi.line_number = f.line_number
       LEFT JOIN order_environments oe
         ON oe.order_id = oi.order_id AND oe.code = oi.environment_code
      WHERE f.delivery_id = $1 AND f.kind = 'deliver'
      ORDER BY f.occurred_at ASC, f.line_number ASC`,
    [entregaId],
  )
  return rows
}
