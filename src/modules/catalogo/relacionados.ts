/**
 * Produtos relacionados — kit e sugestão, e a regra que os separa.
 *
 * **A quantidade É o discriminador**, e isso é decisão de modelagem escrita na
 * `0052`: quantidade preenchida = KIT (o item entra no documento junto, nesta
 * quantidade por unidade do pai); quantidade nula = SUGESTÃO (a tela oferece, o
 * vendedor decide). Não há coluna de tipo, porque um enum de dois valores
 * duplicaria o que a quantidade já diz — e duas verdades sobre a mesma coisa
 * divergem na primeira gravação que atualizar uma e esquecer a outra.
 *
 * `ehKit` existe para que essa leitura tenha UM lugar. Espalhada, ela vira
 * `quantity != null` escrito em cinco arquivos, e o quinto escreve
 * `quantity > 0`, que é a mesma coisa até o dia em que não é.
 *
 * Sem rota, como `fornecedores.ts` — ver o cabeçalho de lá para o porquê e para
 * o que isso custa (nada aqui grava `audit_log`).
 */

import type { PoolClient } from 'pg'
import { camposInvalidos, type ErroDeCampo, naoEncontrado } from '../../core/http/problema.ts'

/** Uma linha da grade, na forma em que a tela a edita. */
export type EntradaDeRelacionado = {
  relatedProductId?: string | null
  /** Texto porque `numeric` viaja como texto — ver `paraQuantidade`. */
  quantity?: string | number | null
  sortOrder?: number | null
}

/** Uma linha da grade, como sai do banco — com o que a tela mostra. */
export type ProdutoRelacionado = {
  id: string
  relatedProductId: string
  relatedProductCode: string
  relatedProductDescription: string
  quantity: string | null
  sortOrder: number
}

/**
 * Kit ou sugestão? A pergunta tem uma resposta e um lugar.
 *
 * `null` é sugestão. Qualquer quantidade gravada é kit — o banco já recusa zero
 * e negativo (`ck_product_related_quantidade_positiva`), então aqui não há o que
 * conferir além da presença.
 */
export function ehKit(linha: { quantity: string | null }): boolean {
  return linha.quantity !== null
}

/** A grade do produto, na ordem que a tela mostra. */
export async function listarDoProduto(
  cliente: PoolClient,
  productId: string,
): Promise<ProdutoRelacionado[]> {
  const { rows } = await cliente.query<ProdutoRelacionado>(
    `SELECT pr.id,
            pr.related_product_id AS "relatedProductId",
            p.code                AS "relatedProductCode",
            p.description         AS "relatedProductDescription",
            pr.quantity,
            pr.sort_order         AS "sortOrder"
       FROM product_related pr
       JOIN products p ON p.id = pr.related_product_id
      WHERE pr.product_id = $1
      ORDER BY pr.sort_order, p.description`,
    [productId],
  )
  return rows
}

/**
 * SUBSTITUI a grade inteira — semântica de PUT do contrato, mesmo motivo de
 * `fornecedores.definirDoProduto`.
 *
 * As recusas, todas antes de escrever:
 *
 * 1. `relatedProductId` ausente;
 * 2. o produto relacionado não existe;
 * 3. **ele é o próprio produto** — kit de si mesmo é recursão infinita, e o
 *    `CHECK` do banco também recusa: a recusa daqui é a que diz qual linha;
 * 4. o mesmo produto duas vezes — duas quantidades para o mesmo item;
 * 5. quantidade zero, negativa ou que não é número. **`0` é a que engana:** um
 *    kit "de zero unidades" passa na tela e leva nada para o documento.
 *
 * O que NÃO se recusa aqui: kit que aponta para produto que também é kit. A
 * expansão em cascata não existe ainda — quando existir, é ela que precisa de um
 * teto de profundidade, e recusar hoje impediria um cadastro legítimo por causa
 * de uma regra que ainda não foi escrita.
 */
export async function definirDoProduto(
  cliente: PoolClient,
  productId: string,
  entradas: readonly EntradaDeRelacionado[],
): Promise<ProdutoRelacionado[]> {
  const { rowCount } = await cliente.query('SELECT 1 FROM products WHERE id = $1', [productId])
  if (rowCount === 0) throw naoEncontrado('Produto não encontrado.')

  const erros: ErroDeCampo[] = []
  const vistos = new Set<string>()
  const quantidades: (string | null)[] = []

  for (const [i, entrada] of entradas.entries()) {
    const relacionado = (entrada.relatedProductId ?? '').trim()
    quantidades.push(null)

    if (!relacionado) {
      erros.push({
        path: `relatedProducts[${i}].relatedProductId`,
        message: 'Informe o produto relacionado.',
      })
      continue
    }
    if (relacionado === productId) {
      erros.push({
        path: `relatedProducts[${i}].relatedProductId`,
        message: 'O produto não pode ser relacionado a si mesmo.',
      })
      continue
    }
    if (vistos.has(relacionado)) {
      erros.push({
        path: `relatedProducts[${i}].relatedProductId`,
        message: 'Este produto já está na grade.',
      })
      continue
    }
    vistos.add(relacionado)

    const quantidade = paraQuantidade(entrada.quantity)
    if (quantidade === 'invalida') {
      erros.push({
        path: `relatedProducts[${i}].quantity`,
        message: 'Quantidade do kit tem de ser maior que zero. Deixe vazio para sugestão.',
      })
      continue
    }
    quantidades[i] = quantidade
  }

  if (vistos.size > 0) {
    const { rows } = await cliente.query<{ id: string }>(
      'SELECT id FROM products WHERE id = ANY($1::uuid[])',
      [[...vistos]],
    )
    const existentes = new Set(rows.map((r) => r.id))
    for (const [i, entrada] of entradas.entries()) {
      const relacionado = (entrada.relatedProductId ?? '').trim()
      if (!relacionado || !vistos.has(relacionado)) continue
      if (!existentes.has(relacionado)) {
        erros.push({
          path: `relatedProducts[${i}].relatedProductId`,
          message: 'Produto relacionado não encontrado.',
        })
      }
    }
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  await cliente.query('DELETE FROM product_related WHERE product_id = $1', [productId])

  for (const [i, entrada] of entradas.entries()) {
    await cliente.query(
      `INSERT INTO product_related (product_id, related_product_id, quantity, sort_order)
       VALUES ($1, $2, $3, $4)`,
      [productId, (entrada.relatedProductId ?? '').trim(), quantidades[i], entrada.sortOrder ?? i],
    )
  }

  return listarDoProduto(cliente, productId)
}

/**
 * A quantidade que o corpo mandou, pronta para o `numeric(18,3)`.
 *
 * Texto e não `number` na ida ao banco: `numeric` viaja como texto no driver
 * `pg`, e converter para `Number` no caminho traria o float que o projeto veta
 * em toda parte — aqui não é dinheiro, mas o motivo é o mesmo (0.1 + 0.2).
 *
 * Vazio, nulo e ausente são a MESMA coisa: sugestão. `'invalida'` é o que sobra —
 * zero, negativo e o que não é número.
 */
function paraQuantidade(valor: string | number | null | undefined): string | null | 'invalida' {
  if (valor === null || valor === undefined || valor === '') return null
  const numero = Number(valor)
  if (!Number.isFinite(numero) || numero <= 0) return 'invalida'
  return String(valor).trim()
}
