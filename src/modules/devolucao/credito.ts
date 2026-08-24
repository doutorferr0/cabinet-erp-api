/**
 * O EVENTO que faz uma devolução virar crédito do cliente.
 *
 * A fronteira entre este arquivo e `financeiro/credito.ts` é a decisão da
 * api#116 (§3), e não uma divisão estética: **o evento é do G5, o razão e o
 * consumo são do G6.** Aqui se sabe o que a devolução quer; lá se sabe o que o
 * crédito é. Juntar os dois faria a devolução escrever direto no razão, e razão
 * com dois autores é saldo com duas versões.
 *
 * ## Devolver NÃO cria crédito sozinho
 *
 * `Dev_CriarFinCred` é uma ESCOLHA DO OPERADOR no legado, e a `0063` a guardou
 * como `create_financial_credit`. O DoD que descreve "devolver → crédito →
 * aplicar" descreve o caminho com a flag LIGADA, não o único caminho: a peça que
 * volta quebrada, ou a que o cliente troca por outra na hora, não gera crédito
 * nenhum — e transformar a flag em regra fixa daria crédito a quem já foi
 * ressarcido de outro jeito.
 *
 * Com a flag desligada esta função não é erro: ela devolve `null`. "Não havia o
 * que fazer" e "falhou" são coisas diferentes, e um `throw` aqui obrigaria todo
 * chamador a distinguir as duas por texto de mensagem.
 *
 * ## A idempotência é uma CONSULTA, não uma coluna
 *
 * Chamar duas vezes tem de lançar uma vez só. A alternativa óbvia — uma coluna
 * `credit_generated` em `sales_returns` — criaria o par que sempre diverge: a
 * flag dizendo `true` com o lançamento ausente, ou o contrário, e nenhum dos dois
 * é verdade.
 *
 * Aqui a pergunta é feita ao PRÓPRIO razão: "já existe lançamento com origem
 * nesta devolução?". O índice parcial `ix_customer_credits_tenant_origem`
 * (`0077`) existe para ela. A resposta não pode ficar dessincronizada do fato
 * porque ela É o fato.
 *
 * Duas chamadas SIMULTÂNEAS ainda passariam pelas duas consultas antes de
 * qualquer uma gravar — e é por isso que quem chama está dentro da transação do
 * request, uma por vez. Se um dia isto virar fila, a trava é a mesma de
 * `abaterCredito` e mora no mesmo lugar.
 */

import { sql } from 'drizzle-orm'
import type { BancoTipado } from '../../core/db/tipado.ts'
import { conflito } from '../../core/http/problema.ts'
import {
  clienteDaDevolucao,
  type LancamentoDeCredito,
  lancarCredito,
} from '../financeiro/credito.ts'

export type PedidoDeGeracao = {
  readonly devolucaoId: string
  /** Quem está gerando. Vira `created_by` no razão — trilha exige autor. */
  readonly funcionarioId: string
}

/**
 * Soma o que as DUAS grades da devolução creditam.
 *
 * Produto e serviço são metades próprias do documento desde a `0063` (é a forma
 * de `Devolucao`, com totais quebrados em três naturezas), e o crédito é rateado
 * por linha em cada uma. Somar só a grade de produto perderia, em silêncio, todo
 * crédito de serviço devolvido — e o erro apareceria como crédito menor que o
 * combinado, meses depois, sem nada apontando para cá.
 *
 * `UNION ALL` e não `UNION`: valores iguais nas duas grades são linhas
 * diferentes, e deduplicar apagaria uma delas.
 */
async function creditoDevido(banco: BancoTipado, devolucaoId: string): Promise<bigint> {
  const { rows } = await banco.execute<{ total: string | null }>(sql`
    SELECT COALESCE(SUM(credit_cents), 0) AS total
      FROM (
        SELECT credit_cents FROM sales_return_items         WHERE return_id = ${devolucaoId}
        UNION ALL
        SELECT credit_cents FROM sales_return_service_items WHERE return_id = ${devolucaoId}
      ) AS linhas
  `)
  return BigInt(rows[0]?.total ?? 0)
}

/** Já existe lançamento nascido desta devolução? */
async function jaGerado(banco: BancoTipado, devolucaoId: string): Promise<boolean> {
  const { rows } = await banco.execute<{ existe: number }>(sql`
    SELECT 1 AS existe
      FROM customer_credits
     WHERE source_type = 'sales_return' AND source_id = ${devolucaoId}
     LIMIT 1
  `)
  return rows.length > 0
}

/**
 * Gera o crédito desta devolução, se houver o que gerar.
 *
 * `null` quando não havia: flag desligada, crédito zero, ou já gerado antes.
 * Nenhum dos três é erro — os três são "nada a fazer", e a tela que chamou
 * mostra o mesmo saldo de antes.
 *
 * O que É erro: devolução cancelada. Crédito nascido de documento cancelado é
 * dinheiro criado por um documento que declara não valer, e ele ficaria no razão
 * append-only para sempre, corrigível só por estorno.
 */
export async function gerarCreditoDaDevolucao(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeGeracao,
): Promise<LancamentoDeCredito | null> {
  const devolucao = await clienteDaDevolucao(banco, pedido.devolucaoId)

  if (devolucao.status !== 'active') {
    throw conflito('A devolução está cancelada e não gera crédito.')
  }
  if (!devolucao.criarCredito) return null
  if (await jaGerado(banco, pedido.devolucaoId)) return null

  const valor = await creditoDevido(banco, pedido.devolucaoId)
  if (valor <= 0n) return null

  return await lancarCredito(banco, empresa, {
    clienteId: devolucao.clienteId,
    valorCents: valor,
    origem: { tipo: 'sales_return', documento: pedido.devolucaoId },
    funcionarioId: pedido.funcionarioId,
    observacao: `Devolução ${devolucao.numero}`,
  })
}
