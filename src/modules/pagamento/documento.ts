/**
 * O bloco de PAGAMENTO do documento — a parte que orçamento e pedido dividem.
 *
 * Um arquivo só para os dois, e não uma cópia em cada módulo, pelo mesmo motivo
 * que o contrato deu para `DocumentInstallmentDto` servir aos dois DTOs:
 * `quote_environments` e `order_environments` são duas coisas que já divergem,
 * mas isto é a MESMA conta a partir da MESMA condição — duas cópias seriam dois
 * lugares para mudar quando a soma dos centavos mudar de regra.
 *
 * ## Carimbo, não derivação — e é o que o contrato manda
 *
 * O plano é resolvido na GRAVAÇÃO e guardado. Alterar a condição depois não mexe
 * no documento já gravado: `QuoteDetailDto.paymentInstallments` diz "carimbado e
 * não derivado na leitura", e a política vai junto, em três colunas do próprio
 * documento. Derivar na leitura faria o orçamento assinado em agosto ser lido
 * sob a regra de setembro — e o cliente que recebeu o PDF veria outras datas.
 *
 * ## O que é ECOADO e o que é ESCRITO
 *
 * O cliente manda `paymentTermId` e mais nada. As parcelas não existem em
 * `QuoteWriteRequest`/`OrderWriteRequest` de propósito: deixar o cliente propor
 * as parcelas abriria a porta para um documento cujo plano não soma o total dele.
 */

import type { PoolClient } from 'pg'
import { pedidoInvalido, TIPO } from '../../core/http/problema.ts'
import { condicaoAtivaComParcelas, politicaDaEmpresa } from './consulta.ts'
import { type ParcelaDoDocumento, type Politica, resolverPlano } from './parcelamento.ts'

/** Qual dos dois documentos — decide as tabelas e o nome da coluna de FK. */
export type Especie = 'quote' | 'order'

type Nomes = { parcelas: string; coluna: string }

/**
 * Os nomes das tabelas por espécie.
 *
 * **Eles são interpolados no SQL, e isso precisa de justificativa** — o resto
 * deste repo usa parâmetro ligado sem exceção. Nome de TABELA e de COLUNA não
 * aceitam bind em lugar nenhum do Postgres: `$1` vale para valor, não para
 * identificador. O que torna isto seguro não é a interpolação ser pequena, é a
 * origem: `Especie` é uma união fechada de dois literais, as chaves deste
 * `Record` são exigidas pelo tipo, e nada aqui vem de `req`. Um terceiro
 * documento não compila sem a linha correspondente.
 *
 * Se algum dia a espécie vier do cliente, isto vira o buraco que parece não ser
 * um — e a saída é mapear para constante ANTES de chegar aqui, nunca validar a
 * string.
 */
const NOMES: Record<Especie, Nomes> = {
  quote: { parcelas: 'quote_installments', coluna: 'quote_id' },
  order: { parcelas: 'order_installments', coluna: 'order_id' },
}

/** O bloco resolvido, pronto para gravar. `null` quando o documento não tem plano. */
export type BlocoResolvido = {
  paymentTermId: string
  plano: ParcelaDoDocumento[]
  politica: Politica
} | null

/**
 * Resolve o bloco a partir do `paymentTermId` que o cliente mandou.
 *
 * `null`/ausente é o estado do orçamento recém-aberto, e não erro — o contrato o
 * declara anulável. Id que não é condição ATIVA da empresa ativa é **400**, e não
 * 404: quem erra aqui é o CORPO da requisição, não o caminho; o documento
 * existe, o campo é que não serve.
 *
 * As três recusas de política saem de `resolverPlano`, cada uma com a URN dela.
 */
export async function resolverBloco(
  cliente: PoolClient,
  paymentTermId: string | null | undefined,
  totalCents: bigint,
  emissao: string,
): Promise<BlocoResolvido> {
  if (paymentTermId === null || paymentTermId === undefined) return null

  const condicao = await condicaoAtivaComParcelas(cliente, paymentTermId)
  if (condicao === undefined) {
    throw pedidoInvalido(
      'A condição de pagamento não existe nesta empresa ou está desativada.',
      TIPO.camposInvalidos,
      { fields: [{ path: 'paymentTermId', message: 'Escolha uma condição ativa.' }] },
    )
  }

  const politica = await politicaDaEmpresa(cliente)
  return {
    paymentTermId,
    plano: resolverPlano(condicao.parcelas, totalCents, emissao, politica),
    politica,
  }
}

/**
 * As colunas do CABEÇALHO que o bloco carimba: a FK e os três da política.
 *
 * Devolvidas como lista para entrar no `INSERT`/`UPDATE` do documento — os
 * quatro valores viajam juntos porque o `CHECK ck_*_carimbo_inteiro` da `0048`
 * recusa carimbo pela metade.
 *
 * Bloco `null` grava os quatro NULOS, e isso é o que apaga o plano de um
 * documento que tinha um: o `PUT` substitui o documento INTEIRO, e "sem
 * `paymentTermId`" significa sem plano — nunca "preserva o que estava".
 */
export function colunasDoCabecalho(bloco: BlocoResolvido): unknown[] {
  if (bloco === null) return [null, null, null, null]
  return [
    bloco.paymentTermId,
    // `bigint` volta para string na fronteira do driver: `pg` não serializa
    // BigInt, e `Number` aqui reintroduziria o double que o cálculo inteiro
    // existe para evitar.
    bloco.politica.minTotalToInstallCents.toString(),
    bloco.politica.minInstallmentCents.toString(),
    bloco.politica.maxInstallments,
  ]
}

/** As parcelas do documento. Chamada depois do cabeçalho — a FK exige o pai. */
export async function gravarPlano(
  cliente: PoolClient,
  especie: Especie,
  empresa: string,
  documentoId: string,
  bloco: BlocoResolvido,
): Promise<void> {
  if (bloco === null) return
  const { parcelas, coluna } = NOMES[especie]
  for (const parcela of bloco.plano) {
    await cliente.query(
      `INSERT INTO ${parcelas} (tenant_id, ${coluna}, number, due_date, amount_cents)
       VALUES ($1, $2, $3, $4, $5)`,
      [empresa, documentoId, parcela.number, parcela.dueDate, parcela.amountCents.toString()],
    )
  }
}

/** Apaga o plano antes de regravar — o `PUT` substitui o documento inteiro. */
export async function apagarPlano(
  cliente: PoolClient,
  especie: Especie,
  documentoId: string,
): Promise<void> {
  const { parcelas, coluna } = NOMES[especie]
  await cliente.query(`DELETE FROM ${parcelas} WHERE ${coluna} = $1`, [documentoId])
}

export type LinhaDeParcelaDoDocumento = {
  number: number
  due_date: string
  amount_cents: string
}

export async function planoDe(
  cliente: PoolClient,
  especie: Especie,
  documentoId: string,
): Promise<LinhaDeParcelaDoDocumento[]> {
  const { parcelas, coluna } = NOMES[especie]
  const { rows } = await cliente.query<LinhaDeParcelaDoDocumento>(
    // `due_date::text` porque o driver devolveria `Date` e a serialização dele
    // traria hora e fuso para um campo que o contrato declara `format: date`.
    `SELECT number, due_date::text AS due_date, amount_cents
       FROM ${parcelas} WHERE ${coluna} = $1 ORDER BY number`,
    [documentoId],
  )
  return rows
}

/** O que o cabeçalho do documento traz de pagamento, vindo da consulta. */
export type CarimboDoDocumento = {
  payment_term_id: string | null
  payment_term_name: string | null
  policy_min_total_to_install_cents: string | null
  policy_min_installment_cents: string | null
  policy_max_installments: number | null
}

/**
 * O bloco no DTO do documento.
 *
 * **`installmentPolicy` é OMITIDO quando não houve carimbo, e não `null`.** O
 * contrato é explícito: ausente no documento anterior à publicação deste bloco,
 * porque carimbo que nunca foi feito não se inventa com o vigente de hoje —
 * seria reescrever a regra sob a qual o documento foi assinado. Os três nulos
 * andam juntos (`CHECK` da `0048`), então testar um basta.
 */
export function blocoNoDto(
  carimbo: CarimboDoDocumento,
  plano: LinhaDeParcelaDoDocumento[],
): Record<string, unknown> {
  const dto: Record<string, unknown> = {
    paymentTermId: carimbo.payment_term_id,
    paymentTermName: carimbo.payment_term_name,
    paymentInstallments: plano.map((p) => ({
      number: p.number,
      dueDate: p.due_date,
      amountCents: Number(p.amount_cents),
    })),
  }
  if (carimbo.policy_min_total_to_install_cents !== null) {
    dto.installmentPolicy = {
      minTotalToInstallCents: Number(carimbo.policy_min_total_to_install_cents),
      minInstallmentCents: Number(carimbo.policy_min_installment_cents),
      maxInstallments: carimbo.policy_max_installments,
    }
  }
  return dto
}
