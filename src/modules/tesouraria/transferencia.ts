/**
 * A TRANSFERÊNCIA entre contas da empresa — as quatro direções do legado
 * (caixa→conta, caixa→caixa, conta→caixa, conta→conta) num caminho só.
 *
 * ## Dois movimentos ou nenhum, e não é o `ROLLBACK` que garante
 *
 * As conferências todas — as duas contas, os dois períodos, origem diferente de
 * destino — acontecem ANTES da primeira escrita. A tentação é escrever a perna
 * de saída, escrever a de entrada e confiar que a transação desfaz se a segunda
 * falhar; isso é frágil pelo motivo que `baixa.ts` mediu no lote: quem chama
 * pode capturar a recusa para responder 409, e capturar DENTRO da transação faz
 * o `comEmpresa` COMMITAR o que já passou. Metade de uma transferência gravada é
 * dinheiro que sumiu de um extrato sem aparecer no outro — o pior estado que
 * este módulo pode produzir, e o mais difícil de achar depois, porque cada
 * extrato lido sozinho parece certo.
 *
 * O `ROLLBACK` continua sendo a rede para o que só o banco pode recusar (a conta
 * desativada entre a conferência e o `INSERT`, por exemplo).
 *
 * ## O cabeçalho existe para o banco ter onde pendurar o par
 *
 * `cash_transfers` guarda dia, valor e descrição; os dois movimentos apontam
 * para ele por `transfer_id`, com FK composta, e o
 * `ck_cash_movements_transferencia_completa` da `0065` garante que `transfer` e
 * `transfer_id` andam juntos nos dois sentidos. Sem cabeçalho, "estas duas linhas
 * são uma transferência" seria convenção — e convenção não é verificável.
 *
 * ## As duas pontas contam para o fechamento
 *
 * É o contrato falando: "metade da transferência dentro de um período fechado é
 * o buraco que o fechamento existe para não ter". Conferir só a origem deixaria
 * o dinheiro ENTRAR num extrato que alguém já somou e assinou.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos } from '../../core/http/problema.ts'
import { type Destino, mesmoDestino } from './destino.ts'
import { exigirPeriodoAbertoNasDuas } from './fechamento.ts'
import { conferirContaAtiva, lancarMovimento } from './movimento.ts'

export type PedidoDeTransferencia = {
  readonly origem: Destino
  readonly destino: Destino
  readonly amountCents: number
  /** `YYYY-MM-DD`. Dia de caixa, como em todo lançamento deste módulo. */
  readonly occurredOn: string
  readonly description: string
  readonly employeeId?: string | null | undefined
}

export type TransferenciaGravada = {
  readonly id: string
  readonly occurredOn: string
  readonly amountCents: number
  readonly description: string
  /** Saída primeiro, entrada depois — a ordem em que o operador as lê. */
  readonly movimentos: readonly string[]
}

export async function transferir(
  cliente: PoolClient,
  empresaId: string,
  pedido: PedidoDeTransferencia,
): Promise<TransferenciaGravada> {
  if (!Number.isInteger(pedido.amountCents) || pedido.amountCents <= 0) {
    throw camposInvalidos([
      { path: 'amountCents', message: 'o valor da transferência é inteiro positivo, em centavos' },
    ])
  }
  // Transferir uma conta para ela mesma grava duas linhas que se anulam e sujam
  // o extrato com um par que não moveu nada — e, pior, faz o saldo do dia
  // parecer movimentado numa conferência por total.
  if (mesmoDestino(pedido.origem, pedido.destino)) {
    throw camposInvalidos([
      { path: 'toBankAccountId', message: 'a origem e o destino são a mesma conta' },
      { path: 'toCashRegisterId', message: 'a origem e o destino são a mesma conta' },
    ])
  }

  // --- conferência COMPLETA, antes de escrever qualquer coisa ---
  await conferirContaAtiva(cliente, pedido.origem)
  await conferirContaAtiva(cliente, pedido.destino)
  await exigirPeriodoAbertoNasDuas(cliente, pedido.origem, pedido.destino, pedido.occurredOn)

  // --- só agora, escrita ---
  const { rows } = await cliente.query<{ id: string; occurred_on: string }>(
    `INSERT INTO cash_transfers
       (tenant_id, occurred_on, amount_cents, description, employee_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, occurred_on::text AS occurred_on`,
    [
      empresaId,
      pedido.occurredOn,
      pedido.amountCents,
      pedido.description,
      pedido.employeeId ?? null,
    ],
  )
  const cabecalho = rows[0]
  if (cabecalho === undefined) throw new Error('INSERT da transferência não devolveu linha')

  const comum = {
    amountCents: pedido.amountCents,
    occurredOn: pedido.occurredOn,
    description: pedido.description,
    origem: { tipo: 'transfer', transferId: cabecalho.id } as const,
    employeeId: pedido.employeeId ?? null,
  }
  const saida = await lancarMovimento(cliente, empresaId, {
    ...comum,
    destino: pedido.origem,
    direction: 'out',
  })
  const entrada = await lancarMovimento(cliente, empresaId, {
    ...comum,
    destino: pedido.destino,
    direction: 'in',
  })

  return {
    id: cabecalho.id,
    occurredOn: cabecalho.occurred_on,
    amountCents: pedido.amountCents,
    description: pedido.description,
    movimentos: [saida.id, entrada.id],
  }
}
