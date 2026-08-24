/**
 * Semear uma ORDEM DE COMPRA com preço acordado — o sujeito de todo caso que
 * envolve dinheiro de compra.
 *
 * Mora em `apoio/` porque dois arquivos precisam dela pela MESMA razão, e ela é
 * cara de escrever certo: `purchase_order_items.source_request_id` é NOT NULL e
 * aponta para `purchase_request_items` (`0038`), então não existe linha de ordem
 * sem a linha de requisição que a originou — o banco recusa o atalho. Uma cópia
 * em cada arquivo envelheceria em ritmos diferentes, e o dia em que a `0038`
 * ganhasse uma coluna obrigatória o segundo arquivo descobriria sozinho.
 *
 * `tests/compras-integridade.test.ts` continua com o seed PRÓPRIO dele, e isso
 * não é esquecimento: lá a requisição nasce de uma VENDA (destino `sale`, com
 * `source_order_id`), porque o assunto do arquivo é justamente a integridade
 * dessa origem. Aqui o destino é `stock` — reposição de galpão, o caminho em que
 * `ck_purchase_request_items_destino_e_origem` não cobra venda nenhuma.
 */

import type { PoolClient } from 'pg'

export type LinhaDaOrdem = {
  readonly quantidade: number
  /** Centavos. É este o número que vira dívida no CP do recebimento. */
  readonly custoUnitario: number
}

let sequencial = 0

/** `REQ-0001`, `OC-0002`… — `number` é único por empresa nas duas tabelas. */
function proximoNumero(prefixo: string): string {
  sequencial += 1
  return `${prefixo}-${String(sequencial).padStart(4, '0')}`
}

export async function semearOrdemDeCompra(
  cliente: PoolClient,
  empresa: string,
  dados: {
    readonly fornecedorId: string
    /** `payment_terms.id`, ou nulo para à vista — o gancho com o G1. */
    readonly condicaoId: string | null
    readonly linhas: readonly LinhaDaOrdem[]
  },
): Promise<string> {
  const { rows: requisicoes } = await cliente.query<{ id: string }>(
    `INSERT INTO purchase_requests (tenant_id, number, issued_at)
     VALUES ($1, $2, current_date) RETURNING id`,
    [empresa, proximoNumero('REQ')],
  )
  const requisicao = requisicoes[0]?.id
  if (requisicao === undefined) throw new Error('seed da requisição não devolveu id')

  const { rows: ordens } = await cliente.query<{ id: string }>(
    `INSERT INTO purchase_orders
       (tenant_id, number, supplier_id, buying_tenant_id, ordered_at, payment_term_id)
     VALUES ($1, $2, $3, $1, current_date, $4) RETURNING id`,
    [empresa, proximoNumero('OC'), dados.fornecedorId, dados.condicaoId],
  )
  const ordem = ordens[0]?.id
  if (ordem === undefined) throw new Error('seed da ordem não devolveu id')

  let numero = 0
  for (const linha of dados.linhas) {
    numero += 1
    await cliente.query(
      `INSERT INTO purchase_request_items
         (tenant_id, purchase_request_id, line_number, description, quantity,
          destination, supplier_id)
       VALUES ($1, $2, $3, 'Peça de teste', $4, 'stock', $5)`,
      [empresa, requisicao, numero, linha.quantidade, dados.fornecedorId],
    )
    // `line_number` da ordem = `source_line_number` da requisição, de propósito:
    // quem lê o caso não precisa manter duas numerações na cabeça para saber que
    // preço foi cobrado de qual linha.
    await cliente.query(
      `INSERT INTO purchase_order_items
         (tenant_id, purchase_order_id, line_number, source_request_id, source_line_number,
          description, quantity, unit_cost_cents, total_cents, destination)
       VALUES ($1, $2, $3, $4, $3, 'Peça de teste', $5, $6, $7, 'stock')`,
      [
        empresa,
        ordem,
        numero,
        requisicao,
        linha.quantidade,
        linha.custoUnitario,
        linha.quantidade * linha.custoUnitario,
      ],
    )
  }
  return ordem
}
