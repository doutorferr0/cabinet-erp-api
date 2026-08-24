/**
 * A TRANSFERÊNCIA — o par atômico, nas quatro direções.
 *
 * caixa→caixa, caixa→banco, banco→caixa, banco→banco. As quatro são o mesmo
 * código, e é essa a razão de `ContaDeDinheiro` existir como união em vez de
 * dois parâmetros opcionais: sem ela, "transferir" teria quatro assinaturas e a
 * quarta seria a que ninguém testa.
 *
 * ## "2 movimentos ou nenhum" — as três camadas, e o que cada uma cobre
 *
 * 1. **A transação.** `comEmpresa` abre uma, este arquivo escreve os três
 *    registros dentro dela, e qualquer erro desfaz tudo. É o caminho normal, e
 *    ele basta para o caminho normal.
 * 2. **A ordem da escrita.** O cabeçalho entra ANTES dos dois lados, porque os
 *    lados têm chave estrangeira para ele. Não é preferência de estilo: gravar
 *    a saída primeiro deixaria uma janela em que o par existe pela metade dentro
 *    da própria transação, e é dentro dela que os `RETURNING` deste arquivo
 *    olham.
 * 3. **A conferência adiada do banco** (`tg_cash_transfers_par_completo`,
 *    `DEFERRABLE INITIALLY DEFERRED`). Roda no COMMIT e exige exatamente uma
 *    saída e uma entrada, de mesmo valor e mesma data. É o que cobre o caminho
 *    que este arquivo NÃO controla: a rotina de importação, a carga do legado, o
 *    handler que amanhã grava um lado só. Garantia que mora só no chamador vale
 *    até o próximo chamador.
 *
 * A bateria exercita a camada 1 injetando falha no segundo movimento, e a
 * camada 3 gravando um lado só de propósito — porque uma prova que só exercita
 * o caminho normal não distingue "atômico" de "deu certo desta vez".
 */

import type { PoolClient } from 'pg'
import { type ContaDeDinheiro, mesmaConta, nomeDoTipo } from './conta.ts'
import { exigirPeriodoAberto } from './fechamento.ts'
import { gravar, ValorInvalido } from './movimento.ts'

export type PedidoDeTransferencia = {
  readonly de: ContaDeDinheiro
  readonly para: ContaDeDinheiro
  readonly valorEmCentavos: number
  readonly dia: string
  readonly descricao: string
  readonly planoDeContaId?: string | null
  readonly centroDeCustoId?: string | null
  readonly colaboradorId?: string | null
}

export type Transferencia = {
  readonly id: string
  /** O movimento de SAÍDA, na conta de origem. */
  readonly saidaId: string
  /** O movimento de ENTRADA, na conta de destino. */
  readonly entradaId: string
}

/** Transferir de uma conta para ela mesma não move dinheiro — move só a papelada. */
export class TransferenciaCircular extends Error {
  constructor(conta: ContaDeDinheiro) {
    super(`Origem e destino são a mesma ${nomeDoTipo(conta)}.`)
    this.name = 'TransferenciaCircular'
  }
}

/**
 * Move dinheiro de uma conta para outra, gravando o par completo ou nada.
 *
 * **As DUAS pontas são conferidas contra o fechamento, e não só a de origem.**
 * Fechar o caixa e deixar entrar dinheiro nele pela transferência seria o mesmo
 * lançamento retroativo por outra porta — e é a porta mais fácil de esquecer,
 * porque quem transfere está olhando para a conta de onde o dinheiro sai.
 */
export async function transferir(
  cliente: PoolClient,
  empresa: string,
  pedido: PedidoDeTransferencia,
): Promise<Transferencia> {
  if (!Number.isInteger(pedido.valorEmCentavos) || pedido.valorEmCentavos <= 0) {
    throw new ValorInvalido(pedido.valorEmCentavos)
  }
  if (mesmaConta(pedido.de, pedido.para)) throw new TransferenciaCircular(pedido.de)

  await exigirPeriodoAberto(cliente, pedido.de, pedido.dia)
  await exigirPeriodoAberto(cliente, pedido.para, pedido.dia)

  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO cash_transfers
       (tenant_id, occurred_on, amount_cents, description, employee_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [empresa, pedido.dia, pedido.valorEmCentavos, pedido.descricao, pedido.colaboradorId ?? null],
  )
  const id = rows[0]?.id
  if (id === undefined) {
    throw new Error('a transferência não foi gravada — a política recusou o cabeçalho')
  }

  const comum = {
    valorEmCentavos: pedido.valorEmCentavos,
    dia: pedido.dia,
    descricao: pedido.descricao,
    planoDeContaId: pedido.planoDeContaId ?? null,
    centroDeCustoId: pedido.centroDeCustoId ?? null,
    colaboradorId: pedido.colaboradorId ?? null,
  }
  const ligacao = { origemTransferencia: id }

  const saidaId = await gravar(
    cliente,
    empresa,
    { ...comum, conta: pedido.de, sentido: 'out' },
    ligacao,
  )
  const entradaId = await gravar(
    cliente,
    empresa,
    { ...comum, conta: pedido.para, sentido: 'in' },
    ligacao,
  )

  return { id, saidaId, entradaId }
}
