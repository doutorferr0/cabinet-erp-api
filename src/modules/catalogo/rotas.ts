/**
 * `/api/products` — o catálogo da ORGANIZAÇÃO, e o recorte que reaparece nele.
 *
 * **Desde a migração `0005` a LISTAGEM não é recortada por empresa**, e é decisão
 * de modelagem, não descuido: o contrato não tem um único campo de empresa em
 * `ProductWriteRequest`, e `VariantWriteRequest` leva `priceCents` e `minStock` —
 * os dois níveis no mesmo corpo. Catálogo é do grupo; preço, estoque e mínimo são
 * da empresa, e moram em `product_tenant`. Duas empresas do mesmo grupo vendem o
 * mesmo pendente por preços diferentes sem digitar o cadastro duas vezes.
 *
 * **O recorte por empresa é `GET /api/products/{id}`**, e não por acaso: é a
 * única rota do contrato que devolve `ProductVariantDto`, o objeto onde preço,
 * estoque e mínimo viajam. A listagem mostra a metade do GRUPO; o detalhe mostra
 * as duas, e a de baixo sai de `product_tenant` — a única das duas tabelas que a
 * política do Postgres recorta.
 *
 * Nenhuma consulta daqui escreve `WHERE tenant_id`: em `products` porque não há o
 * que recortar, em `product_tenant` porque quem recorta é a política, sobre a
 * empresa que a borda declarou na transação deste request.
 *
 * As regras de listagem (`{rows,total}`, página 1-based, teto de 100, whitelist
 * de `sortBy`/`filters`) moram em `src/core/listagem/` e são as mesmas de
 * parceiros. Segunda cópia da fronteira vira segunda fronteira: o dia em que
 * `filters` recusasse aqui e ignorasse lá, o defeito apareceria como lista larga
 * demais numa tela só.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { naoEncontrado, semEmpresaAtiva } from '../../core/http/problema.ts'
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

/**
 * As colunas do produto e de onde elas vêm — UMA cópia, usada pela listagem e
 * pelo detalhe. Duas cópias divergiriam no primeiro campo novo, e o defeito
 * apareceria como coluna que existe na lista e some na tela de cadastro.
 *
 * Os três `LEFT JOIN` são o par `id`+`name` que o contrato manda junto: a tela
 * mostra "Marca: Fulana" sem carregar a lista de apoio inteira para resolver três
 * colunas. `LEFT` e não `JOIN`: produto sem marca é produto, não linha sumida.
 */
const COLUNAS_DO_PRODUTO = `p.id, p.code, p.description, p.active,
       p.special_code, p.short_code,
       p.unit_in, p.unit_in_qty, p.unit_out, p.unit_out_qty,
       p.product_type_id, tipo.name  AS product_type_name,
       p.brand_id,        marca.name AS brand_name,
       p.factory_id,      fab.name   AS factory_name`

const DO_PRODUTO = `FROM products p
       LEFT JOIN catalog_lookups tipo  ON tipo.id  = p.product_type_id
       LEFT JOIN catalog_lookups marca ON marca.id = p.brand_id
       LEFT JOIN catalog_lookups fab   ON fab.id   = p.factory_id`

type LinhaDeProduto = {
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
}

/**
 * A variante do GRUPO com os números DA EMPRESA pendurados.
 *
 * `pg` devolve `bigint` e `numeric` como string — os dois chegam aqui em texto e
 * saem convertidos, porque é isso que o contrato declara em `ProductVariantDto`
 * (`priceCents` inteiro, `stockQty`/`minStock` número). É o oposto de
 * `unitInQty`, que o contrato declara STRING: lá a string é o formato, aqui é
 * só o transporte.
 */
type LinhaDeVariante = {
  id: string
  finish: string
  size: string
  active: boolean
  price_cents: string | null
  stock_qty: string | null
  min_stock: string | null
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
      const { rows } = await req.db.query<LinhaDeProduto & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS_DO_PRODUTO}
           ${DO_PRODUTO}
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

    /**
     * O detalhe — e a ÚNICA rota que hoje mostra a metade por empresa do
     * catálogo.
     *
     * | pedido | resposta | por quê |
     * |---|---|---|
     * | sem empresa ativa | **409** | o recurso EXIGE empresa; ver abaixo |
     * | id que não existe | **404** | |
     * | id que existe, sem preço nesta empresa | **200** com os números `null` | catálogo é do grupo; trabalhar com o item é escolha da empresa |
     *
     * **Não há 404 de "existe no grupo, mas não é sua"** — o contrário de
     * parceiro, e a diferença é a modelagem: o cadastro de parceiro é do grupo e
     * o VÍNCULO decide quem enxerga, então lá devolver o cadastro sem vínculo
     * abriria a carteira da vizinha. Produto é catálogo compartilhado de
     * propósito: as empresas do grupo veem o mesmo item, e o que uma não pode
     * ver da outra é preço e estoque — que não vêm, porque a política não os
     * devolve.
     */
    GetProduct: async (req, reply) => {
      // 409 e não "produto sem variantes": o detalhe por id exige empresa, é o
      // código que o contrato declara para esta operação, e o front o trata como
      // pendência de AÇÃO (escolher empresa), não como pedido malformado.
      //
      // Aqui a escolha é MAIS deliberada do que na listagem. O produto em si é
      // dado da organização e daria para servi-lo sem empresa nenhuma — mas
      // metade de `ProductDetailDto` é `variants[]`, e `ProductVariantDto` exige
      // `priceCents`, `stockQty` e `minStock`. Servir a tela de cadastro com
      // todos eles nulos, sem dizer por quê, faria o operador ler "produto sem
      // preço" onde a verdade é "sessão sem empresa".
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }

      const { rows } = await cliente.query<LinhaDeProduto>(
        `SELECT ${COLUNAS_DO_PRODUTO} ${DO_PRODUTO} WHERE p.id = $1`,
        [id],
      )
      const produto = rows[0]
      if (produto === undefined) throw naoEncontrado('Produto não encontrado.')

      return reply.send({
        ...paraDto(produto),
        // A ficha técnica (`ProductSpecs`) é `products.specs jsonb` no desenho, e
        // a coluna ainda NÃO existe — nenhuma migração a criou. `null` é a
        // resposta honesta enquanto isso: o contrato define `null` como "produto
        // sem nenhuma medida cadastrada", e é literalmente o caso de todo
        // produto aqui. Vira dado de verdade quando a escrita do produto entrar.
        specs: null,
        variants: await variantesDe(cliente, id),
      })
    },
  }
}

/**
 * As variantes do produto com os números da empresa ativa.
 *
 * `LEFT JOIN` e não `JOIN`: variante sem linha em `product_tenant` é variante que
 * ESTA empresa ainda não precificou — ela continua existindo no catálogo do
 * grupo, e o contrato já reserva `null` nos três campos para dizer isso. Um
 * `JOIN` faria a variante sumir da tela, e sumir é o modo de falha que ninguém
 * percebe.
 *
 * O `ON` não menciona `tenant_id`. Não é esquecimento: `product_tenant` está sob
 * `FORCE ROW LEVEL SECURITY` e a política já recortou a tabela para a empresa que
 * a borda declarou nesta transação. Repetir o filtro aqui daria a impressão de
 * que é ELE que protege — e no dia em que alguém o apagasse por parecer
 * redundante, ninguém saberia dizer se a proteção foi junto.
 *
 * `ORDER BY` explícito porque sem ele o Postgres devolve na ordem física: as
 * variantes trocariam de lugar entre dois `GET` do mesmo produto.
 */
async function variantesDe(
  cliente: PoolClient,
  produtoId: string,
): Promise<Record<string, unknown>[]> {
  const { rows } = await cliente.query<LinhaDeVariante>(
    `SELECT v.id, v.finish, v.size, v.active,
            pt.price_cents, pt.stock_qty, pt.min_stock
       FROM product_variants v
       LEFT JOIN product_tenant pt ON pt.variant_id = v.id
      WHERE v.product_id = $1
      ORDER BY v.finish, v.size`,
    [produtoId],
  )
  return rows.map((linha) => ({
    id: linha.id,
    finish: linha.finish,
    size: linha.size,
    active: linha.active,
    // Dinheiro em CENTAVOS, inteiro — o `bigint` do banco chega em string e o
    // contrato quer `integer`. `Number` aqui é seguro e continua sendo: o teto
    // de 2^53 centavos é dinheiro que este ERP não vê.
    priceCents: numeroOuNulo(linha.price_cents),
    stockQty: numeroOuNulo(linha.stock_qty),
    minStock: numeroOuNulo(linha.min_stock),
  }))
}

function numeroOuNulo(valor: string | null): number | null {
  return valor === null ? null : Number(valor)
}

/** Recurso que exige empresa e não tem uma na sessão. A borda deixou passar a
 *  leitura de propósito — quem decide entre vazio e 409 é o handler. */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

function paraDto(linha: LinhaDeProduto): Record<string, unknown> {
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
