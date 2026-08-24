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
 * **O recorte por empresa aparece onde `ProductVariantDto` aparece** — o detalhe
 * (`GET /api/products/{id}`) e as duas escritas de variante. É o objeto onde
 * preço, estoque e mínimo viajam, e a metade de baixo sai de `product_tenant`:
 * a única das três tabelas que a política do Postgres recorta. A listagem
 * mostra a metade do GRUPO; o detalhe e as escritas mostram as duas.
 *
 * Nenhuma consulta daqui escreve `WHERE tenant_id`: em `products` porque não há
 * o que recortar, em `product_tenant` porque quem recorta é a política, sobre a
 * empresa que a borda declarou na transação deste request — o `WITH CHECK` dela
 * é também o que garante que a linha GRAVADA pertence à empresa declarada.
 *
 * As regras de listagem (`{rows,total}`, página 1-based, teto de 100, whitelist
 * de `sortBy`/`filters`) moram em `src/core/listagem/` e são as mesmas de
 * parceiros. Segunda cópia da fronteira vira segunda fronteira: o dia em que
 * `filters` recusasse aqui e ignorasse lá, o defeito apareceria como lista larga
 * demais numa tela só.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
  TIPO,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'
// `ehLookupDoKind` mora em `pessoas/` desde a ficha do colaborador, e o
// comentário de lá prevê este dia: "quando um TERCEIRO recurso precisar dela,
// ela muda de casa para `catalogo/`". O produto é o terceiro — mas mudá-la
// agora tocaria `pessoas/` e `parceiros/`, fora da zona declarada nesta PR.
// Fica o import e o aviso; a mudança de casa é PR própria, e está no hub.
import { ehLookupDoKind } from '../pessoas/consulta.ts'
import { listarDoProduto as fornecedoresDoProduto } from './fornecedores.ts'
import { listarDoProduto as relacionadosDoProduto } from './relacionados.ts'

/**
 * A whitelist que o contrato publica para `/api/products` — uma só para `sortBy`
 * e `filters`. Nome em inglês porque é o nome que o front manda: traduzir aqui
 * quebraria a ordenação com 400 no primeiro clique de cabeçalho.
 */
export const CAMPOS: MapaDeCampos = {
  code: { coluna: 'p.code', variante: 'text' },
  description: { coluna: 'p.description', variante: 'text' },
  active: { coluna: 'p.active', variante: 'boolean' },
}

const BUSCA_EM = ['p.code', 'p.description'] as const

/**
 * As colunas do produto e de onde elas vêm — UMA cópia, usada pela listagem,
 * pelo detalhe e pelas escritas. Duas cópias divergiriam no primeiro campo
 * novo, e o defeito apareceria como coluna que existe na lista e some na tela
 * de cadastro.
 *
 * Os três `LEFT JOIN` são o par `id`+`name` que o contrato manda junto: a tela
 * mostra "Marca: Fulana" sem carregar a lista de apoio inteira para resolver três
 * colunas. `LEFT` e não `JOIN`: produto sem marca é produto, não linha sumida.
 *
 * `specs` é jsonb e o `pg` já o devolve parseado — a coluna existe desde a
 * migração `0017`, e antes dela o detalhe devolvia `null` fixo.
 */
const COLUNAS_DO_PRODUTO = `p.id, p.code, p.description, p.active,
       p.special_code, p.short_code,
       p.unit_in, p.unit_in_qty, p.unit_out, p.unit_out_qty,
       p.product_type_id, tipo.name  AS product_type_name,
       p.brand_id,        marca.name AS brand_name,
       p.factory_id,      fab.name   AS factory_name,
       p.specs`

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
  specs: Record<string, unknown> | null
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

type CorpoDeProduto = {
  code?: string | null
  description?: string | null
  active?: boolean | null
  specialCode?: string | null
  shortCode?: string | null
  unitIn?: string | null
  unitInQty?: string | null
  unitOut?: string | null
  unitOutQty?: string | null
  productTypeId?: string | null
  brandId?: string | null
  factoryId?: string | null
  specs?: Record<string, unknown> | null
}

type CorpoDeVariante = {
  finish?: string | null
  size?: string | null
  active?: boolean | null
  priceCents?: number | null
  minStock?: number | null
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
        // `/api/products` publica `filters` com a MESMA whitelist do `sortBy`.
        filtraveis: CAMPOS,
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
     * O detalhe — e a rota de LEITURA que mostra a metade por empresa do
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

      // As duas grades do vol. 01, publicadas pela web#326 e servidas aqui pela
      // primeira vez. **Só no DETALHE, e isso é do contrato:** `ProductDto` não
      // as tem, porque servi-las em cada linha de uma página de 50 produtos
      // custaria dois JOINs por linha para uma coluna que a listagem não mostra.
      //
      // As duas saem SEMPRE, `[]` inclusive — e é por isso que elas não estão
      // em `required` no contrato. Ausente significa "este servidor não serve a
      // grade"; `[]` significa "o produto não tem fornecedor cadastrado". A
      // partir daqui a primeira deixa de ser verdade sobre este servidor, e
      // omitir o array vazio devolveria a tela ao estado que o contrato reserva
      // para o servidor que ainda não implementou.
      //
      // Leitura só. `suppliers`/`relatedProducts` não existem em
      // `ProductWriteRequest`, e o `PUT` do produto substitui o registro
      // inteiro: publicar a escrita antes de a aba existir faria a primeira
      // gravação da tela de cadastro APAGAR uma grade que o operador nunca viu.
      // `definirDoProduto` das duas continua sem chamador HTTP de propósito.
      return reply.send({
        ...(await produtoPorId(cliente, id)),
        variants: await variantesDe(cliente, id),
        suppliers: await fornecedoresDoProduto(cliente, id),
        relatedProducts: await relacionadosDoProduto(cliente, id),
      })
    },

    /**
     * A escrita do cadastro do GRUPO. Não tem vínculo para criar: diferente de
     * parceiro, o produto não tem metade por empresa — o que é da empresa
     * (preço, estoque, mínimo) vive na VARIANTE, não aqui.
     */
    CreateProduct: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const corpo = req.body as CorpoDeProduto

      conferirProduto(corpo)
      const codigo = (corpo.code as string).trim()
      await conferirCodigoLivre(cliente, codigo, null)
      await conferirApoiosDoProduto(cliente, corpo)

      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO products (code, description, active,
                               special_code, short_code,
                               unit_in, unit_in_qty, unit_out, unit_out_qty,
                               product_type_id, brand_id, factory_id, specs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        valoresDoProduto(corpo, codigo),
      )
      return reply.code(201).send(await produtoPorId(cliente, rows[0]?.id as string))
    },

    UpdateProduct: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeProduto

      if (!(await existeProduto(cliente, id))) throw naoEncontrado('Produto não encontrado.')
      conferirProduto(corpo)
      const codigo = (corpo.code as string).trim()
      await conferirCodigoLivre(cliente, codigo, id)
      await conferirApoiosDoProduto(cliente, corpo)

      // `PUT` substitui o registro INTEIRO: campo ausente é campo apagado, e é
      // por isso que TODOS os campos entram no `SET` — a mesma regra de
      // parceiros. Fazer merge aqui transformaria "limpar o código especial"
      // numa operação impossível.
      await cliente.query(
        `UPDATE products
            SET code = $2, description = $3, active = $4,
                special_code = $5, short_code = $6,
                unit_in = $7, unit_in_qty = $8, unit_out = $9, unit_out_qty = $10,
                product_type_id = $11, brand_id = $12, factory_id = $13, specs = $14,
                updated_at = now()
          WHERE id = $1`,
        [id, ...valoresDoProduto(corpo, codigo)],
      )
      return reply.send(await produtoPorId(cliente, id))
    },

    /**
     * A variante é do GRUPO; `priceCents`/`minStock` do corpo são da EMPRESA
     * ATIVA e descem para `product_tenant`. Os dois níveis no mesmo corpo são o
     * desenho do contrato, não um atalho — ver o cabeçalho do arquivo.
     */
    CreateVariant: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const { productId } = req.params as { productId: string }
      const corpo = req.body as CorpoDeVariante

      if (!(await existeProduto(cliente, productId))) {
        throw naoEncontrado('Produto não encontrado.')
      }
      conferirVariante(corpo)
      await conferirVarianteLivre(cliente, productId, corpo, null)

      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO product_variants (product_id, finish, size, active)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [productId, (corpo.finish as string).trim(), (corpo.size as string).trim(), corpo.active],
      )
      const id = rows[0]?.id as string
      await gravarPrecoDaEmpresa(cliente, empresa, id, corpo)
      return reply.code(201).send(await variantePorId(cliente, productId, id))
    },

    UpdateVariant: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const { productId, id } = req.params as { productId: string; id: string }
      const corpo = req.body as CorpoDeVariante

      // O par (productId, id) é conferido JUNTO: variante que existe mas
      // pertence a outro produto é 404, e não 404-de-produto seguido de update
      // na variante errada — o caminho do pedido é quem diz de qual produto
      // esta variante pode ser filha.
      if (!(await existeVariante(cliente, productId, id))) {
        throw naoEncontrado('Variante não encontrada.')
      }
      conferirVariante(corpo)
      await conferirVarianteLivre(cliente, productId, corpo, id)

      await cliente.query(
        `UPDATE product_variants
            SET finish = $2, size = $3, active = $4, updated_at = now()
          WHERE id = $1`,
        [id, (corpo.finish as string).trim(), (corpo.size as string).trim(), corpo.active],
      )
      await gravarPrecoDaEmpresa(cliente, empresa, id, corpo)
      return reply.send(await variantePorId(cliente, productId, id))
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
  return rows.map(paraDtoDeVariante)
}

/** A mesma leitura de `variantesDe`, para UMA variante — resposta das escritas. */
async function variantePorId(
  cliente: PoolClient,
  produtoId: string,
  varianteId: string,
): Promise<Record<string, unknown>> {
  const { rows } = await cliente.query<LinhaDeVariante>(
    `SELECT v.id, v.finish, v.size, v.active,
            pt.price_cents, pt.stock_qty, pt.min_stock
       FROM product_variants v
       LEFT JOIN product_tenant pt ON pt.variant_id = v.id
      WHERE v.id = $1 AND v.product_id = $2`,
    [varianteId, produtoId],
  )
  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Variante não encontrada.')
  return paraDtoDeVariante(linha)
}

function paraDtoDeVariante(linha: LinhaDeVariante): Record<string, unknown> {
  return {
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
  }
}

/**
 * Preço e mínimo DA EMPRESA ATIVA — e nunca o estoque.
 *
 * `stock_qty` não aparece em nenhum dos dois comandos: estoque é escrito por
 * movimentações (outro módulo), e `VariantWriteRequest` nem tem o campo.
 *
 * Sem `tenant_id` em WHERE nem em conflito: quem recorta é a política sobre o
 * GUC da transação, e o `WITH CHECK` garante que a linha gravada é da empresa
 * declarada. Escrever o filtro aqui daria a impressão de que é ele que protege.
 */
async function gravarPrecoDaEmpresa(
  cliente: PoolClient,
  empresa: string,
  varianteId: string,
  corpo: CorpoDeVariante,
): Promise<void> {
  const preco = corpo.priceCents ?? null
  const minimo = corpo.minStock ?? null
  if (preco === null && minimo === null) {
    // Dois nulos = "esta empresa não precificou". Linha inexistente NÃO nasce:
    // é a AUSÊNCIA dela que faz o DTO sair com os três nulls no `LEFT JOIN`.
    // Linha existente perde os dois valores (o `PUT` substitui inteiro) mas
    // sobrevive — é ela quem carrega o estoque. `min_stock` é `NOT NULL` no
    // banco, então o null do contrato vira o default 0 quando há linha.
    await cliente.query(
      `UPDATE product_tenant SET price_cents = NULL, min_stock = 0, updated_at = now()
        WHERE variant_id = $1`,
      [varianteId],
    )
    return
  }
  await cliente.query(
    `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, min_stock)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, variant_id) DO UPDATE
        SET price_cents = EXCLUDED.price_cents,
            min_stock = EXCLUDED.min_stock,
            updated_at = now()`,
    [empresa, varianteId, preco, minimo ?? 0],
  )
}

/** O cadastro do GRUPO existe? Produto não tem recorte — a pergunta é esta mesma. */
async function existeProduto(cliente: PoolClient, id: string): Promise<boolean> {
  const { rows } = await cliente.query('SELECT 1 FROM products WHERE id = $1', [id])
  return rows[0] !== undefined
}

async function existeVariante(
  cliente: PoolClient,
  produtoId: string,
  varianteId: string,
): Promise<boolean> {
  const { rows } = await cliente.query(
    'SELECT 1 FROM product_variants WHERE id = $1 AND product_id = $2',
    [varianteId, produtoId],
  )
  return rows[0] !== undefined
}

/** O código é único no GRUPO desde a `0005` — o índice existe, o 409 é daqui. */
async function conferirCodigoLivre(
  cliente: PoolClient,
  codigo: string,
  ignorandoId: string | null,
): Promise<void> {
  const { rows } = await cliente.query<{ id: string }>(
    'SELECT id FROM products WHERE code = $1 AND ($2::uuid IS NULL OR id <> $2)',
    [codigo, ignorandoId],
  )
  if (rows[0] !== undefined) {
    // Sem membro de extensão: o contrato não declara nenhum para produto, e o
    // serializador apagaria em silêncio o que não está no `ProblemDetails`.
    throw conflito('Código de produto já cadastrado no grupo.', TIPO.codigoJaCadastrado)
  }
}

/** Acabamento × tamanho é único por produto — o índice existe, o 409 é daqui. */
async function conferirVarianteLivre(
  cliente: PoolClient,
  produtoId: string,
  corpo: CorpoDeVariante,
  ignorandoId: string | null,
): Promise<void> {
  const { rows } = await cliente.query<{ id: string }>(
    `SELECT id FROM product_variants
      WHERE product_id = $1 AND finish = $2 AND size = $3
        AND ($4::uuid IS NULL OR id <> $4)`,
    [produtoId, corpo.finish?.trim(), corpo.size?.trim(), ignorandoId],
  )
  if (rows[0] !== undefined) {
    throw conflito('Já existe variante com este acabamento e tamanho neste produto.')
  }
}

/** Quantidade em string decimal, 3 casas — o formato que o contrato declara. */
const QUANTIDADE = /^\d+(\.\d{1,3})?$/

function conferirProduto(corpo: CorpoDeProduto): void {
  const erros: ErroDeCampo[] = []
  if (!corpo.code?.trim()) {
    erros.push({ path: 'code', message: 'Informe o código.' })
  }
  if (!corpo.description?.trim()) {
    erros.push({ path: 'description', message: 'Informe a descrição.' })
  }
  // O schema do contrato declara os três obrigatórios como `["null", ...]`:
  // chave presente, valor anulável. Null num obrigatório de NEGÓCIO é 400 com
  // `fields[]`, não 500 de violação de `NOT NULL` no banco.
  if (corpo.active === null || corpo.active === undefined) {
    erros.push({ path: 'active', message: 'Informe se o produto está ativo.' })
  }
  // A coluna é `numeric(18,3)` e recusaria texto com 500 — quem diz QUAL campo
  // falhou é `fields[]`, e a string validada é gravada como veio: no contrato
  // ela É o formato, não o transporte.
  for (const [campo, valor] of [
    ['unitInQty', corpo.unitInQty],
    ['unitOutQty', corpo.unitOutQty],
  ] as const) {
    const limpo = vazioVira(valor)
    if (limpo !== null && !QUANTIDADE.test(limpo)) {
      erros.push({ path: campo, message: 'Quantidade em decimal com até 3 casas.' })
    }
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/**
 * Os `kind` das três listas de apoio do produto. Constantes e não literais
 * soltos: o mesmo nome viaja para `catalog_lookups`, para o vocabulário de
 * escrita de `lookups.ts` e para o combo do front, e um erro de digitação aqui
 * viraria "não encontrada" para toda gravação, sem dizer por quê.
 */
const KIND_DO_TIPO = 'TIPO_PRODUTO'
const KIND_DA_MARCA = 'MARCA'
const KIND_DA_FABRICA = 'FABRICA'

/**
 * OS TRÊS APOIOS DO PRODUTO — tipo, marca e fábrica.
 *
 * Mesma guarda que `conferirApoios` faz por `categoryId` no parceiro, e pela
 * mesma razão, escrita lá: *"chave errada tem de ser 400 com o campo apontado —
 * não 500 de violação vinda do banco"*. Aqui faltavam as DUAS metades, e cada
 * uma falhava de um jeito (medido contra o par local, `edef47f`):
 *
 * - **uuid inexistente → 500.** A FK da `0001` recusa, mas a violação chega crua
 *   ao cliente como `Erro interno.`, no meio de uma gravação que o operador não
 *   tem como consertar sem saber qual campo errou.
 * - **uuid do kind ERRADO → 200, gravado.** A FK só garante que o uuid existe em
 *   `catalog_lookups`; ela não distingue um `SETOR` de uma `MARCA`. Um id de
 *   setor em `brandId` era aceito nos três campos, e a ficha imprimia
 *   "Administrativo" como Marca do produto. Este é o pior dos dois: tem cara de
 *   dado, não de erro.
 *
 * As três em PARALELO — são idas independentes, e encadeá-las triplicaria a
 * latência da escrita por nada. Mesmo padrão do parceiro.
 */
async function conferirApoiosDoProduto(cliente: PoolClient, corpo: CorpoDeProduto): Promise<void> {
  const apoios = [
    {
      path: 'productTypeId',
      id: corpo.productTypeId ?? null,
      kind: KIND_DO_TIPO,
      oque: 'Tipo de produto',
    },
    { path: 'brandId', id: corpo.brandId ?? null, kind: KIND_DA_MARCA, oque: 'Marca' },
    { path: 'factoryId', id: corpo.factoryId ?? null, kind: KIND_DA_FABRICA, oque: 'Fábrica' },
  ] as const

  const ok = await Promise.all(
    apoios.map((a) => (a.id === null ? true : ehLookupDoKind(cliente, a.id, a.kind))),
  )

  const erros: ErroDeCampo[] = []
  apoios.forEach((a, i) => {
    // Uma frase só para "não existe" e "é de outra lista": do lado de fora as
    // duas são a mesma coisa — o id que a tela mandou não serve NESTE campo —, e
    // dizer qual das duas é entregaria ao cliente que o uuid existe em outro
    // kind, que é informação da organização e não da resposta.
    if (!ok[i]) erros.push({ path: a.path, message: `${a.oque} não encontrada para este campo.` })
  })
  if (erros.length > 0) throw camposInvalidos(erros)
}

function conferirVariante(corpo: CorpoDeVariante): void {
  const erros: ErroDeCampo[] = []
  if (!corpo.finish?.trim()) {
    erros.push({ path: 'finish', message: 'Informe o acabamento.' })
  }
  if (!corpo.size?.trim()) {
    erros.push({ path: 'size', message: 'Informe o tamanho.' })
  }
  if (corpo.active === null || corpo.active === undefined) {
    erros.push({ path: 'active', message: 'Informe se a variante está ativa.' })
  }
  // `priceCents`/`minStock` nulos são VÁLIDOS: é a empresa dizendo "não
  // precifiquei". O que não pode é preço negativo — a coluna tem CHECK, e sem
  // esta linha a violação chegaria ao operador como 500.
  if (corpo.priceCents !== null && corpo.priceCents !== undefined && corpo.priceCents < 0) {
    erros.push({ path: 'priceCents', message: 'O preço não pode ser negativo.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

function valoresDoProduto(corpo: CorpoDeProduto, codigo: string): unknown[] {
  return [
    codigo,
    (corpo.description as string).trim(),
    corpo.active,
    vazioVira(corpo.specialCode),
    vazioVira(corpo.shortCode),
    vazioVira(corpo.unitIn),
    vazioVira(corpo.unitInQty),
    vazioVira(corpo.unitOut),
    vazioVira(corpo.unitOutQty),
    corpo.productTypeId ?? null,
    corpo.brandId ?? null,
    corpo.factoryId ?? null,
    // O objeto já foi validado pelo schema do glue; a coluna jsonb guarda o
    // texto, e o `pg` devolve parseado na leitura.
    corpo.specs == null ? null : JSON.stringify(corpo.specs),
  ]
}

/** String em branco vira `null` — o mesmo motivo de parceiros: `''` guardado
 *  é lixo que a tela teria de distinguir de "sem valor". */
function vazioVira(valor: string | null | undefined): string | null {
  const limpo = valor?.trim()
  return limpo ? limpo : null
}

function numeroOuNulo(valor: string | null): number | null {
  return valor === null ? null : Number(valor)
}

async function produtoPorId(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const { rows } = await cliente.query<LinhaDeProduto>(
    `SELECT ${COLUNAS_DO_PRODUTO} ${DO_PRODUTO} WHERE p.id = $1`,
    [id],
  )
  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Produto não encontrado.')
  return paraDto(linha)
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
    specs: linha.specs,
  }
}
