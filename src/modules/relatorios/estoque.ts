/**
 * Os três relatórios que olham o ESTOQUE, e o de aniversário que olha o cadastro.
 *
 * ## O estoque não tem período — tem AGORA
 *
 * Por isso `from`/`to` não existem em dois deles e `asOf` existe: sem o carimbo
 * do instante, o CSV exportado às 9h é indistinguível do das 18h, e os dois
 * circulam por e-mail com o mesmo nome de arquivo.
 *
 * ## Item SEM preço vale desconhecido, não zero
 *
 * `product_tenant.price_cents` é anulável. Somar `NULL` como zero esconderia
 * exatamente o buraco de cadastro que o relatório é bom para achar — e o total
 * sairia menor sem nada na tela dizendo por quê. A regra, nos três: `valueCents`
 * é `null` quando não há preço, o item fica FORA do total, e o `summary` publica
 * `withoutPriceCount`, que é a medida da confiança no número lá em cima.
 *
 * ## A valoração é a preço de VENDA, e isso é dívida declarada
 *
 * Custo não é dado do sistema — a decisão D1 (Custo+Índice) ainda não foi
 * tomada. `valuationBasis` sai `"sale_price"` no DTO para que, quando o custo
 * entrar, a tela antiga não passe a mostrar outro número sem avisar.
 */

import type { RouteHandlerMethod } from 'fastify'
import { pedidoInvalido, TIPO } from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { Parametros } from '../../core/listagem/parametros.ts'
import {
  type ConsultaDeRelatorio,
  comNulosNoFim,
  inteiro,
  inteiroOuNulo,
  paginaDe,
  quantidade,
  recortarRelatorio,
} from './envelope.ts'
import { exigirPeriodo } from './periodo.ts'

const CAMPOS_VALORIZADO: MapaDeCampos = {
  valueCents: { coluna: 'value_cents', variante: 'number' },
  quantity: { coluna: 'quantity', variante: 'number' },
  minStock: { coluna: 'min_stock', variante: 'number' },
  description: { coluna: 'description', variante: 'text' },
}

const CAMPOS_PARADO: MapaDeCampos = {
  daysWithoutSale: { coluna: 'days_without_sale', variante: 'number' },
  valueCents: { coluna: 'value_cents', variante: 'number' },
  quantity: { coluna: 'quantity', variante: 'number' },
  lastSaleAt: { coluna: 'last_sale_at', variante: 'date' },
  description: { coluna: 'description', variante: 'text' },
}

const CAMPOS_ORCADO: MapaDeCampos = {
  shortageQuantity: { coluna: 'shortage_quantity', variante: 'number' },
  quotedQuantity: { coluna: 'quoted_quantity', variante: 'number' },
  stockQuantity: { coluna: 'stock_quantity', variante: 'number' },
  description: { coluna: 'description', variante: 'text' },
}

const CAMPOS_ANIVERSARIO: MapaDeCampos = {
  day: { coluna: 'dia', variante: 'number' },
  name: { coluna: 'name', variante: 'text' },
  age: { coluna: 'idade', variante: 'number' },
}

export const CAMPOS_DE_ESTOQUE = {
  valorizado: CAMPOS_VALORIZADO,
  parado: CAMPOS_PARADO,
  orcado: CAMPOS_ORCADO,
  aniversario: CAMPOS_ANIVERSARIO,
}

/**
 * A descrição do item de estoque, montada da mesma forma nos três: o produto
 * mais o acabamento e a medida da variante, que é o que distingue duas linhas do
 * mesmo produto na prateleira.
 */
const DESCRICAO_DA_VARIANTE = `(p.description
   || coalesce(' ' || nullif(v.finish, ''), '')
   || coalesce(' ' || nullif(v.size, ''), ''))`

/**
 * O saldo da EMPRESA ativa: o mesmo produto vale diferente em duas empresas.
 *
 * `product_tenant` é a única das três com `tenant_id` — `products` e
 * `product_variants` são da ORGANIZAÇÃO desde a `0005`, e é por isso que as
 * junções não cruzam empresa. Quem recorta é a política sobre `product_tenant`;
 * as outras duas entram pelo id e nada mais.
 *
 * `catalog_lookups` entra por `LEFT JOIN` porque `product_type_id` é anulável, e
 * produto sem tipo é caso real: o cadastro mínimo do legado não exigia tipo.
 */
const JUNCAO_DO_PRODUTO = `
     FROM product_tenant pt
     JOIN product_variants v ON v.id = pt.variant_id
     JOIN products p         ON p.id = v.product_id
     LEFT JOIN catalog_lookups tp ON tp.id = p.product_type_id`

/**
 * O grupo, no estoque, é o TIPO DE PRODUTO do cadastro — comparado pelo NOME.
 *
 * O `product_group` dos relatórios de venda é outro campo: ele vive congelado na
 * linha do documento e guarda o que valia na emissão. Os dois têm o mesmo papel
 * em lados diferentes da mesma pergunta, e o que os aproxima é o nome — o id
 * não, porque a linha congelada nunca guardou id.
 */
function filtroDoEstoque(p: Parametros, consulta: ConsultaDeRelatorio): string {
  const partes: string[] = []
  if (consulta.includeZero !== true) partes.push('pt.stock_qty <> 0')
  if (consulta.productGroup) partes.push(`tp.name = ${p.proximo(consulta.productGroup)}`)
  return partes.length === 0 ? '' : ` WHERE ${partes.join(' AND ')}`
}

export function rotasDeEstoqueDeRelatorio(): Record<string, RouteHandlerMethod> {
  return {
    // =========================== 7. estoque atual valorizado ==============
    GetStockValuationReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_VALORIZADO,
        ordemPadrao: 'valueCents',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      const agora = new Date().toISOString()
      const vazio = {
        asOf: agora,
        valuationBasis: 'sale_price',
        ...pagina,
        total: 0,
        summary: { valueCents: 0, itemCount: 0, belowMinimumCount: 0, withoutPriceCount: 0 },
        rows: [],
      }
      if (req.db === undefined) return reply.send(vazio)

      const p = new Parametros()
      let onde = filtroDoEstoque(p, consulta)
      if (consulta.belowMinimumOnly === true) {
        onde =
          onde === ''
            ? ' WHERE pt.stock_qty < pt.min_stock'
            : `${onde} AND pt.stock_qty < pt.min_stock`
      }

      // `NULLS LAST` nos DOIS sentidos, e é decisão: item sem preço não vale zero,
      // vale desconhecido, e nos dois extremos da ordenação ele é ruído — quem
      // ordena por valor quer ver o que vale mais, ou o que vale menos, e não o
      // que ninguém cadastrou.
      const { rows } = await req.db.query<{
        total_rows: string
        variant_id: string
        description: string
        quantity: string
        unit_price_cents: string | null
        value_cents: string | null
        min_stock: string
        product_group: string | null
        below_minimum: boolean
      }>(
        `SELECT count(*) OVER ()                                       AS total_rows,
                pt.variant_id,
                ${DESCRICAO_DA_VARIANTE}                               AS description,
                pt.stock_qty                                           AS quantity,
                pt.price_cents::text                                   AS unit_price_cents,
                round(pt.stock_qty * pt.price_cents)::text             AS value_cents,
                pt.min_stock                                           AS min_stock,
                tp.name                                                AS product_group,
                (pt.stock_qty < pt.min_stock)                          AS below_minimum
           ${JUNCAO_DO_PRODUTO}${onde}
          ORDER BY ${comNulosNoFim(recorte.ordem)}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      let onde2 = filtroDoEstoque(p2, consulta)
      if (consulta.belowMinimumOnly === true) {
        onde2 =
          onde2 === ''
            ? ' WHERE pt.stock_qty < pt.min_stock'
            : `${onde2} AND pt.stock_qty < pt.min_stock`
      }
      const { rows: resumo } = await req.db.query<{
        value_cents: string
        item_count: string
        below: string
        sem_preco: string
      }>(
        `SELECT coalesce(sum(round(pt.stock_qty * pt.price_cents)), 0)::text  AS value_cents,
                count(*)::text                                               AS item_count,
                count(*) FILTER (WHERE pt.stock_qty < pt.min_stock)::text     AS below,
                count(*) FILTER (WHERE pt.price_cents IS NULL)::text          AS sem_preco
           ${JUNCAO_DO_PRODUTO}${onde2}`,
        p2.valores,
      )

      return reply.send({
        asOf: agora,
        valuationBasis: 'sale_price',
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          valueCents: inteiro(resumo[0]?.value_cents ?? '0'),
          itemCount: inteiro(resumo[0]?.item_count ?? '0'),
          belowMinimumCount: inteiro(resumo[0]?.below ?? '0'),
          withoutPriceCount: inteiro(resumo[0]?.sem_preco ?? '0'),
        },
        rows: rows.map((l) => ({
          variantId: l.variant_id,
          description: l.description,
          productGroup: l.product_group,
          quantity: quantidade(l.quantity),
          unitPriceCents: inteiroOuNulo(l.unit_price_cents),
          valueCents: inteiroOuNulo(l.value_cents),
          minStock: quantidade(l.min_stock),
          belowMinimum: l.below_minimum,
        })),
      })
    },

    // ============= 8. quantidade / dias sem venda / última venda ==========
    GetStockAgingReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_PARADO,
        ordemPadrao: 'daysWithoutSale',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      const agora = new Date().toISOString()
      if (req.db === undefined) {
        return reply.send({
          asOf: agora,
          ...pagina,
          total: 0,
          summary: { itemCount: 0, neverSoldCount: 0, valueCents: 0 },
          rows: [],
        })
      }

      const minimo = consulta.minDaysWithoutSale ?? 0
      if (!Number.isInteger(minimo) || minimo < 0) {
        throw pedidoInvalido(
          `minDaysWithoutSale começa em 0; veio ${consulta.minDaysWithoutSale}.`,
          TIPO.generico,
        )
      }

      const p = new Parametros()
      const onde = filtroDoEstoque(p, consulta)
      const mMinimo = p.proximo(minimo)

      // **Quem NUNCA vendeu entra sempre**, qualquer que seja `minDaysWithoutSale`:
      // sem venda alguma não há dias a comparar, e filtrá-lo fora por `NULL` faria
      // o pior caso desaparecer do relatório dos piores casos. E ele fica no FIM
      // da ordenação (`NULLS LAST`) porque no topo enterraria os que já venderam e
      // pararam, que é onde mora a decisão de queima de estoque.
      //
      // `daysInStock` sai do PRIMEIRO movimento de estoque, e é ele que distingue
      // o item que nunca vendeu porque chegou ontem do que nunca vendeu em três
      // anos.
      const { rows } = await req.db.query<{
        total_rows: string
        variant_id: string
        description: string
        product_group: string | null
        quantity: string
        value_cents: string | null
        last_sale_at: string | null
        days_without_sale: string | null
        days_in_stock: string | null
      }>(
        `WITH ultima_venda AS (
           SELECT i.variant_id, max(o.issued_at) AS quando
             FROM order_items i
             JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
            WHERE o.status = 'active' AND o.issued_at IS NOT NULL
              AND i.variant_id IS NOT NULL
            GROUP BY i.variant_id
         ),
         entrada AS (
           SELECT m.variant_id, min(m.occurred_at) AS quando
             FROM stock_movements m
            WHERE m.delta > 0
            GROUP BY m.variant_id
         ),
         base AS (
           SELECT pt.variant_id,
                  ${DESCRICAO_DA_VARIANTE}                    AS description,
                  tp.name                                     AS product_group,
                  pt.stock_qty                                AS quantity,
                  round(pt.stock_qty * pt.price_cents)        AS value_cents,
                  u.quando                                    AS last_sale_at,
                  (CURRENT_DATE - u.quando)                   AS days_without_sale,
                  (CURRENT_DATE - e.quando::date)             AS days_in_stock
             ${JUNCAO_DO_PRODUTO}
             LEFT JOIN ultima_venda u ON u.variant_id = pt.variant_id
             LEFT JOIN entrada e      ON e.variant_id = pt.variant_id${onde}
         )
         SELECT count(*) OVER ()          AS total_rows,
                variant_id, description, product_group, quantity,
                value_cents::text         AS value_cents,
                last_sale_at::text        AS last_sale_at,
                days_without_sale::text   AS days_without_sale,
                days_in_stock::text       AS days_in_stock
           FROM base
          WHERE days_without_sale IS NULL OR days_without_sale >= ${mMinimo}
          ORDER BY ${comNulosNoFim(recorte.ordem)}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const onde2 = filtroDoEstoque(p2, consulta)
      const mMinimo2 = p2.proximo(minimo)
      const { rows: resumo } = await req.db.query<{
        item_count: string
        never_sold: string
        value_cents: string
      }>(
        `WITH ultima_venda AS (
           SELECT i.variant_id, max(o.issued_at) AS quando
             FROM order_items i
             JOIN orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
            WHERE o.status = 'active' AND o.issued_at IS NOT NULL
              AND i.variant_id IS NOT NULL
            GROUP BY i.variant_id
         ),
         base AS (
           SELECT pt.variant_id,
                  round(pt.stock_qty * pt.price_cents) AS value_cents,
                  (CURRENT_DATE - u.quando)            AS days_without_sale
             ${JUNCAO_DO_PRODUTO}
             LEFT JOIN ultima_venda u ON u.variant_id = pt.variant_id${onde2}
         )
         SELECT count(*)::text                                         AS item_count,
                count(*) FILTER (WHERE days_without_sale IS NULL)::text AS never_sold,
                coalesce(sum(value_cents), 0)::text                    AS value_cents
           FROM base
          WHERE days_without_sale IS NULL OR days_without_sale >= ${mMinimo2}`,
        p2.valores,
      )

      return reply.send({
        asOf: agora,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          itemCount: inteiro(resumo[0]?.item_count ?? '0'),
          neverSoldCount: inteiro(resumo[0]?.never_sold ?? '0'),
          valueCents: inteiro(resumo[0]?.value_cents ?? '0'),
        },
        rows: rows.map((l) => ({
          variantId: l.variant_id,
          description: l.description,
          productGroup: l.product_group,
          quantity: quantidade(l.quantity),
          valueCents: inteiroOuNulo(l.value_cents),
          lastSaleAt: l.last_sale_at,
          daysWithoutSale: inteiroOuNulo(l.days_without_sale),
          daysInStock: inteiroOuNulo(l.days_in_stock),
        })),
      })
    },

    // ============================== 9. orçamento × estoque ================
    GetQuoteVsStockReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const { de, ate } = exigirPeriodo(consulta)
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_ORCADO,
        ordemPadrao: 'shortageQuantity',
        descPadrao: true,
      })
      const pagina = paginaDe(consulta)
      if (req.db === undefined) {
        return reply.send({
          from: de,
          to: ate,
          ...pagina,
          total: 0,
          summary: { variantCount: 0, shortageCount: 0 },
          rows: [],
        })
      }

      const p = new Parametros()
      const mDe = p.proximo(de)
      const mAte = p.proximo(ate)
      const soFalta = consulta.shortageOnly === true

      // **Só orçamento ATIVO** — cancelado não promete nada — e **só linha com
      // variante do catálogo**: item digitado livre não tem saldo com que comparar,
      // e listá-lo com estoque zero diria "faltam 3" de algo que não é estocado.
      //
      // A soma dos orçamentos NÃO desconta o que já virou pedido, e é deliberado:
      // o pedido consome estoque por conta própria, e abater aqui esconderia o
      // compromisso duas vezes.
      //
      // `LEFT JOIN` no saldo: produto orçado que nem tem linha em `product_tenant`
      // tem saldo ZERO nesta empresa, e some da lista se o join for interno —
      // justamente o caso de falta total.
      const { rows } = await req.db.query<{
        total_rows: string
        variant_id: string
        description: string
        quoted_quantity: string
        stock_quantity: string
        shortage_quantity: string
        quote_count: string
      }>(
        `WITH orcado AS (
           SELECT qi.variant_id,
                  min(qi.description)          AS description,
                  sum(qi.quantity)             AS quoted_quantity,
                  count(DISTINCT qi.quote_id)  AS quote_count
             FROM quote_items qi
             JOIN quotes q ON q.tenant_id = qi.tenant_id AND q.id = qi.quote_id
            WHERE q.status = 'active' AND q.issued_at IS NOT NULL
              AND q.issued_at BETWEEN ${mDe} AND ${mAte}
              AND qi.variant_id IS NOT NULL
            GROUP BY qi.variant_id
         ),
         confronto AS (
           SELECT o.variant_id, o.description, o.quoted_quantity, o.quote_count,
                  coalesce(pt.stock_qty, 0)                                        AS stock_quantity,
                  greatest(o.quoted_quantity - coalesce(pt.stock_qty, 0), 0)        AS shortage_quantity
             FROM orcado o
             LEFT JOIN product_tenant pt ON pt.variant_id = o.variant_id
         )
         SELECT count(*) OVER ()      AS total_rows,
                variant_id, description,
                quoted_quantity, stock_quantity, shortage_quantity,
                quote_count::text     AS quote_count
           FROM confronto
          ${soFalta ? 'WHERE shortage_quantity > 0' : ''}
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const mDe2 = p2.proximo(de)
      const mAte2 = p2.proximo(ate)
      const { rows: resumo } = await req.db.query<{ variant_count: string; shortage: string }>(
        `WITH orcado AS (
           SELECT qi.variant_id, sum(qi.quantity) AS quoted_quantity
             FROM quote_items qi
             JOIN quotes q ON q.tenant_id = qi.tenant_id AND q.id = qi.quote_id
            WHERE q.status = 'active' AND q.issued_at IS NOT NULL
              AND q.issued_at BETWEEN ${mDe2} AND ${mAte2}
              AND qi.variant_id IS NOT NULL
            GROUP BY qi.variant_id
         )
         SELECT count(*)::text AS variant_count,
                count(*) FILTER (
                  WHERE o.quoted_quantity > coalesce(pt.stock_qty, 0)
                )::text       AS shortage
           FROM orcado o
           LEFT JOIN product_tenant pt ON pt.variant_id = o.variant_id`,
        p2.valores,
      )

      return reply.send({
        from: de,
        to: ate,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          variantCount: inteiro(resumo[0]?.variant_count ?? '0'),
          shortageCount: inteiro(resumo[0]?.shortage ?? '0'),
        },
        rows: rows.map((l) => ({
          variantId: l.variant_id,
          description: l.description,
          quotedQuantity: quantidade(l.quoted_quantity),
          stockQuantity: quantidade(l.stock_quantity),
          shortageQuantity: quantidade(l.shortage_quantity),
          quoteCount: inteiro(l.quote_count),
          sufficient: Number(l.shortage_quantity) === 0,
        })),
      })
    },

    // ========================= 10. aniversariantes do mês =================
    GetBirthdaysReport: async (req, reply) => {
      const consulta = req.query as ConsultaDeRelatorio
      const mes = consulta.month as number
      if (!Number.isInteger(mes) || mes < 1 || mes > 12) {
        throw pedidoInvalido(`month vai de 1 a 12; veio ${consulta.month}.`, TIPO.generico)
      }
      const recorte = recortarRelatorio(consulta, {
        campos: CAMPOS_ANIVERSARIO,
        ordemPadrao: 'day',
      })
      const pagina = paginaDe(consulta)
      if (req.db === undefined) {
        return reply.send({
          month: mes,
          ...pagina,
          total: 0,
          summary: { partnerCount: 0, withoutContactCount: 0 },
          rows: [],
        })
      }

      const p = new Parametros()
      const mMes = p.proximo(mes)
      const partes = [
        `pa.birth_date IS NOT NULL`,
        `extract(month FROM pa.birth_date) = ${mMes}`,
        `pa.active`,
        `pv.active`,
      ]
      if (consulta.role === 'customer') partes.push('pa.is_customer')
      if (consulta.role === 'supplier') partes.push('pa.is_supplier')
      if (consulta.role === 'professional') partes.push('pa.is_professional')
      const onde = partes.join(' AND ')

      // **Só os VINCULADOS à empresa ativa** (`partner_tenant`, que é a tabela com
      // RLS): `partners` é da ORGANIZAÇÃO e não tem política — sem esta junção, a
      // lista de aniversários de uma loja traria os clientes da outra, e seria o
      // único vazamento entre empresas do módulo inteiro.
      //
      // A IDADE é a que a pessoa COMPLETA neste aniversário, não a de hoje: quem
      // faz 40 no dia 28 tem de aparecer como 40 na lista aberta no dia 1º, senão
      // a mensagem sai com o número errado justamente na data redonda.
      const { rows } = await req.db.query<{
        total_rows: string
        partner_id: string
        name: string
        birth_date: string
        dia: string
        idade: string
        mobile_phone: string | null
        email: string | null
        is_customer: boolean
        is_professional: boolean
      }>(
        `SELECT count(*) OVER ()                                    AS total_rows,
                pa.id                                               AS partner_id,
                coalesce(nullif(pa.trade_name, ''), pa.legal_name)  AS name,
                pa.birth_date::text                                 AS birth_date,
                extract(day FROM pa.birth_date)::int::text          AS dia,
                (extract(year FROM CURRENT_DATE)
                 - extract(year FROM pa.birth_date))::int::text      AS idade,
                pa.mobile_phone, pa.email,
                pa.is_customer, pa.is_professional
           FROM partner_tenant pv
           JOIN partners pa ON pa.id = pv.partner_id
          WHERE ${onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${recorte.limite} OFFSET ${recorte.deslocamento}`,
        p.valores,
      )

      const p2 = new Parametros()
      const mMes2 = p2.proximo(mes)
      const partes2 = [
        `pa.birth_date IS NOT NULL`,
        `extract(month FROM pa.birth_date) = ${mMes2}`,
        `pa.active`,
        `pv.active`,
      ]
      if (consulta.role === 'customer') partes2.push('pa.is_customer')
      if (consulta.role === 'supplier') partes2.push('pa.is_supplier')
      if (consulta.role === 'professional') partes2.push('pa.is_professional')
      const { rows: resumo } = await req.db.query<{ total: string; sem_contato: string }>(
        `SELECT count(*)::text AS total,
                count(*) FILTER (
                  WHERE coalesce(nullif(pa.mobile_phone, ''), nullif(pa.email, '')) IS NULL
                )::text        AS sem_contato
           FROM partner_tenant pv
           JOIN partners pa ON pa.id = pv.partner_id
          WHERE ${partes2.join(' AND ')}`,
        p2.valores,
      )

      return reply.send({
        month: mes,
        ...pagina,
        total: inteiro(rows[0]?.total_rows ?? '0'),
        summary: {
          partnerCount: inteiro(resumo[0]?.total ?? '0'),
          withoutContactCount: inteiro(resumo[0]?.sem_contato ?? '0'),
        },
        rows: rows.map((l) => ({
          partnerId: l.partner_id,
          name: l.name,
          birthDate: l.birth_date,
          day: inteiro(l.dia),
          age: inteiro(l.idade),
          mobilePhone: l.mobile_phone,
          email: l.email,
          isCustomer: l.is_customer,
          isProfessional: l.is_professional,
        })),
      })
    },
  }
}
