/**
 * `/api/variants/{variantId}/stock-balances` — o saldo da variante em CADA
 * depósito da empresa ativa.
 *
 * `stock_balances` é cache DERIVADO do kardex (ADR-009), e desde a `0030` a
 * reconciliação tem dois níveis:
 *
 *   último `balance_after` por (local, variante) == `stock_balances.qty`
 *   `SUM(stock_balances.qty)` por variante       == `product_tenant.stock_qty`
 *
 * Divergir é bug ou fraude, nunca rotina.
 *
 * **Depósito sem linha de saldo não aparece com zero.** A resposta traz só onde
 * existe linha; variante que nunca esteve em depósito nenhum responde lista
 * VAZIA. Completar com zero por depósito cadastrado afirmaria contagem que
 * ninguém fez — um depósito que nunca viu a peça diz outra coisa de um que a
 * zerou.
 *
 * **O 404 daqui é da VARIANTE, e ela é do grupo** desde a `0005`: existe ou não
 * existe, sem recorte por empresa. É o único 404 que o contrato declara nesta
 * operação — o depósito não tem 404 aqui porque ele não é do caminho.
 */

import type { RouteHandlerMethod } from 'fastify'
import { naoEncontrado } from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * `qty` e só. É lista curta, e a única ordem que responde pergunta de quem lê é
 * "onde tem mais": `locationId` é uuid, e o NOME do depósito não está nesta
 * resposta de propósito — quem recebeu o punhado de linhas pede
 * `ListStockLocations` uma vez e resolve os nomes com ela.
 */
export const CAMPOS_DO_SALDO: MapaDeCampos = {
  qty: { coluna: 'qty', variante: 'number' },
}

type LinhaDeSaldo = {
  location_id: string
  variant_id: string
  qty: string
  updated_at: Date | string
}

export function rotasDeSaldos(): Record<string, RouteHandlerMethod> {
  return {
    ListStockBalances: async (req, reply) => {
      const { variantId } = req.params as { variantId: string }

      // O recorte vem ANTES da sessão e ANTES do 404: `sortBy` inválido é 400
      // em qualquer sessão, senão o mesmo pedido errado responderia 400 numa e
      // 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS_DO_SALDO,
        buscaEm: [],
        // Sem `sortBy` a ordem é a da chave — estável, e sem significado que a
        // tela precise interpretar.
        ordemPadrao: 'qty',
        // A variante do caminho é condição do RECURSO, não filtro do operador.
        fixas: (p) => [`variant_id = ${p.proximo(variantId)}`],
      })
      // Sem empresa ativa, lista vazia — e sem 404, porque conferir a variante
      // exigiria a conexão que a borda não abriu. É a mesma invariante das
      // outras listagens.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const existe = await req.db.query('SELECT 1 FROM product_variants WHERE id = $1', [variantId])
      if (existe.rows[0] === undefined) throw naoEncontrado('Variante não encontrada.')

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeSaldo & { total: string }>(
        `SELECT count(*) OVER () AS total, location_id, variant_id, qty, updated_at
           FROM stock_balances
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows: rows.map(paraDto),
        total: Number(rows[0]?.total ?? 0),
      })
    },
  }
}

function paraDto(linha: LinhaDeSaldo): Record<string, unknown> {
  return {
    locationId: linha.location_id,
    variantId: linha.variant_id,
    // `numeric` chega do `pg` como string e o contrato quer número — o mesmo
    // caminho de `delta`/`balanceAfter` no kardex.
    qty: Number(linha.qty),
    updatedAt:
      linha.updated_at instanceof Date ? linha.updated_at.toISOString() : String(linha.updated_at),
  }
}
