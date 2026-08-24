/**
 * O PEDIDO DE COMPRA — a necessidade, antes do compromisso.
 *
 * O que este arquivo guarda é a escrita: conferir o corpo, gravar o documento
 * inteiro e manter o `status` do cabeçalho coerente com o das linhas. A leitura
 * mora em `consulta.ts`; a regra de dinheiro do fornecedor, em
 * `faturamento-minimo.ts`, e ela é da ORDEM, não daqui.
 *
 * ## A invariante que este módulo existe para segurar
 *
 * `destination = 'sale'` obriga a linha a apontar para a linha do pedido de
 * VENDA que a encomendou, e `stock` proíbe. O banco já cobra isso
 * (`ck_purchase_request_items_destino_e_origem`, apertada pela `0057` para
 * conferir também a FK composta), e mesmo assim a conferência acontece aqui
 * ANTES do `INSERT` — por um motivo que não é redundância:
 *
 * **violação de CHECK sai como 500, e o contrato pede 400.** "Encomenda sem
 * venda que a encomendou é reposição com outro nome" é erro de quem chamou, com
 * o campo nomeado em `fields[]`. Deixar o banco recusar daria a resposta certa
 * pelo código errado, e a tela mostraria "erro inesperado" no lugar do controle
 * destacado.
 *
 * A guarda do banco continua sendo a que vale: ela pega o caminho que ninguém
 * escreveu ainda.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos, type ErroDeCampo } from '../../core/http/problema.ts'

export type ItemDoPedidoNoCorpo = {
  lineNumber: number
  variantId?: string | null
  description: string
  finish?: string | null
  size?: string | null
  unit?: string | null
  quantity: number
  destination: 'stock' | 'sale'
  supplierId: string
  sourceOrderItemLine?: number | null
  notes?: string | null
}

export type PedidoNoCorpo = {
  issuedAt: string
  orderId?: string | null
  items: ItemDoPedidoNoCorpo[]
  notes?: string | null
}

/**
 * Confere o corpo inteiro e devolve os erros de campo. Lista vazia = pode gravar.
 *
 * Devolve TODOS os problemas, não o primeiro: o contrato serve `fields[]` para a
 * tela destacar cada controle, e uma validação que para no primeiro erro faz o
 * operador descobrir o segundo depois de corrigir o primeiro e salvar de novo.
 */
async function problemasDoPedido(
  cliente: PoolClient,
  corpo: PedidoNoCorpo,
): Promise<ErroDeCampo[]> {
  const problemas: ErroDeCampo[] = []

  if (corpo.items.length === 0) {
    problemas.push({ path: 'items', message: 'O pedido precisa de ao menos uma linha.' })
    return problemas
  }

  const vistos = new Set<number>()
  for (const [posicao, item] of corpo.items.entries()) {
    const onde = `items[${posicao}]`

    // O número da linha é a CHAVE que a ordem referencia (`sourceLineNumber`).
    // Repetido, o segundo `INSERT` violaria a PK e sairia 500; e uma ordem
    // montada sobre um par ambíguo apontaria para duas linhas.
    if (!Number.isInteger(item.lineNumber) || item.lineNumber < 1) {
      problemas.push({ path: `${onde}.lineNumber`, message: 'O número da linha começa em 1.' })
    } else if (vistos.has(item.lineNumber)) {
      problemas.push({
        path: `${onde}.lineNumber`,
        message: `A linha ${item.lineNumber} aparece duas vezes.`,
      })
    } else {
      vistos.add(item.lineNumber)
    }

    if (!(item.quantity > 0)) {
      problemas.push({ path: `${onde}.quantity`, message: 'A quantidade tem de ser positiva.' })
    }

    // **O par destino × origem.** As duas metades são erro, e cada uma nomeia o
    // campo que a tela precisa destacar.
    const temOrigem = item.sourceOrderItemLine !== undefined && item.sourceOrderItemLine !== null
    if (item.destination === 'sale' && !temOrigem) {
      problemas.push({
        path: `${onde}.sourceOrderItemLine`,
        message: 'Encomenda de cliente precisa apontar a linha do pedido de venda.',
      })
    }
    if (item.destination === 'stock' && temOrigem) {
      problemas.push({
        path: `${onde}.sourceOrderItemLine`,
        message: 'Linha de reposição não tem pedido de venda de origem.',
      })
    }
    if (item.destination === 'sale' && temOrigem && !temPedidoDeVenda(corpo)) {
      problemas.push({
        path: 'orderId',
        message: 'Há linha de encomenda e o pedido não aponta para nenhuma venda.',
      })
    }
  }

  // A linha de venda apontada tem de EXISTIR. A FK composta da `0057` já cobra,
  // e cobra com 500; aqui a mesma pergunta sai 400 nomeando o campo.
  if (temPedidoDeVenda(corpo)) {
    const pedidas = corpo.items
      .filter((i) => i.destination === 'sale' && i.sourceOrderItemLine != null)
      .map((i) => i.sourceOrderItemLine as number)
    if (pedidas.length > 0) {
      const { rows } = await cliente.query<{ line_number: number }>(
        'SELECT line_number FROM order_items WHERE order_id = $1 AND line_number = ANY($2)',
        [corpo.orderId, pedidas],
      )
      const existem = new Set(rows.map((r) => r.line_number))
      for (const [posicao, item] of corpo.items.entries()) {
        if (item.destination !== 'sale' || item.sourceOrderItemLine == null) continue
        if (existem.has(item.sourceOrderItemLine)) continue
        problemas.push({
          path: `items[${posicao}].sourceOrderItemLine`,
          message: `O pedido de venda não tem a linha ${item.sourceOrderItemLine}.`,
        })
      }
    }
  }

  return problemas
}

function temPedidoDeVenda(corpo: PedidoNoCorpo): boolean {
  return corpo.orderId !== undefined && corpo.orderId !== null
}

/** Confere e lança 400 com `fields[]` quando há problema. */
export async function conferirPedido(cliente: PoolClient, corpo: PedidoNoCorpo): Promise<void> {
  const problemas = await problemasDoPedido(cliente, corpo)
  if (problemas.length > 0) throw camposInvalidos(problemas)
}

/**
 * Grava as LINHAS do pedido. O cabeçalho é do handler — ele decide entre
 * `INSERT` e `UPDATE`, e o número só existe no primeiro.
 *
 * `source_order_id` sai do CABEÇALHO e não do corpo da linha: o contrato só
 * publica `sourceOrderItemLine` no item, e a `0057` exige a coluna preenchida
 * junto. Derivar aqui é o que impede a linha de apontar para um pedido de venda
 * diferente do que o documento declara.
 */
export async function gravarItensDoPedido(
  cliente: PoolClient,
  empresa: string,
  pedidoId: string,
  corpo: PedidoNoCorpo,
): Promise<void> {
  for (const item of corpo.items) {
    const venda = item.destination === 'sale' ? (corpo.orderId ?? null) : null
    await cliente.query(
      `INSERT INTO purchase_request_items
         (tenant_id, purchase_request_id, line_number, variant_id, description,
          finish, size, unit, quantity, destination, supplier_id,
          source_order_id, source_order_item_line, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        empresa,
        pedidoId,
        item.lineNumber,
        item.variantId ?? null,
        item.description,
        item.finish ?? null,
        item.size ?? null,
        item.unit ?? null,
        item.quantity,
        item.destination,
        item.supplierId,
        venda,
        item.destination === 'sale' ? (item.sourceOrderItemLine ?? null) : null,
        item.notes ?? null,
      ],
    )
  }
}

/**
 * Quantas linhas do pedido estão presas a uma ordem VIVA.
 *
 * É a pergunta que decide o 409 do PUT e o do cancelamento, e ela não olha o
 * `status` do cabeçalho: o status é derivado e pode estar velho por um instante
 * dentro da mesma transação. Quem manda é `purchase_order_items` com
 * `released_at IS NULL` — a mesma condição do índice único que a `0057` criou,
 * de modo que "presa" significa aqui exatamente o que significa para o banco.
 */
export async function linhasEmOrdem(cliente: PoolClient, pedidoId: string): Promise<number> {
  const { rows } = await cliente.query<{ total: string }>(
    `SELECT count(*) AS total
       FROM purchase_order_items
      WHERE source_request_id = $1 AND released_at IS NULL`,
    [pedidoId],
  )
  return Number(rows[0]?.total ?? 0)
}

/**
 * Recalcula `status` do cabeçalho a partir das LINHAS, e é o único lugar que
 * escreve essa coluna fora do cancelamento.
 *
 * A `0037` guarda o status derivado em coluna em vez de calculá-lo na leitura
 * porque a listagem recorta por ele — e um derivado em tempo de consulta seria um
 * `EXISTS` correlacionado por linha da página. O preço é este: toda escrita que
 * mexa nas linhas tem de chamar isto, e chamá-lo DENTRO da mesma transação.
 *
 * **`cancelled` não é recalculado.** Ele é a única decisão de gente das quatro, e
 * um recálculo que o incluísse ressuscitaria o pedido cancelado assim que uma
 * ordem devolvesse uma linha.
 */
export async function recalcularStatusDoPedido(
  cliente: PoolClient,
  pedidoId: string,
): Promise<void> {
  await cliente.query(
    `UPDATE purchase_requests r
        SET status = CASE
              WHEN linhas.abertas = 0 AND linhas.total > 0 THEN 'ordered'
              WHEN linhas.abertas < linhas.total           THEN 'partially_ordered'
              ELSE 'open'
            END,
            updated_at = now()
       FROM (SELECT count(*) AS total,
                    count(*) FILTER (WHERE status = 'open') AS abertas
               FROM purchase_request_items
              WHERE purchase_request_id = $1) linhas
      WHERE r.id = $1 AND r.status <> 'cancelled'`,
    [pedidoId],
  )
}

/**
 * Marca as linhas levadas por uma ordem, ou as devolve.
 *
 * As duas direções moram na mesma função porque são a MESMA regra vista de dois
 * lados, e separá-las foi o que criou, no legado, a ordem cancelada que deixava
 * necessidade órfã: peça que o cliente espera, que nenhuma ordem vai trazer, e
 * que nenhuma tela mostra como pendente.
 */
export async function marcarLinhas(
  cliente: PoolClient,
  pares: readonly { requestId: string; lineNumber: number }[],
  estado: 'ordered' | 'open',
): Promise<void> {
  for (const par of pares) {
    await cliente.query(
      `UPDATE purchase_request_items SET status = $3
        WHERE purchase_request_id = $1 AND line_number = $2`,
      [par.requestId, par.lineNumber, estado],
    )
  }
  const pedidos = [...new Set(pares.map((p) => p.requestId))]
  for (const pedido of pedidos) await recalcularStatusDoPedido(cliente, pedido)
}
