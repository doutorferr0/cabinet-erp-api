/**
 * `GET /api/products` — a primeira listagem real do Cabinet.
 *
 * O que a torna diferente de uma listagem qualquer: **ela não escreve
 * `WHERE tenant_id`**. Quem recorta é a política do Postgres, sobre a empresa que
 * a borda declarou na transação deste request. Se alguém acrescentar o `WHERE`
 * por hábito, não muda o resultado — e se alguém esquecer, também não. Esse é o
 * ponto inteiro da Etapa 0.
 *
 * As regras de listagem são do contrato e não são negociáveis aqui:
 * `{rows, total}` · `page` começa em 1 · `pageSize` tem teto 100 · `sortBy` fora
 * da whitelist é **400**, nunca ordenação silenciosamente ignorada.
 */

import type { RouteHandlerMethod } from 'fastify'
import { pedidoInvalido, TIPO } from '../../core/http/problema.ts'

/**
 * Whitelist de ordenação — é a MESMA que o contrato publica para `filters`.
 * Nome em inglês porque é o nome que o front manda: traduzir aqui quebraria a
 * ordenação com 400 no primeiro clique de cabeçalho.
 */
const ORDENAVEIS: Record<string, string> = {
  code: 'p.code',
  description: 'p.description',
  active: 'p.active',
}

const PAGINA_PADRAO = 1
const TAMANHO_PADRAO = 50
const TAMANHO_MAXIMO = 100

type Consulta = {
  q?: string
  sortBy?: string
  sortDesc?: boolean
  page?: number
  pageSize?: number
}

type Linha = {
  id: string
  code: string
  description: string
  active: boolean
  special_code: string | null
  short_code: string | null
  unit_in: string | null
  unit_in_qty: string | null
  unit_out: string | null
  unit_out_qty: string | null
  product_type_id: string | null
  product_type_name: string | null
  brand_id: string | null
  brand_name: string | null
  factory_id: string | null
  factory_name: string | null
  total: string
}

export function rotasDeCatalogo(): Record<string, RouteHandlerMethod> {
  return {
    ListProducts: async (req, reply) => {
      const { q, sortBy, sortDesc, page, pageSize } = req.query as Consulta

      const coluna = ORDENAVEIS[sortBy ?? 'code']
      if (coluna === undefined) {
        throw pedidoInvalido(
          `Não dá para ordenar por \`${sortBy}\`. Aceitos: ${Object.keys(ORDENAVEIS).join(', ')}.`,
          TIPO.ordenacaoInvalida,
        )
      }

      // Sem empresa ativa a leitura devolve vazio, por decisão do contrato: é o
      // operador recém-criado, sem vínculo nenhum. Erro aqui seria tela quebrada
      // para quem não fez nada errado. Repare que não há conexão aberta neste
      // caminho — a borda nem chega a pegar uma.
      if (req.db === undefined) {
        return reply.send({ rows: [], total: 0 })
      }

      const pagina = Math.max(PAGINA_PADRAO, page ?? PAGINA_PADRAO)
      const tamanho = Math.min(TAMANHO_MAXIMO, Math.max(1, pageSize ?? TAMANHO_PADRAO))
      const busca = q?.trim() ? `%${q.trim()}%` : null

      const { rows } = await req.db.query<Linha>(
        `SELECT p.id, p.code, p.description, p.active,
                p.special_code, p.short_code,
                p.unit_in, p.unit_in_qty, p.unit_out, p.unit_out_qty,
                p.product_type_id, tipo.name  AS product_type_name,
                p.brand_id,        marca.name AS brand_name,
                p.factory_id,      fab.name   AS factory_name,
                count(*) OVER () AS total
           FROM products p
           LEFT JOIN catalog_lookups tipo  ON tipo.id  = p.product_type_id
           LEFT JOIN catalog_lookups marca ON marca.id = p.brand_id
           LEFT JOIN catalog_lookups fab   ON fab.id   = p.factory_id
          WHERE $1::text IS NULL OR p.code ILIKE $1 OR p.description ILIKE $1
          ORDER BY ${coluna} ${sortDesc ? 'DESC' : 'ASC'}, p.code ASC
          LIMIT $2 OFFSET $3`,
        [busca, tamanho, (pagina - 1) * tamanho],
      )

      return reply.send({
        rows: rows.map(paraDto),
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí
        // o total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },
  }
}

function paraDto(linha: Linha): Record<string, unknown> {
  return {
    id: linha.id,
    code: linha.code,
    description: linha.description,
    active: linha.active,
    specialCode: linha.special_code,
    shortCode: linha.short_code,
    unitIn: linha.unit_in,
    // `numeric` chega do `pg` como string, e é assim que o contrato quer:
    // quantidade tem 3 casas e `double` perde centésimo.
    unitInQty: linha.unit_in_qty,
    unitOut: linha.unit_out,
    unitOutQty: linha.unit_out_qty,
    productTypeId: linha.product_type_id,
    productTypeName: linha.product_type_name,
    brandId: linha.brand_id,
    brandName: linha.brand_name,
    factoryId: linha.factory_id,
    factoryName: linha.factory_name,
  }
}
