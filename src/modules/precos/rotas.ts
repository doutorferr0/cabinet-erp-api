/**
 * `/api/price-indexes` e `/api/table-prices/{variantId}` — os DOIS fatores que
 * este trilho serve.
 *
 * O terceiro é `/api/cost-profiles` (as deduções da compra), publicado pela
 * `web#335` e ainda em **501**: ele é a metade CUSTO, com os 33 campos restantes,
 * a árvore fiscal de sete ramos e a simulação de lucro. A TABELA dele entra na
 * `0082` porque o índice aponta para ela; os handlers são do trilho de custo.
 *
 * O segundo NÃO é `/api/variants/{variantId}/table-prices`, embora a tabela pese
 * na variante: a matriz de permissão casa por PREFIXO, e sob o caminho aninhado a
 * exigência de preço seria inalcançável — quem movimenta estoque passaria a
 * editar preço. O argumento inteiro está em `src/core/http/classificacao.ts`.
 *
 * ## Por que os três exigem a MESMA permissão
 *
 * `precos:gerenciar`, e não uma para cada. Tabela, índice e deduções são os três
 * fatores do mesmo número: proteger dois deixando o terceiro aberto não protege
 * nada, porque quem edita a tabela move o preço final exatamente como quem edita
 * o índice. Seriam três checkboxes que só funcionam marcados juntos.
 *
 * Isto não é operação de atendimento — o índice decide o preço de TODA peça
 * daquele fornecedor, em todo orçamento que vier depois. Quem vende usa o preço;
 * quem o define responde pela margem da casa.
 *
 * ## O que este módulo NÃO faz
 *
 * **Não repreça documento existente.** Mudar índice ou tabela não reescreve
 * orçamento gravado: a linha CONGELA `unit_price_cents` na emissão, e repreçar é
 * ação própria e explícita — o "Atualizar Valores" do legado, trilho P11/G10.
 * Sem essa separação, corrigir um índice mudaria em silêncio o total de todo
 * orçamento em aberto, e ninguém saberia dizer por quê.
 *
 * **Não calcula custo nem margem.** Quem os decompõe é `CostSimulationDto`, do
 * outro lado. O que sai daqui é preço de venda.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * A whitelist de ordenação, cobrada por IGUALDADE contra o contrato.
 *
 * `supplierName` vem da JUNÇÃO com `partners` e é a ordem natural da tela — o
 * operador procura o fornecedor pelo nome, não pelo uuid. `indexValue` entra
 * porque "quais fornecedores rendem mais margem" é pergunta real, e ordenar um
 * inteiro escalado é ordenar inteiro.
 *
 * `costProfileName` fica FORA: ordenar por um campo que vem de uma junção
 * OPCIONAL põe metade das linhas num empate de nulos, e o operador leria isso
 * como lista fora de ordem.
 */
export const CAMPOS_DO_INDICE: MapaDeCampos = {
  supplierName: { coluna: 'p.legal_name', variante: 'text' },
  indexValue: { coluna: 'i.index_value', variante: 'number' },
  active: { coluna: 'i.active', variante: 'boolean' },
}

/** `q` procura pelo nome do fornecedor, que é o que o operador decorou. */
const BUSCA_EM = ['p.legal_name'] as const

type LinhaDeIndice = {
  id: string
  supplier_id: string
  supplier_name: string | null
  cost_profile_id: string | null
  cost_profile_name: string | null
  index_value: number
  active: boolean
}

const COLUNAS_DO_INDICE =
  'i.id, i.supplier_id, p.legal_name AS supplier_name, ' +
  'i.cost_profile_id, cp.name AS cost_profile_name, i.index_value, i.active'

/**
 * A junção do perfil é `LEFT`, porque `cost_profile_id` é NULÁVEL de propósito:
 * fornecedor sem cascata e sem crédito existe às dezenas no legado. `JOIN` seco
 * sumiria com esses índices da listagem — o defeito apareceria como "cadastrei e
 * não aparece".
 */
const DE_INDICE =
  'FROM price_indexes i ' +
  'JOIN partners p ON p.id = i.supplier_id ' +
  'LEFT JOIN cost_profiles cp ON cp.id = i.cost_profile_id'

type CorpoDeIndice = {
  supplierId?: string | null
  costProfileId?: string | null
  indexValue?: number | null
  active?: boolean | null
}

type CorpoDeTabelas = {
  prices?: Array<{ supplierId?: string | null; tablePriceCents?: number | null }> | null
}

export function rotasDePrecos(): Record<string, RouteHandlerMethod> {
  return {
    ListPriceIndexes: async (req, reply) => {
      // O recorte é calculado ANTES de olhar a sessão: `sortBy` inválido é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400 numa
      // sessão e 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS_DO_INDICE,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'supplierName',
      })
      // Sem empresa ativa a LISTAGEM devolve vazio — semântica inegociável do
      // contrato, e o operador recém-criado ainda sem vínculo é o caso real.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeIndice & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS_DO_INDICE}
           ${DE_INDICE}
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows: rows.map(indiceParaDto),
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí o
        // total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },

    CreatePriceIndex: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const campos = await conferirIndice(cliente, req.body as CorpoDeIndice, null)

      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO price_indexes
           (tenant_id, supplier_id, cost_profile_id, index_value, active)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [empresa, ...valoresDoIndice(campos)],
      )
      return reply.code(201).send(await lerIndice(cliente, rows[0]?.id as string))
    },

    /** `PUT` substitui a linha INTEIRA: campo ausente NÃO preserva o anterior. */
    UpdatePriceIndex: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }

      // Existe NESTA empresa? A política responde — o `SELECT` já sai recortado,
      // então o índice da empresa vizinha é 404 e não 403. "Não existe" e "existe
      // no grupo, mas esta empresa não o enxerga" são a mesma resposta de
      // propósito, como no depósito e no serviço.
      const achado = await cliente.query('SELECT 1 FROM price_indexes WHERE id = $1', [id])
      if (achado.rowCount === 0) throw naoEncontrado('Índice não encontrado.')

      const campos = await conferirIndice(cliente, req.body as CorpoDeIndice, id)

      await cliente.query(
        `UPDATE price_indexes
            SET supplier_id = $2, cost_profile_id = $3, index_value = $4, active = $5,
                updated_at = now()
          WHERE id = $1`,
        [id, ...valoresDoIndice(campos)],
      )
      return reply.send(await lerIndice(cliente, id))
    },

    ListVariantTablePrices: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { variantId } = req.params as { variantId: string }
      await exigirVariante(cliente, variantId)
      return reply.send(await lerTabelas(cliente, variantId))
    },

    /**
     * `PUT` substitui a lista INTEIRA — o fornecedor que não veio deixa de ter
     * tabela para esta variante.
     *
     * `DELETE` + `INSERT` e não `UPSERT` com "apaga o que sobrou": as duas fazem
     * o mesmo, e a primeira diz o que faz. A transação é a do request — a borda a
     * abriu, e é dentro dela que o `GRANT` de `DELETE` desta tabela vale.
     */
    ReplaceVariantTablePrices: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const { variantId } = req.params as { variantId: string }
      await exigirVariante(cliente, variantId)

      const linhas = await conferirTabelas(cliente, req.body as CorpoDeTabelas)

      await cliente.query('DELETE FROM variant_table_prices WHERE variant_id = $1', [variantId])
      for (const linha of linhas) {
        await cliente.query(
          `INSERT INTO variant_table_prices
             (tenant_id, variant_id, supplier_id, table_price_cents)
           VALUES ($1,$2,$3,$4)`,
          [empresa, variantId, linha.supplier_id, linha.table_price_cents],
        )
      }

      return reply.send(await lerTabelas(cliente, variantId))
    },
  }
}

// --- leitura ------------------------------------------------------------------

/**
 * UMA leitura para os três caminhos que devolvem índice.
 *
 * As escritas releem em vez de usar `RETURNING`: o DTO carrega `supplierName` e
 * `costProfileName`, que vêm de junção, e um `RETURNING` teria de ser embrulhado
 * num `WITH` que repete a junção — duas formas de montar o mesmo objeto, e a
 * segunda envelhece quando alguém acrescenta um campo só numa delas.
 */
async function lerIndice(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const { rows } = await cliente.query<LinhaDeIndice>(
    `SELECT ${COLUNAS_DO_INDICE} ${DE_INDICE} WHERE i.id = $1`,
    [id],
  )
  return indiceParaDto(rows[0] as LinhaDeIndice)
}

async function lerTabelas(
  cliente: PoolClient,
  variantId: string,
): Promise<Array<Record<string, unknown>>> {
  // `supplier_code` vem de `product_suppliers` (0052), pela junção com o PRODUTO
  // da variante: é o código da peça no fornecedor, a língua em que o comprador
  // confere a lista de preços que chegou. `LEFT JOIN` porque a tabela de preço
  // pode existir para fornecedor que ainda não foi declarado no produto — e
  // esconder a linha por causa de um código ausente seria esconder um preço.
  const { rows } = await cliente.query<{
    supplier_id: string
    supplier_name: string
    supplier_code: string | null
    table_price_cents: string | number
  }>(
    `SELECT tp.supplier_id, p.legal_name AS supplier_name,
            ps.supplier_code, tp.table_price_cents
       FROM variant_table_prices tp
       JOIN partners p ON p.id = tp.supplier_id
       JOIN product_variants v ON v.id = tp.variant_id
       LEFT JOIN product_suppliers ps
              ON ps.product_id = v.product_id AND ps.supplier_id = tp.supplier_id
      WHERE tp.variant_id = $1
      ORDER BY p.legal_name`,
    [variantId],
  )
  return rows.map((linha) => ({
    supplierId: linha.supplier_id,
    supplierName: linha.supplier_name,
    supplierCode: linha.supplier_code,
    tablePriceCents: Number(linha.table_price_cents),
  }))
}

/**
 * A variante existe? `product_variants` é cadastro da ORGANIZAÇÃO — não há
 * política a recortá-la —, então esta é a única das conferências deste arquivo
 * que pergunta pela EXISTÊNCIA e não pela visibilidade.
 */
async function exigirVariante(cliente: PoolClient, id: string): Promise<void> {
  const { rowCount } = await cliente.query('SELECT 1 FROM product_variants WHERE id = $1', [id])
  if (rowCount === 0) throw naoEncontrado('Variante não encontrada.')
}

// --- escrita ------------------------------------------------------------------

type CamposDoIndice = {
  supplier_id: string
  cost_profile_id: string | null
  index_value: number
  active: boolean
}

/** Na MESMA ordem dos `$2..$5` das duas escritas — uma cópia só. */
function valoresDoIndice(c: CamposDoIndice): unknown[] {
  return [c.supplier_id, c.cost_profile_id, c.index_value, c.active]
}

/**
 * O corpo inteiro, e devolve as colunas prontas para gravar.
 *
 * `exceto` é o id da própria linha no `PUT` — sem ele, o `PUT` que não mexe no
 * fornecedor recusaria a si mesmo com 409.
 *
 * **Todos os problemas saem juntos em `fields[]`**: um erro por requisição faria
 * quem digitou descobrir os quatro campos em quatro tentativas.
 */
async function conferirIndice(
  cliente: PoolClient,
  corpo: CorpoDeIndice,
  exceto: string | null,
): Promise<CamposDoIndice> {
  const erros: ErroDeCampo[] = []

  const fornecedor = corpo.supplierId ?? null
  if (fornecedor === null) {
    erros.push({ path: 'supplierId', message: 'Escolha o fornecedor do índice.' })
  } else {
    await conferirFornecedor(cliente, fornecedor, 'supplierId', erros)
  }

  // `> 0` e não `>= 0`: índice zero zeraria em silêncio o preço de toda peça
  // daquele fornecedor. `10000` (1,0000) passa de propósito — é venda pelo
  // líquido de compra, e são 11 fornecedores reais assim no legado.
  const indice = corpo.indexValue ?? 0
  if (!Number.isInteger(indice) || indice <= 0) {
    erros.push({
      path: 'indexValue',
      message: 'O índice é inteiro maior que zero (4 casas implícitas: 25600 = 2,5600).',
    })
  }

  // O perfil tem de existir NESTA empresa e ser DO MESMO fornecedor. A segunda
  // metade é a que importa: a FK composta só garante que o perfil é da empresa
  // certa, e apontar para o perfil de OUTRO fornecedor faria a peça ser
  // precificada com um desconto que ninguém negociou para ela — sem erro em
  // lugar nenhum, só com o preço errado.
  const perfil = corpo.costProfileId ?? null
  if (perfil !== null && fornecedor !== null) {
    const { rows } = await cliente.query<{ supplier_id: string }>(
      'SELECT supplier_id FROM cost_profiles WHERE id = $1',
      [perfil],
    )
    const dono = rows[0]?.supplier_id
    if (dono === undefined) {
      erros.push({
        path: 'costProfileId',
        message: 'Perfil de custo não encontrado nesta empresa.',
      })
    } else if (dono !== fornecedor) {
      erros.push({
        path: 'costProfileId',
        message: 'Este perfil de custo é de outro fornecedor.',
      })
    }
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  // Fornecedor que já tem índice é 409, e não um segundo cadastro: dois índices
  // para o mesmo fornecedor deixariam o preço depender de qual linha a consulta
  // encontrasse primeiro. A única do banco é a garantia; esta conferência existe
  // para a recusa sair como 409 legível em vez de 500 de violação de constraint.
  //
  // **`about:blank` e não `codigo-ja-cadastrado`**, apesar de ser o mesmo formato
  // de violação. Aquela URN tem título canônico "Código já cadastrado", e o que
  // está repetido aqui é o FORNECEDOR — o operador leria um rótulo sobre um campo
  // que ele não preencheu. URN nova também não se justifica: o precedente é o 409
  // de nome repetido em `/api/catalog-lookups`, que fica no genérico "porque a
  // tela não tem saída própria a oferecer", e aqui é o mesmo caso — a listagem já
  // mostra o índice daquele fornecedor.
  const repetido =
    exceto === null
      ? await cliente.query('SELECT 1 FROM price_indexes WHERE supplier_id = $1', [fornecedor])
      : await cliente.query('SELECT 1 FROM price_indexes WHERE supplier_id = $1 AND id <> $2', [
          fornecedor,
          exceto,
        ])
  if (repetido.rowCount !== 0) {
    throw conflito('Este fornecedor já tem índice nesta empresa.')
  }

  return {
    supplier_id: fornecedor as string,
    cost_profile_id: perfil,
    index_value: indice,
    active: corpo.active ?? true,
  }
}

/**
 * A lista inteira de tabelas, conferida de uma vez.
 *
 * Fornecedor repetido é 400 e não "o último ganha": duas tabelas para o mesmo par
 * fariam o preço depender da ordem do array, e a chave primária recusaria de
 * qualquer jeito — com um 500 de violação em vez de um campo apontado.
 */
async function conferirTabelas(
  cliente: PoolClient,
  corpo: CorpoDeTabelas,
): Promise<Array<{ supplier_id: string; table_price_cents: number }>> {
  const erros: ErroDeCampo[] = []
  const lista = corpo.prices ?? []
  const vistos = new Set<string>()
  const linhas: Array<{ supplier_id: string; table_price_cents: number }> = []

  for (const [i, linha] of lista.entries()) {
    const onde = (campo: string) => `prices.${i}.${campo}`
    const fornecedor = linha.supplierId ?? null
    let valido = true

    if (fornecedor === null) {
      erros.push({ path: onde('supplierId'), message: 'Escolha o fornecedor da tabela.' })
      valido = false
    } else if (vistos.has(fornecedor)) {
      erros.push({
        path: onde('supplierId'),
        message: 'Este fornecedor aparece duas vezes na lista.',
      })
      valido = false
    } else {
      vistos.add(fornecedor)
      await conferirFornecedor(cliente, fornecedor, onde('supplierId'), erros)
    }

    // Preço de tabela ZERO é legítimo — peça em bonificação —, negativo não é.
    const preco = linha.tablePriceCents ?? 0
    if (!Number.isInteger(preco) || preco < 0) {
      erros.push({
        path: onde('tablePriceCents'),
        message: 'O preço de tabela vai em centavos, inteiro e não negativo.',
      })
      valido = false
    }

    if (valido) linhas.push({ supplier_id: fornecedor as string, table_price_cents: preco })
  }

  if (erros.length > 0) throw camposInvalidos(erros)
  return linhas
}

/**
 * O fornecedor tem de ser visível NESTA empresa e ter o papel.
 *
 * `partner_tenant` está sob a política, então o cadastro do grupo sem vínculo
 * aqui não serve — seria precificar com o fornecedor que só a empresa vizinha
 * atende. Mesma consulta de `conferirCliente` no orçamento, mais o `is_supplier`:
 * índice pendurado num cliente precificaria peça com o multiplicador de quem
 * compra da gente.
 */
async function conferirFornecedor(
  cliente: PoolClient,
  id: string,
  caminho: string,
  erros: ErroDeCampo[],
): Promise<void> {
  const { rows } = await cliente.query<{ is_supplier: boolean }>(
    `SELECT p.is_supplier FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id
      WHERE pt.partner_id = $1`,
    [id],
  )
  const achado = rows[0]
  if (achado === undefined) {
    erros.push({ path: caminho, message: 'Fornecedor não encontrado nesta empresa.' })
  } else if (!achado.is_supplier) {
    erros.push({ path: caminho, message: 'Este parceiro não tem o papel de fornecedor.' })
  }
}

/** Recurso que EXIGE empresa e não tem uma na sessão — 409, como o contrato. */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

function indiceParaDto(linha: LinhaDeIndice): Record<string, unknown> {
  return {
    id: linha.id,
    supplierId: linha.supplier_id,
    supplierName: linha.supplier_name,
    costProfileId: linha.cost_profile_id,
    costProfileName: linha.cost_profile_name,
    indexValue: linha.index_value,
    active: linha.active,
  }
}
