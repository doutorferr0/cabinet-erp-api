/**
 * A LEITURA do pagamento: condições, política e o plano carimbado no documento.
 *
 * Tudo aqui roda dentro da transação já recortada pela borda — nenhuma consulta
 * escreve `WHERE tenant_id`, porque quem recorta é o RLS, e escrever o filtro à
 * mão daria a impressão de que ele é opcional.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'
import { type ParcelaDaCondicao, POLITICA_PADRAO, type Politica } from './parcelamento.ts'

/**
 * A whitelist de `sortBy` — igual à do contrato, que é o que `ListPaymentTerms`
 * publica. `installmentCount` é DERIVADO e ordena assim mesmo: ele é coluna de
 * grade, e ordenar por tamanho de array não é coisa que a fronteira de listagem
 * saiba fazer — por isso a consulta o materializa antes de ordenar.
 *
 * Não se ordena por parcela: ela é linha de DENTRO da condição, e ordenar a
 * coleção por campo do filho é ordenar por qual dos N.
 */
export const CAMPOS: MapaDeCampos = {
  name: { coluna: 't.name', variante: 'text' },
  active: { coluna: 't.active', variante: 'boolean' },
  installmentCount: { coluna: 'quantas', variante: 'number' },
}

const BUSCA_EM = ['t.name'] as const

/**
 * `quantas` é subconsulta e não `LEFT JOIN ... GROUP BY`, e a razão é a ordenação:
 * agrupar obrigaria toda coluna do `SELECT` a entrar no `GROUP BY`, e o
 * `count(*) OVER ()` da paginação passaria a contar GRUPOS depois do agrupamento
 * — que é o mesmo número aqui, mas por acidente, e deixaria de ser no dia em que
 * uma segunda coleção entrasse na consulta.
 */
const COLUNAS = `t.id, t.name, t.active,
       (SELECT count(*) FROM payment_term_installments p
         WHERE p.payment_term_id = t.id) AS quantas`

export type LinhaDaCondicao = {
  id: string
  name: string
  active: boolean
  quantas: string
}

export type LinhaDeParcela = {
  payment_term_id: string
  number: number
  days_after_issue: number
  percent: string | null
  amount_cents: string | null
}

export function recorteDaListagem(pedido: PedidoDeLista): Recorte {
  // `ordemPadrao` é a CHAVE do mapa (o nome que o contrato publica), não a coluna
  // SQL: `recortar` a resolve por `CAMPOS[...]`. Passar `t.name` aqui produz
  // `ordenacao-invalida` em toda listagem que não mande `sortBy` — 400 no caminho
  // mais comum que existe, e só nele.
  return recortar(pedido, { campos: CAMPOS, buscaEm: BUSCA_EM, ordemPadrao: 'name' })
}

export async function listar(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaCondicao[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaCondicao & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS}
       FROM payment_terms t
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/**
 * As parcelas de VÁRIAS condições, de uma consulta só.
 *
 * A listagem embute as parcelas (`PaymentTermDto.installments`), e uma consulta
 * por linha faria a página de 100 condições virar 101 idas ao banco. `= ANY($1)`
 * porque `IN` com lista montada em string é interpolação com outro nome.
 */
export async function parcelasDe(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Map<string, LinhaDeParcela[]>> {
  const porCondicao = new Map<string, LinhaDeParcela[]>()
  if (ids.length === 0) return porCondicao

  const { rows } = await cliente.query<LinhaDeParcela>(
    `SELECT payment_term_id, number, days_after_issue, percent, amount_cents
       FROM payment_term_installments
      WHERE payment_term_id = ANY($1::uuid[])
      ORDER BY payment_term_id, number`,
    [[...ids]],
  )
  for (const linha of rows) {
    const lista = porCondicao.get(linha.payment_term_id)
    if (lista) lista.push(linha)
    else porCondicao.set(linha.payment_term_id, [linha])
  }
  return porCondicao
}

/** Uma linha de `payment_term_group_adjustments`, com o nome do grupo ecoado. */
export type LinhaDeAjuste = {
  payment_term_id: string
  product_group_id: string
  product_group_name: string
  discount_percent: number
  surcharge_percent: number
}

/**
 * Os ajustes por grupo de N condições, em UMA ida — mesmo argumento de
 * `parcelasDe`: uma consulta por linha faria a página de 100 condições virar 101
 * idas ao banco.
 *
 * **O `JOIN` com `catalog_lookups` é INNER e não LEFT, e é decisão.** O contrato
 * declara `productGroupName` obrigatório, e a FK da `0080` garante que a linha
 * existe — um `LEFT` esconderia, com `null`, exatamente o caso que não pode
 * acontecer: ajuste apontando para grupo que sumiu. Se algum dia sumir, some a
 * linha da resposta e o teste de contagem acusa; com `LEFT` ela viria com nome
 * vazio e ninguém veria.
 *
 * **A ordem é por NOME**, que é a que o contrato publica. Ordenar por id seria
 * ordenar por uuid, e a grade da tela mudaria de ordem a cada empresa.
 */
export async function ajustesDe(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Map<string, LinhaDeAjuste[]>> {
  const porCondicao = new Map<string, LinhaDeAjuste[]>()
  if (ids.length === 0) return porCondicao

  const { rows } = await cliente.query<LinhaDeAjuste>(
    `SELECT a.payment_term_id,
            a.product_group_id,
            g.name AS product_group_name,
            a.discount_percent,
            a.surcharge_percent
       FROM payment_term_group_adjustments a
       JOIN catalog_lookups g ON g.id = a.product_group_id
      WHERE a.payment_term_id = ANY($1::uuid[])
      ORDER BY a.payment_term_id, g.name`,
    [[...ids]],
  )
  for (const linha of rows) {
    const lista = porCondicao.get(linha.payment_term_id)
    if (lista) lista.push(linha)
    else porCondicao.set(linha.payment_term_id, [linha])
  }
  return porCondicao
}

/**
 * Os ids de `catalog_lookups` que SÃO grupo de produto ativo, dentre os pedidos.
 *
 * Existe para o módulo poder recusar com **400 e o campo apontado** o que a FK da
 * `0080` recusaria com `23503` — erro de integridade que chegaria à tela como 500
 * e mandaria quem integra procurar defeito no servidor.
 *
 * **`active` entra na condição**, como em `condicaoAtivaComParcelas`: grupo
 * desativado não é "encontrado e recusado", ele não é escolhível.
 */
export async function gruposDeProdutoValidos(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await cliente.query<{ id: string }>(
    `SELECT id FROM catalog_lookups
      WHERE id = ANY($1::uuid[]) AND kind = 'GRUPO_PRODUTO' AND active`,
    [[...ids]],
  )
  return new Set(rows.map((r) => r.id))
}

/** `undefined` = não existe NESTA empresa. Condição de outra não é visível. */
export async function condicaoPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDaCondicao | undefined> {
  const { rows } = await cliente.query<LinhaDaCondicao>(
    `SELECT ${COLUNAS} FROM payment_terms t WHERE t.id = $1`,
    [id],
  )
  return rows[0]
}

/**
 * A condição ATIVA que o documento pode escolher, com as parcelas dela.
 *
 * `active` entra na condição da consulta e não é conferido depois: condição
 * desativada não é "encontrada e recusada", ela não é escolhível — e o contrato
 * trata as duas do mesmo jeito (400, "não é condição ATIVA da empresa ativa").
 */
export async function condicaoAtivaComParcelas(
  cliente: PoolClient,
  id: string,
): Promise<{ id: string; name: string; parcelas: ParcelaDaCondicao[] } | undefined> {
  const { rows } = await cliente.query<{ id: string; name: string }>(
    'SELECT id, name FROM payment_terms WHERE id = $1 AND active',
    [id],
  )
  const condicao = rows[0]
  if (condicao === undefined) return undefined

  const parcelas = (await parcelasDe(cliente, [id])).get(id) ?? []
  return { ...condicao, parcelas: parcelas.map(paraParcelaDaCondicao) }
}

export function paraParcelaDaCondicao(linha: LinhaDeParcela): ParcelaDaCondicao {
  return {
    number: linha.number,
    daysAfterIssue: linha.days_after_issue,
    // `numeric`/`bigint` chegam como STRING do driver `pg` — é o que impede o
    // arredondamento silencioso de um `bigint` que não cabe em `number`. A
    // conversão para `bigint` é aqui, uma vez, e não em cada conta.
    percent: linha.percent === null ? null : BigInt(linha.percent),
    amountCents: linha.amount_cents === null ? null : BigInt(linha.amount_cents),
  }
}

/**
 * A política da empresa: a gravada, ou o PADRÃO.
 *
 * Nunca devolve `undefined`, e é isso que faz o `GET` não ter um terceiro estado.
 * Ver `POLITICA_PADRAO` para por que "não configurado" não é uma resposta.
 */
export async function politicaDaEmpresa(cliente: PoolClient): Promise<Politica> {
  const { rows } = await cliente.query<{
    min_total_to_install_cents: string
    min_installment_cents: string
    max_installments: number
  }>(
    `SELECT min_total_to_install_cents, min_installment_cents, max_installments
       FROM installment_policy`,
  )
  const linha = rows[0]
  if (linha === undefined) return POLITICA_PADRAO
  return {
    minTotalToInstallCents: BigInt(linha.min_total_to_install_cents),
    minInstallmentCents: BigInt(linha.min_installment_cents),
    maxInstallments: linha.max_installments,
  }
}
