/**
 * Os seis relatórios que somam VENDA: curva ABC, produto vendido, comparativo,
 * atendente, profissional e fornecedor.
 *
 * ## Três decisões valem para todos, e estão aqui e não em cada consulta
 *
 * 1. **Venda é PEDIDO, não orçamento.** `orders` com `status = 'active'`;
 *    cancelado não vendeu e orçamento ainda não vendeu. O único relatório que
 *    olha `quotes` é o do atendente, e lá o orçamento é o DENOMINADOR da
 *    conversão, nunca o numerador do faturamento.
 * 2. **O recorte é `issued_at`, e documento sem data de emissão fica de fora.**
 *    `issued_at` é anulável no schema, e um pedido sem emissão não pertence a
 *    período nenhum — somá-lo em todos seria pior, e somá-lo no de hoje seria
 *    inventar a data. Consequência declarada: a soma dos relatórios pode não
 *    bater com o total da tabela, e o que explica a diferença é essa linha.
 * 3. **Nada aqui escreve `WHERE tenant_id`.** Quem recorta é a política do
 *    Postgres sobre a empresa que a borda declarou na transação — a mesma regra
 *    de toda listagem deste repo.
 *
 * ## O que o `GROUP BY` de produto agrupa, e por quê não é `variant_id` puro
 *
 * A linha do documento é SNAPSHOT: ela guarda `description` congelada e um
 * `variant_id` que vira `NULL` quando o produto sai do catálogo (`ON DELETE SET
 * NULL`). Agrupar só por `variant_id` jogaria todo item órfão numa linha só
 * chamada "sem produto"; agrupar só por `description` separaria o mesmo produto
 * renomeado em duas linhas. A chave é a variante quando ela existe, e a
 * descrição normalizada quando não — o item órfão continua contando com o nome
 * que tinha na venda.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { Parametros } from '../../core/listagem/parametros.ts'
import {
  type ConsultaDeRelatorio,
  inteiro,
  inteiroOuNulo,
  paginaDe,
  percentual,
  quantidade,
  recortarRelatorio,
} from './envelope.ts'
import {
  exigirGranularidade,
  exigirPeriodo,
  type Granularidade,
  passo,
  rotularBalde,
  truncar,
} from './periodo.ts'

/**
 * A chave de agrupamento do produto. `d:` prefixa a descrição para que um
 * `variant_id` nunca colida com uma descrição que por acaso pareça um uuid.
 */
const CHAVE_DO_PRODUTO = "coalesce(i.variant_id::text, 'd:' || lower(i.description))"

/** O recorte comum das seis: pedido ativo, emitido dentro do período. */
function pedidoNoPeriodo(p: Parametros, de: string, ate: string): string {
  return `o.status = 'active' AND o.issued_at IS NOT NULL AND o.issued_at BETWEEN ${p.proximo(de)} AND ${p.proximo(ate)}`
}

function filtroDeItem(p: Parametros, consulta: ConsultaDeRelatorio): string {
  const partes: string[] = []
  if (consulta.supplierId) partes.push(`i.supplier_id = ${p.proximo(consulta.supplierId)}`)
  if (consulta.productGroup) partes.push(`i.product_group = ${p.proximo(consulta.productGroup)}`)
  if (consulta.pieceType) partes.push(`i.piece_type = ${p.proximo(consulta.pieceType)}`)
  return partes.length === 0 ? '' : ` AND ${partes.join(' AND ')}`
}

// ------------------------------------------------------------- whitelists ---

const CAMPOS_ABC: MapaDeCampos = {
  revenueCents: { coluna: 'revenue_cents', variante: 'number' },
  quantity: { coluna: 'quantity', variante: 'number' },
  description: { coluna: 'description', variante: 'text' },
}

const CAMPOS_VENDIDOS: MapaDeCampos = {
  revenueCents: { coluna: 'revenue_cents', variante: 'number' },
  quantity: { coluna: 'quantity', variante: 'number' },
  orderCount: { coluna: 'order_count', variante: 'number' },
  description: { coluna: 'description', variante: 'text' },
}

const CAMPOS_COMPARATIVO: MapaDeCampos = {
  bucket: { coluna: 'inicio', variante: 'date' },
  revenueCents: { coluna: 'revenue_cents', variante: 'number' },
  orderCount: { coluna: 'order_count', variante: 'number' },
}

const CAMPOS_ATENDENTE: MapaDeCampos = {
  revenueCents: { coluna: 'revenue_cents', variante: 'number' },
  orderCount: { coluna: 'order_count', variante: 'number' },
  quoteCount: { coluna: 'quote_count', variante: 'number' },
  conversionPercent: { coluna: 'conversao', variante: 'number' },
  salespersonName: { coluna: 'salesperson_name', variante: 'text' },
  bucket: { coluna: 'inicio', variante: 'date' },
}

const CAMPOS_PROFISSIONAL: MapaDeCampos = {
  revenueCents: { coluna: 'revenue_cents', variante: 'number' },
  orderCount: { coluna: 'order_count', variante: 'number' },
  averageTicketCents: { coluna: 'ticket_cents', variante: 'number' },
  professionalName: { coluna: 'professional_name', variante: 'text' },
  lastSaleAt: { coluna: 'last_sale_at', variante: 'date' },
}

const CAMPOS_FORNECEDOR: MapaDeCampos = {
  revenueCents: { coluna: 'revenue_cents', variante: 'number' },
  quantity: { coluna: 'quantity', variante: 'number' },
  supplierName: { coluna: 'supplier_name', variante: 'text' },
  orderCount: { coluna: 'order_count', variante: 'number' },
  lineCount: { coluna: 'line_count', variante: 'number' },
  productCount: { coluna: 'product_count', variante: 'number' },
}

export const CAMPOS_DE_VENDA = {
  abc: CAMPOS_ABC,
  vendidos: CAMPOS_VENDIDOS,
  comparativo: CAMPOS_COMPARATIVO,
  atendente: CAMPOS_ATENDENTE,
  profissional: CAMPOS_PROFISSIONAL,
  fornecedor: CAMPOS_FORNECEDOR,
}

// ----------------------------------------------------------------- linhas ---

type LinhaAbc = {
  total_rows: string
  variant_id: string | null
  description: string
  product_group: string | null
  supplier_name: string | null
  quantity: string
  revenue_cents: string
  total_revenue: string
  acumulado: string
  classe: 'A' | 'B' | 'C'
}

type LinhaVendido = {
  total_rows: string
  variant_id: string | null
  description: string
  product_group: string | null
  piece_type: string | null
  supplier_name: string | null
  quantity: string
  revenue_cents: string
  order_count: string
}

type LinhaBalde = {
  total_rows: string
  inicio: string
  order_count: string
  revenue_cents: string
  anterior: string | null
}

type LinhaAtendente = {
  total_rows: string
  salesperson_id: string | null
  salesperson_name: string | null
  inicio: string
  quote_count: string
  order_count: string
  revenue_cents: string
}

type LinhaProfissional = {
  total_rows: string
  professional_id: string
  professional_name: string
  order_count: string
  revenue_cents: string
  ticket_cents: string
  last_sale_at: string | null
}

type LinhaFornecedor = {
  total_rows: string
  supplier_id: string | null
  supplier_name: string | null
  quantity: string
  revenue_cents: string
  line_count: string
  order_count: string
  product_count: string
}

export function rotasDeVendasDoRelatorio(): Record<string, RouteHandlerMethod> {
  return {
    // ==================================================== 1. curva ABC =====
    GetAbcCurveReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const { de, ate } = exigirPeriodo(consulta)
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_ABC,
        ordemPadrao: 'revenueCents',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      const vazio = {
        from: de,
        to: ate,
        ...pagina,
        total: 0,
        summary: { revenueCents: 0, classACount: 0, classBCount: 0, classCCount: 0 },
        rows: [],
      }
      if (req.db === undefined) return reply.send(vazio)

      const p = new Parametros()
      const onde = pedidoNoPeriodo(p, de, ate) + filtroDeItem(p, consulta)

      // A CURVA é calculada sobre o período INTEIRO, antes de paginar: `abcClass`
      // e `cumulativePercent` não podem depender da página nem da ordem pedida.
      // O acumulado da janela é INCLUSIVO (é assim que se lê uma curva ABC), e a
      // classe usa o acumulado EXCLUSIVO — `acumulado - revenue_cents` — porque o
      // item que CRUZA o corte pertence à classe que ele fecha. Sem isso, ninguém
      // jamais alcançaria os 80%: o primeiro item que passasse do corte cairia em
      // `B`, e a classe `A` ficaria sempre um item menor do que é.
      const { rows } = await req.db.query<LinhaAbc>(
        `WITH linhas AS (
           SELECT ${CHAVE_DO_PRODUTO}      AS chave,
                  i.variant_id,
                  min(i.description)       AS description,
                  min(i.product_group)     AS product_group,
                  min(i.supplier_name)     AS supplier_name,
                  sum(i.quantity)          AS quantity,
                  sum(i.total_cents)       AS revenue_cents
             FROM order_items i
             JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
            WHERE ${onde}
            -- variant_id entra no GROUP BY em vez de virar max(): o Postgres não
            -- tem max(uuid), e não precisa ter — a chave já o determina (ela É o
            -- uuid quando ele existe), então agrupar pelos dois dá exatamente os
            -- mesmos grupos sem nenhuma agregação a mais.
            GROUP BY chave, i.variant_id
         ),
         curva AS (
           SELECT l.*,
                  sum(revenue_cents) OVER ()                              AS total_revenue,
                  sum(revenue_cents) OVER (ORDER BY revenue_cents DESC, description ASC
                                           ROWS BETWEEN UNBOUNDED PRECEDING
                                                    AND CURRENT ROW)      AS acumulado
             FROM linhas l
         )
         SELECT count(*) OVER () AS total_rows,
                variant_id, description, product_group, supplier_name,
                quantity, revenue_cents, total_revenue, acumulado,
                CASE
                  WHEN total_revenue = 0 THEN 'C'
                  WHEN (acumulado - revenue_cents) < total_revenue * 0.80 THEN 'A'
                  WHEN (acumulado - revenue_cents) < total_revenue * 0.95 THEN 'B'
                  ELSE 'C'
                END AS classe
           FROM curva
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      // O `summary` é do PERÍODO e não da página: as contagens por classe saem de
      // uma consulta sobre a curva inteira, não das linhas devolvidas.
      const p2 = new Parametros()
      const onde2 = pedidoNoPeriodo(p2, de, ate) + filtroDeItem(p2, consulta)
      const { rows: resumo } = await req.db.query<{
        revenue_cents: string
        a: string
        b: string
        c: string
      }>(
        `WITH linhas AS (
           SELECT ${CHAVE_DO_PRODUTO} AS chave,
                  min(i.description)  AS description,
                  sum(i.total_cents)  AS revenue_cents
             FROM order_items i
             JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
            WHERE ${onde2}
            GROUP BY chave
         ),
         curva AS (
           SELECT revenue_cents,
                  sum(revenue_cents) OVER ()                              AS total_revenue,
                  sum(revenue_cents) OVER (ORDER BY revenue_cents DESC, description ASC
                                           ROWS BETWEEN UNBOUNDED PRECEDING
                                                    AND CURRENT ROW)      AS acumulado
             FROM linhas
         )
         SELECT coalesce(max(total_revenue), 0)::text AS revenue_cents,
                count(*) FILTER (WHERE total_revenue > 0
                                   AND (acumulado - revenue_cents) < total_revenue * 0.80)::text AS a,
                count(*) FILTER (WHERE total_revenue > 0
                                   AND (acumulado - revenue_cents) >= total_revenue * 0.80
                                   AND (acumulado - revenue_cents) < total_revenue * 0.95)::text AS b,
                count(*) FILTER (WHERE total_revenue = 0
                                    OR (acumulado - revenue_cents) >= total_revenue * 0.95)::text AS c
           FROM curva`,
        p2.valores,
      )

      const faturamento = inteiro(resumo[0]?.revenue_cents ?? '0')
      return reply.send({
        from: de,
        to: ate,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          revenueCents: faturamento,
          classACount: inteiro(resumo[0]?.a ?? '0'),
          classBCount: inteiro(resumo[0]?.b ?? '0'),
          classCCount: inteiro(resumo[0]?.c ?? '0'),
        },
        rows: rows.map((l) => ({
          variantId: l.variant_id,
          description: l.description,
          productGroup: l.product_group,
          supplierName: l.supplier_name,
          quantity: quantidade(l.quantity),
          revenueCents: inteiro(l.revenue_cents),
          sharePercent: percentual(inteiro(l.revenue_cents), inteiro(l.total_revenue)) ?? '0.0000',
          cumulativePercent: percentual(inteiro(l.acumulado), inteiro(l.total_revenue)) ?? '0.0000',
          abcClass: l.classe,
        })),
      })
    },

    // ============================================== 2. produto vendido =====
    GetProductsSoldReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const { de, ate } = exigirPeriodo(consulta)
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_VENDIDOS,
        ordemPadrao: 'revenueCents',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      if (req.db === undefined) {
        return reply.send({
          from: de,
          to: ate,
          ...pagina,
          total: 0,
          summary: { quantity: '0', revenueCents: 0 },
          rows: [],
        })
      }

      const p = new Parametros()
      const onde = pedidoNoPeriodo(p, de, ate) + filtroDeItem(p, consulta)
      const { rows } = await req.db.query<LinhaVendido>(
        `SELECT count(*) OVER ()                    AS total_rows,
                i.variant_id,
                min(i.description)                  AS description,
                min(i.product_group)                AS product_group,
                min(i.piece_type)                   AS piece_type,
                min(i.supplier_name)                AS supplier_name,
                sum(i.quantity)                     AS quantity,
                sum(i.total_cents)                  AS revenue_cents,
                count(DISTINCT i.order_id)::text    AS order_count
           FROM order_items i
           JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
          WHERE ${onde}
          -- Mesma razão do ABC: a chave determina a variante, e max(uuid) não
          -- existe no Postgres.
          GROUP BY ${CHAVE_DO_PRODUTO}, i.variant_id
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const onde2 = pedidoNoPeriodo(p2, de, ate) + filtroDeItem(p2, consulta)
      const { rows: resumo } = await req.db.query<{ quantity: string; revenue_cents: string }>(
        `SELECT coalesce(sum(i.quantity), 0)::text    AS quantity,
                coalesce(sum(i.total_cents), 0)::text AS revenue_cents
           FROM order_items i
           JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
          WHERE ${onde2}`,
        p2.valores,
      )

      return reply.send({
        from: de,
        to: ate,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          quantity: quantidade(resumo[0]?.quantity ?? '0'),
          revenueCents: inteiro(resumo[0]?.revenue_cents ?? '0'),
        },
        rows: rows.map((l) => ({
          variantId: l.variant_id,
          description: l.description,
          productGroup: l.product_group,
          pieceType: l.piece_type,
          supplierName: l.supplier_name,
          quantity: quantidade(l.quantity),
          revenueCents: inteiro(l.revenue_cents),
          orderCount: inteiro(l.order_count),
        })),
      })
    },

    // ======================================= 3. comparativo de vendas =====
    GetSalesComparisonReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const { de, ate } = exigirPeriodo(consulta)
      const granularidade = exigirGranularidade(consulta.granularity, [
        'month',
        'quarter',
        'semester',
        'year',
      ])
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_COMPARATIVO,
        ordemPadrao: 'bucket',
      })
      const pagina = paginaDe(consulta)
      if (req.db === undefined) {
        return reply.send({
          from: de,
          to: ate,
          granularity: granularidade,
          ...pagina,
          total: 0,
          summary: { revenueCents: 0, orderCount: 0 },
          rows: [],
        })
      }

      const p = new Parametros()
      const mDe = p.proximo(de)
      const mAte = p.proximo(ate)

      // `generate_series` sobre os baldes, e não `GROUP BY` puro: **período sem
      // venda tem de aparecer com zero.** Buraco na série é informação, e omitir a
      // linha faz o gráfico ligar julho em setembro como se agosto não existisse.
      //
      // `lag` sobre a série JÁ PREENCHIDA é o que garante que
      // `previousRevenueCents` seja o do período cronologicamente anterior, e não
      // o da linha de cima: a ordenação da página é escolhida pelo cliente, e a
      // comparação não pode mudar com ela.
      const { rows } = await req.db.query<LinhaBalde>(
        `WITH serie AS (
           SELECT generate_series(
                    ${truncar(`${mDe}::date`, granularidade)},
                    ${truncar(`${mAte}::date`, granularidade)},
                    ${passo(granularidade)}
                  ) AS inicio
         ),
         baldes AS (
           SELECT ${truncar('o.issued_at', granularidade)} AS inicio,
                  count(*)                                 AS order_count,
                  sum(o.total_cents)                       AS revenue_cents
             FROM orders o
            WHERE o.status = 'active' AND o.issued_at IS NOT NULL
              AND o.issued_at BETWEEN ${mDe} AND ${mAte}
            GROUP BY 1
         ),
         cheia AS (
           SELECT s.inicio,
                  coalesce(b.order_count, 0)   AS order_count,
                  coalesce(b.revenue_cents, 0) AS revenue_cents
             FROM serie s
             LEFT JOIN baldes b ON b.inicio = s.inicio
         )
         SELECT count(*) OVER ()                                  AS total_rows,
                inicio::date::text                                AS inicio,
                order_count::text                                 AS order_count,
                revenue_cents::text                               AS revenue_cents,
                lag(revenue_cents) OVER (ORDER BY inicio)::text   AS anterior
           FROM cheia
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const { rows: resumo } = await req.db.query<{ order_count: string; revenue_cents: string }>(
        `SELECT count(*)::text                          AS order_count,
                coalesce(sum(o.total_cents), 0)::text   AS revenue_cents
           FROM orders o
          WHERE ${pedidoNoPeriodo(p2, de, ate)}`,
        p2.valores,
      )

      return reply.send({
        from: de,
        to: ate,
        granularity: granularidade,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          revenueCents: inteiro(resumo[0]?.revenue_cents ?? '0'),
          orderCount: inteiro(resumo[0]?.order_count ?? '0'),
        },
        rows: rows.map((l) => {
          const atual = inteiro(l.revenue_cents)
          const anterior = inteiroOuNulo(l.anterior)
          return {
            ...rotularBalde(l.inicio, granularidade),
            orderCount: inteiro(l.order_count),
            revenueCents: atual,
            previousRevenueCents: anterior,
            deltaCents: anterior === null ? null : atual - anterior,
            deltaPercent: anterior === null ? null : percentual(atual - anterior, anterior),
          }
        }),
      })
    },

    // ============================== 4. demonstrativo por atendente =========
    GetSalespersonReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const { de, ate } = exigirPeriodo(consulta)
      const granularidade = exigirGranularidade(consulta.granularity, [
        'month',
        'quarter',
        'semester',
      ])
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_ATENDENTE,
        ordemPadrao: 'revenueCents',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      if (req.db === undefined) {
        return reply.send({
          from: de,
          to: ate,
          granularity: granularidade,
          ...pagina,
          total: 0,
          summary: { revenueCents: 0, orderCount: 0, quoteCount: 0, conversionPercent: null },
          rows: [],
        })
      }

      const p = new Parametros()
      const mDe = p.proximo(de)
      const mAte = p.proximo(ate)
      const soEste = consulta.salespersonId
        ? ` AND salesperson_id = ${p.proximo(consulta.salespersonId)}`
        : ''

      // **`FULL OUTER JOIN` entre orçamento e pedido, e é o ponto do relatório.**
      // O atendente que só emitiu orçamentos tem de aparecer com conversão 0% — é
      // o pior caso, e um `JOIN` normal o esconderia. O que só fechou pedido (sem
      // orçamento no período) também aparece, com conversão NULA e não 0%: não
      // houve denominador.
      const { rows } = await req.db.query<LinhaAtendente>(
        `WITH orcamentos AS (
           SELECT salesperson_id,
                  ${truncar('issued_at', granularidade)} AS inicio,
                  count(*) AS quote_count
             FROM quotes
            WHERE status = 'active' AND issued_at IS NOT NULL
              AND issued_at BETWEEN ${mDe} AND ${mAte}${soEste}
            GROUP BY 1, 2
         ),
         pedidos AS (
           SELECT salesperson_id,
                  ${truncar('issued_at', granularidade)} AS inicio,
                  count(*)          AS order_count,
                  sum(total_cents)  AS revenue_cents
             FROM orders
            WHERE status = 'active' AND issued_at IS NOT NULL
              AND issued_at BETWEEN ${mDe} AND ${mAte}${soEste}
            GROUP BY 1, 2
         ),
         juntos AS (
           SELECT coalesce(q.salesperson_id, d.salesperson_id) AS salesperson_id,
                  coalesce(q.inicio, d.inicio)                 AS inicio,
                  coalesce(q.quote_count, 0)                   AS quote_count,
                  coalesce(d.order_count, 0)                   AS order_count,
                  coalesce(d.revenue_cents, 0)                 AS revenue_cents
             FROM orcamentos q
             FULL OUTER JOIN pedidos d
               ON d.salesperson_id IS NOT DISTINCT FROM q.salesperson_id
              AND d.inicio = q.inicio
         )
         SELECT count(*) OVER ()          AS total_rows,
                j.salesperson_id,
                e.name                    AS salesperson_name,
                j.inicio::date::text      AS inicio,
                j.quote_count::text       AS quote_count,
                j.order_count::text       AS order_count,
                j.revenue_cents::text     AS revenue_cents,
                CASE WHEN j.quote_count = 0 THEN NULL
                     ELSE j.order_count::numeric / j.quote_count END AS conversao
           FROM juntos j
           LEFT JOIN employees e ON e.id = j.salesperson_id
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const mDe2 = p2.proximo(de)
      const mAte2 = p2.proximo(ate)
      const soEste2 = consulta.salespersonId
        ? ` AND salesperson_id = ${p2.proximo(consulta.salespersonId)}`
        : ''
      const { rows: resumo } = await req.db.query<{
        quote_count: string
        order_count: string
        revenue_cents: string
      }>(
        `SELECT (SELECT count(*) FROM quotes
                  WHERE status = 'active' AND issued_at IS NOT NULL
                    AND issued_at BETWEEN ${mDe2} AND ${mAte2}${soEste2})::text AS quote_count,
                (SELECT count(*) FROM orders
                  WHERE status = 'active' AND issued_at IS NOT NULL
                    AND issued_at BETWEEN ${mDe2} AND ${mAte2}${soEste2})::text AS order_count,
                (SELECT coalesce(sum(total_cents), 0) FROM orders
                  WHERE status = 'active' AND issued_at IS NOT NULL
                    AND issued_at BETWEEN ${mDe2} AND ${mAte2}${soEste2})::text AS revenue_cents`,
        p2.valores,
      )

      const orcamentos = inteiro(resumo[0]?.quote_count ?? '0')
      const pedidos = inteiro(resumo[0]?.order_count ?? '0')
      return reply.send({
        from: de,
        to: ate,
        granularity: granularidade,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          revenueCents: inteiro(resumo[0]?.revenue_cents ?? '0'),
          orderCount: pedidos,
          quoteCount: orcamentos,
          conversionPercent: percentual(pedidos, orcamentos),
        },
        rows: rows.map((l) => {
          const pedidosDaLinha = inteiro(l.order_count)
          const orcamentosDaLinha = inteiro(l.quote_count)
          const faturamento = inteiro(l.revenue_cents)
          return {
            salespersonId: l.salesperson_id,
            // Sem atendente, o servidor escolhe o rótulo: deixar nulo faria cada
            // tela inventar o seu, e a linha existe de propósito — omiti-la faria
            // a soma das linhas não bater com o `summary`.
            salespersonName: l.salesperson_name ?? 'Sem atendente',
            ...rotularBalde(l.inicio, granularidade),
            quoteCount: orcamentosDaLinha,
            orderCount: pedidosDaLinha,
            revenueCents: faturamento,
            conversionPercent: percentual(pedidosDaLinha, orcamentosDaLinha),
            averageTicketCents:
              pedidosDaLinha === 0 ? null : Math.round(faturamento / pedidosDaLinha),
          }
        }),
      })
    },

    // ================================ 5. ranking de profissional ==========
    GetProfessionalRankingReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const { de, ate } = exigirPeriodo(consulta)
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_PROFISSIONAL,
        ordemPadrao: 'revenueCents',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      if (req.db === undefined) {
        return reply.send({
          from: de,
          to: ate,
          ...pagina,
          total: 0,
          summary: { revenueCents: 0, orderCount: 0 },
          rows: [],
        })
      }

      const p = new Parametros()
      // **Só pedidos COM profissional.** A linha "sem indicação" seria a maior de
      // todas em toda loja e enterraria o ranking que o relatório existe para
      // mostrar — e é por isso que o `summary` daqui fala de faturamento COM
      // profissional e não bate com o total de vendas da empresa.
      const onde = `${pedidoNoPeriodo(p, de, ate)} AND o.professional_id IS NOT NULL`
      const { rows } = await req.db.query<LinhaProfissional>(
        `SELECT count(*) OVER ()                                   AS total_rows,
                o.professional_id,
                coalesce(pa.trade_name, pa.legal_name)             AS professional_name,
                count(*)::text                                     AS order_count,
                sum(o.total_cents)::text                           AS revenue_cents,
                round(sum(o.total_cents)::numeric / count(*))::text AS ticket_cents,
                max(o.issued_at)::text                             AS last_sale_at
           FROM orders o
           JOIN partners pa ON pa.id = o.professional_id
          WHERE ${onde}
          GROUP BY o.professional_id, pa.trade_name, pa.legal_name
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const { rows: resumo } = await req.db.query<{ order_count: string; revenue_cents: string }>(
        `SELECT count(*)::text                        AS order_count,
                coalesce(sum(o.total_cents), 0)::text AS revenue_cents
           FROM orders o
          WHERE ${pedidoNoPeriodo(p2, de, ate)} AND o.professional_id IS NOT NULL`,
        p2.valores,
      )

      return reply.send({
        from: de,
        to: ate,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          revenueCents: inteiro(resumo[0]?.revenue_cents ?? '0'),
          orderCount: inteiro(resumo[0]?.order_count ?? '0'),
        },
        rows: rows.map((l) => ({
          professionalId: l.professional_id,
          professionalName: l.professional_name,
          orderCount: inteiro(l.order_count),
          revenueCents: inteiro(l.revenue_cents),
          averageTicketCents: inteiro(l.ticket_cents),
          lastSaleAt: l.last_sale_at,
        })),
      })
    },

    // =========================== 6. movimentação por fornecedor ===========
    GetSupplierMovementReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const { de, ate } = exigirPeriodo(consulta)
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_FORNECEDOR,
        ordemPadrao: 'revenueCents',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      if (req.db === undefined) {
        return reply.send({
          from: de,
          to: ate,
          ...pagina,
          total: 0,
          summary: { quantity: '0', revenueCents: 0 },
          rows: [],
        })
      }

      const p = new Parametros()
      const onde = pedidoNoPeriodo(p, de, ate) + filtroDeItem(p, consulta)
      // Agrupa pelo fornecedor CONGELADO na linha, e não pelo cadastro atual do
      // produto: trocar o fornecedor de um item hoje reescreveria a história da
      // negociação do ano passado. Linha sem fornecedor vira uma linha só — item
      // de produção própria, ou lançamento antigo.
      const { rows } = await req.db.query<LinhaFornecedor>(
        `SELECT count(*) OVER ()                            AS total_rows,
                i.supplier_id,
                min(i.supplier_name)                        AS supplier_name,
                sum(i.quantity)                             AS quantity,
                sum(i.total_cents)::text                    AS revenue_cents,
                count(*)::text                              AS line_count,
                count(DISTINCT i.order_id)::text            AS order_count,
                count(DISTINCT ${CHAVE_DO_PRODUTO})::text   AS product_count
           FROM order_items i
           JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
          WHERE ${onde}
          GROUP BY i.supplier_id
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const onde2 = pedidoNoPeriodo(p2, de, ate) + filtroDeItem(p2, consulta)
      const { rows: resumo } = await req.db.query<{ quantity: string; revenue_cents: string }>(
        `SELECT coalesce(sum(i.quantity), 0)::text    AS quantity,
                coalesce(sum(i.total_cents), 0)::text AS revenue_cents
           FROM order_items i
           JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
          WHERE ${onde2}`,
        p2.valores,
      )

      return reply.send({
        from: de,
        to: ate,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          quantity: quantidade(resumo[0]?.quantity ?? '0'),
          revenueCents: inteiro(resumo[0]?.revenue_cents ?? '0'),
        },
        rows: rows.map((l) => ({
          supplierId: l.supplier_id,
          supplierName: l.supplier_name ?? 'Sem fornecedor informado',
          quantity: quantidade(l.quantity),
          revenueCents: inteiro(l.revenue_cents),
          lineCount: inteiro(l.line_count),
          orderCount: inteiro(l.order_count),
          productCount: inteiro(l.product_count),
        })),
      })
    },
  }
}

export type { Granularidade }
