/**
 * `/api/catalog-lookups` — as listas de apoio da ORGANIZAÇÃO, numa tabela só
 * (ADR-011): `kind` diz qual das 19 listas, `code` é o código do legado e
 * `name` é o que o combo mostra. Uma tabela por domínio seriam 19 tabelas
 * quase idênticas.
 *
 * Global de propósito, como `employees`: marca e tipo de produto são do grupo,
 * não da empresa. Não há `tenant_id` nem RLS, e nenhuma consulta daqui escreve
 * `WHERE tenant_id` — não há o que recortar.
 *
 * `kind` é parâmetro PRÓPRIO do contrato (`?kind=MARCA`), não `filters`: kind
 * que não existe devolve lista vazia, não 400 — o combo de um cadastro novo
 * pergunta antes de a lista existir, e vazio é a resposta honesta. E o
 * contrato NÃO declara `filters` nesta rota: só `q`, `kind`, `sortBy`,
 * `sortDesc`, `page`, `pageSize` chegam ao `recortar`; o resto não existe.
 *
 * Sem empresa ativa é `{rows:[],total:0}` — semântica de listagem do contrato,
 * que aqui não declara 409. A recusa por pedido malformado (`sortBy` fora da
 * whitelist, `pageSize` acima de 100) vale mesmo sem empresa: o recorte é
 * calculado ANTES de olhar a sessão, senão o mesmo pedido errado responderia
 * 400 numa sessão e 200 vazio na outra.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * A whitelist de `sortBy` — os campos do DTO, que são os nomes que viajam.
 * `sort_order` existe na tabela (a ordem dos combos do legado) mas NÃO entra:
 * o contrato não o expõe no `CatalogLookupDto`, e whitelist é do que o front
 * pode pedir, não do que a tabela tem.
 */
const CAMPOS: MapaDeCampos = {
  kind: { coluna: 'kind', variante: 'text' },
  name: { coluna: 'name', variante: 'text' },
  active: { coluna: 'active', variante: 'boolean' },
}

/** O combo procura pelo que mostra. `code` é do legado, não da tela. */
const BUSCA_EM = ['name'] as const

type LinhaDeLookup = {
  id: string
  kind: string
  name: string
  active: boolean
}

export function rotasDeLookups(): Record<string, RouteHandlerMethod> {
  return {
    ListCatalogLookups: async (req, reply) => {
      const pedido = req.query as PedidoDeLista & { kind?: string }
      const recorte = recortar(pedido, {
        campos: CAMPOS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'name',
        // `kind` entra como condição fixa porque é parâmetro de primeiro nível
        // do contrato, não filtro do vocabulário `filters` — e por AQUI, com
        // bind, nunca interpolado.
        fixas: (p) => (pedido.kind ? [`kind = ${p.proximo(pedido.kind)}`] : []),
      })
      // Sem empresa ativa a listagem devolve vazio — ver o cabeçalho. Nem
      // conexão é aberta: a borda deixou passar de propósito.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeLookup & { total: string }>(
        `SELECT count(*) OVER () AS total, id, kind, name, active
           FROM catalog_lookups
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows,
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí
        // o total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },
  }
}
