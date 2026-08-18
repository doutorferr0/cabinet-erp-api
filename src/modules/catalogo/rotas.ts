/**
 * `GET /api/products` — o catálogo da ORGANIZAÇÃO.
 *
 * **Desde a migração `0005` esta listagem NÃO é recortada por empresa**, e é
 * decisão de modelagem, não descuido: o contrato não tem um único campo de
 * empresa em `ProductWriteRequest`, e `VariantWriteRequest` leva `priceCents` e
 * `minStock` — os dois níveis no mesmo corpo. Catálogo é do grupo; preço, estoque
 * e mínimo são da empresa, e moram em `product_tenant`. Duas empresas do mesmo
 * grupo vendem o mesmo pendente por preços diferentes sem digitar o cadastro duas
 * vezes.
 *
 * Ela continua sem escrever `WHERE tenant_id` — só que agora porque não há o que
 * recortar aqui. O recorte reaparece inteiro em `ProductVariantDto`, que sai de
 * `product_tenant` e é onde a política do Postgres age.
 *
 * As regras de listagem (`{rows,total}`, página 1-based, teto de 100, whitelist
 * de `sortBy`/`filters`) moram em `src/core/listagem/` e são as mesmas de
 * parceiros. Segunda cópia da fronteira vira segunda fronteira: o dia em que
 * `filters` recusasse aqui e ignorasse lá, o defeito apareceria como lista larga
 * demais numa tela só.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * A whitelist que o contrato publica para `/api/products` — uma só para `sortBy`
 * e `filters`. Nome em inglês porque é o nome que o front manda: traduzir aqui
 * quebraria a ordenação com 400 no primeiro clique de cabeçalho.
 */
const CAMPOS: MapaDeCampos = {
  code: { coluna: 'p.code', variante: 'text' },
  description: { coluna: 'p.description', variante: 'text' },
  active: { coluna: 'p.active', variante: 'boolean' },
}

const BUSCA_EM = ['p.code', 'p.description'] as const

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
      // Sem empresa ativa a leitura devolve vazio, por decisão do contrato: é o
      // operador recém-criado, sem vínculo nenhum. Erro aqui seria tela quebrada
      // para quem não fez nada errado.
      //
      // Depois da `0005` isto virou POLÍTICA, e não consequência: o catálogo é da
      // organização e tecnicamente daria para servi-lo sem empresa. Não servimos
      // — quem não tem empresa não tem contexto de operação, e a semântica do
      // contrato para listagem sem empresa ativa é lista vazia. Repare que não há
      // conexão aberta neste caminho: a borda nem chega a pegar uma.
      //
      // O recorte é calculado ANTES, de propósito: `sortBy` inválido é 400 mesmo
      // sem empresa, senão o mesmo pedido errado responderia 400 numa sessão e
      // 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'code',
      })
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<Linha>(
        `SELECT count(*) OVER () AS total,
                p.id, p.code, p.description, p.active,
                p.special_code, p.short_code,
                p.unit_in, p.unit_in_qty, p.unit_out, p.unit_out_qty,
                p.product_type_id, tipo.name  AS product_type_name,
                p.brand_id,        marca.name AS brand_name,
                p.factory_id,      fab.name   AS factory_name
           FROM products p
           LEFT JOIN catalog_lookups tipo  ON tipo.id  = p.product_type_id
           LEFT JOIN catalog_lookups marca ON marca.id = p.brand_id
           LEFT JOIN catalog_lookups fab   ON fab.id   = p.factory_id
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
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
