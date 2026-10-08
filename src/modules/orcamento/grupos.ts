/**
 * O DESCONTO POR GRUPO DE PRODUTO — o terceiro valor de `Ven_TipoDesc`.
 *
 * Mora aqui, e não em `rotas.ts`, pelo mesmo motivo de `servicos.ts`: os dois
 * documentos de venda usam a MESMA regra, e regra de fronteira em duas cópias
 * vira duas fronteiras. O dia em que o orçamento recusar grupo repetido e o
 * pedido aceitar, o defeito aparece como um pedido cujo rodapé soma duas vezes o
 * mesmo grupo — e ninguém procura no lugar certo.
 *
 * ## O que este arquivo NÃO faz
 *
 * **Não calcula.** A aritmética é de `calculo.ts`, junto das outras duas — é lá
 * que o modo `general` e o modo `group` compartilham "a linha vale o bruto", e
 * separar as contas em dois arquivos seria pedir que divergissem. Aqui entra o
 * que o corpo mandou, sai o que se grava.
 *
 * **Não confere o TETO.** Passar de 10% (`Par_LimitDescCli`) deixou de ser corpo
 * inválido na fase 1 das permissões especiais: virou exceção que alguém pode ter
 * poder para autorizar. Quem julga é `especiais.ts`, e é lá que
 * `groupDiscounts.<n>.discountPercent` aparece — o caminho MAIS TRAFEGADO dos
 * três, porque é por ele que a operação real desconta.
 */

import type { PoolClient } from 'pg'
import type { ErroDeCampo } from '../../core/http/problema.ts'
import { DESCONTO_TOTAL, type DescontoDeGrupo, type ModoDeDesconto } from './calculo.ts'

/**
 * As duas tabelas, e o par (tabela, coluna do documento) que as separa. Mapa
 * FECHADO, como em `servicos.ts`: nome de tabela nunca se monta a partir de
 * texto que veio de fora.
 */
const TABELA = {
  quote: { linhas: 'quote_group_discounts', documento: 'quote_id' },
  order: { linhas: 'order_group_discounts', documento: 'order_id' },
} as const

export type Documento = keyof typeof TABELA

/** Uma linha de `groupDiscounts` na escrita: o grupo e o percentual, e mais nada. */
export type GrupoDoCorpo = { productGroupId?: string; discountPercent?: number }

/** Uma linha pronta para o `INSERT`, com tudo que o servidor decidiu. */
export type GrupoParaGravar = {
  productGroupId: string
  productGroupName: string
  discountPercent: number
  subtotalCents: bigint
  discountCents: bigint
  totalCents: bigint
  /** Em MILÉSIMOS — vira `numeric(18,3)` na gravação. */
  quantidadeMilesimos: bigint
}

/** Uma linha como ela está gravada. */
export type LinhaDeGrupo = {
  product_group_id: string
  product_group_name: string
  discount_percent: number
  subtotal_cents: string
  discount_cents: string
  total_cents: string
  quantity: string
}

/** O que `conferirGrupos` devolve: o que vai para a conta, e o que vai no carimbo. */
export type GruposConferidos = {
  paraCalculo: DescontoDeGrupo[]
  nomes: Map<string, string>
  percentuais: Map<string, bigint>
}

/**
 * As linhas de `groupDiscounts`, conferidas contra o catálogo.
 *
 * **O grupo tem de existir, ser do kind `GRUPO_PRODUTO` e estar ATIVO** — e é
 * daqui que sai o nome congelado. Deixar o nome vir do corpo seria deixar o
 * cliente escrever o que o documento vai dizer que descontou; aceitar um id
 * qualquer faria a FK reclamar depois, com uma mensagem que a tela não sabe onde
 * pendurar.
 *
 * **`groupDiscounts` fora do modo `group` é 400, e não lista ignorada.** É a
 * mesma decisão que já vale para desconto de item no modo `general`: aparar em
 * silêncio faria o operador ver o desconto sumir sem nada explicar.
 *
 * **Lista VAZIA no modo `group` é aceita.** É o operador que escolheu o modo
 * antes de abrir a janela de desconto, e o `PUT` que substitui o documento
 * reenvia tudo de qualquer jeito — recusar transformaria um documento a meio
 * caminho em erro. O resultado é um documento sem desconto nenhum, que é
 * exatamente o que ele é.
 */
export async function conferirGrupos(
  cliente: PoolClient,
  lista: readonly GrupoDoCorpo[],
  modo: ModoDeDesconto,
  erros: ErroDeCampo[],
): Promise<GruposConferidos> {
  if (modo !== 'group') {
    if (lista.length > 0) {
      erros.push({
        path: 'groupDiscounts',
        message: 'Desconto por grupo só vale no modo `group`.',
      })
    }
    return { paraCalculo: [], nomes: new Map(), percentuais: new Map() }
  }

  const vistos = new Set<string>()
  const paraCalculo: DescontoDeGrupo[] = []
  const percentuais = new Map<string, bigint>()

  lista.forEach((grupo, i) => {
    const onde = (campo: string) => `groupDiscounts.${i}.${campo}`
    const id = grupo.productGroupId
    if (!id) {
      erros.push({ path: onde('productGroupId'), message: 'Linha de desconto sem grupo.' })
      return
    }
    // O contrato manda o 400 apontar esta linha: duas do mesmo grupo não dizem
    // qual desconto vale, e a PK só reclamaria depois, em 500.
    if (vistos.has(id)) {
      erros.push({
        path: onde('productGroupId'),
        message: 'Este grupo já tem desconto no documento.',
      })
      return
    }
    const desconto = BigInt(grupo.discountPercent ?? 0)
    if (desconto < 0n || desconto > DESCONTO_TOTAL) {
      erros.push({ path: onde('discountPercent'), message: 'Desconto vai de 0 a 100%.' })
      return
    }
    vistos.add(id)
    percentuais.set(id, desconto)
    paraCalculo.push({ productGroupId: id, descontoDoGrupo: desconto })
  })

  if (paraCalculo.length === 0) return { paraCalculo, nomes: new Map(), percentuais }

  const nomes = await nomesDosGrupos(
    cliente,
    paraCalculo.map((g) => g.productGroupId),
  )
  paraCalculo.forEach((grupo, i) => {
    if (nomes.has(grupo.productGroupId)) return
    erros.push({
      path: `groupDiscounts.${i}.productGroupId`,
      message: 'Grupo de produto não encontrado ou inativo.',
    })
  })
  return { paraCalculo, nomes, percentuais }
}

/**
 * Os nomes dos grupos que existem, são do kind certo e estão ATIVOS.
 *
 * Devolve mapa e não contagem: quem chama precisa saber QUAIS faltaram para
 * apontar o `fields[]` na linha certa. `catalog_lookups` é da organização — sem
 * `tenant_id`, sem recorte de política — e por isso a consulta não menciona
 * empresa.
 */
async function nomesDosGrupos(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await cliente.query<{ id: string; name: string }>(
    `SELECT id, name FROM catalog_lookups
      WHERE id = ANY($1::uuid[]) AND kind = 'GRUPO_PRODUTO' AND active`,
    [[...ids]],
  )
  return new Map(rows.map((linha) => [linha.id, linha.name]))
}

/**
 * O que o cálculo produziu, casado com o que o catálogo disse — pronto para o
 * `INSERT`. Só chamado quando `conferirGrupos` não deixou erro: os `as string`
 * são o que essa ordem garante.
 */
export function resolverGrupos(
  totais: ReadonlyArray<{
    productGroupId: string
    subtotalCents: bigint
    discountCents: bigint
    totalCents: bigint
    quantidadeMilesimos: bigint
  }>,
  conferidos: GruposConferidos,
): GrupoParaGravar[] {
  return totais.map((grupo) => ({
    ...grupo,
    productGroupName: conferidos.nomes.get(grupo.productGroupId) as string,
    discountPercent: Number(conferidos.percentuais.get(grupo.productGroupId)),
  }))
}

/** Apaga o carimbo inteiro — o `PUT` substitui o documento, não casa linha a linha. */
export async function apagarGrupos(
  cliente: PoolClient,
  documento: Documento,
  id: string,
): Promise<void> {
  const { linhas, documento: coluna } = TABELA[documento]
  await cliente.query(`DELETE FROM ${linhas} WHERE ${coluna} = $1`, [id])
}

/**
 * Grava o carimbo.
 *
 * Nada aqui vem do corpo além do grupo e do percentual: nome, subtotal,
 * desconto, total e quantidade são do servidor. A tela que os mandasse estaria
 * propondo o próprio total — e o contrato diz isso em
 * `QuoteGroupDiscountWriteRequest`, que tem duas propriedades e não seis.
 */
export async function gravarGrupos(
  cliente: PoolClient,
  documento: Documento,
  empresa: string,
  id: string,
  grupos: readonly GrupoParaGravar[],
): Promise<void> {
  const { linhas, documento: coluna } = TABELA[documento]
  for (const grupo of grupos) {
    await cliente.query(
      `INSERT INTO ${linhas} (tenant_id, ${coluna}, product_group_id, product_group_name,
                              discount_percent, subtotal_cents, discount_cents, total_cents,
                              quantity)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        empresa,
        id,
        grupo.productGroupId,
        grupo.productGroupName,
        grupo.discountPercent,
        grupo.subtotalCents.toString(),
        grupo.discountCents.toString(),
        grupo.totalCents.toString(),
        emMilesimos(grupo.quantidadeMilesimos),
      ],
    )
  }
}

/**
 * Copia o carimbo de um documento para outro — a revisão (`quote` → `quote`) e a
 * conversão (`quote` → `order`).
 *
 * `INSERT ... SELECT` e não um laço, como o resto da cópia: é uma escrita só, e o
 * RLS recorta os dois lados dentro da mesma transação — o `SELECT` não enxerga
 * documento de outra empresa, então não há como copiar o que não se pode ler.
 *
 * **Nada é recalculado.** Os valores são os que a emissão de origem carimbou;
 * refazer a conta faria a conversão de um orçamento antigo produzir um pedido
 * com outro total sem ninguém ter tocado em item nenhum — que é justamente o que
 * a decisão de "converter é copiar" existe para impedir.
 */
export async function copiarGrupos(
  cliente: PoolClient,
  de: Documento,
  para: Documento,
  idOrigem: string,
  idDestino: string,
): Promise<void> {
  const origem = TABELA[de]
  const destino = TABELA[para]
  await cliente.query(
    `INSERT INTO ${destino.linhas} (tenant_id, ${destino.documento}, product_group_id,
                                    product_group_name, discount_percent,
                                    subtotal_cents, discount_cents, total_cents, quantity)
     SELECT tenant_id, $2, product_group_id, product_group_name, discount_percent,
            subtotal_cents, discount_cents, total_cents, quantity
       FROM ${origem.linhas} WHERE ${origem.documento} = $1`,
    [idOrigem, idDestino],
  )
}

/**
 * O carimbo do documento.
 *
 * **Ordena por NOME, e não pela ordem em que o operador digitou:** a lista é um
 * rodapé de totais, lido de cima a baixo por quem confere valor, e sem `ORDER BY`
 * explícito o Postgres devolve na ordem física — os grupos trocariam de lugar
 * entre dois `GET` do mesmo documento, no PDF que vai para o cliente. Mesmo
 * argumento de `ambientesDe`.
 *
 * O nome que ordena é o CONGELADO, que é também o que a tela mostra: ordenar pelo
 * nome de hoje faria a lista se reordenar sozinha quando alguém renomeasse um
 * grupo no catálogo.
 */
export async function gruposDe(
  cliente: PoolClient,
  documento: Documento,
  id: string,
): Promise<LinhaDeGrupo[]> {
  const { linhas, documento: coluna } = TABELA[documento]
  const { rows } = await cliente.query<LinhaDeGrupo>(
    `SELECT product_group_id, product_group_name, discount_percent,
            subtotal_cents, discount_cents, total_cents, quantity
       FROM ${linhas} WHERE ${coluna} = $1 ORDER BY product_group_name`,
    [id],
  )
  return rows
}

/**
 * Uma linha gravada no formato do contrato.
 *
 * `productGroupName` é o CONGELADO da emissão — ao contrário de
 * `cancelReasonName`, resolvido na leitura. A diferença é do contrato, e o motivo
 * é o de `customerName`: renomear o grupo não pode reescrever o que o documento
 * que já saiu pela porta dizia ter descontado.
 */
export function paraDtoDeGrupo(linha: LinhaDeGrupo): Record<string, unknown> {
  return {
    productGroupId: linha.product_group_id,
    productGroupName: linha.product_group_name,
    discountPercent: linha.discount_percent,
    subtotalCents: Number(linha.subtotal_cents),
    discountCents: Number(linha.discount_cents),
    totalCents: Number(linha.total_cents),
    quantity: Number(linha.quantity),
  }
}

/**
 * MILÉSIMOS inteiros para o texto que o `numeric(18,3)` aceita.
 *
 * Textual de propósito: `Number(milesimos) / 1000` reintroduziria o double que o
 * cálculo inteiro existe para evitar, na única coluna do carimbo que não é
 * dinheiro mas soma como se fosse.
 */
function emMilesimos(valor: bigint): string {
  const sinal = valor < 0n ? '-' : ''
  const absoluto = (valor < 0n ? -valor : valor).toString().padStart(4, '0')
  return `${sinal}${absoluto.slice(0, -3)}.${absoluto.slice(-3)}`
}
