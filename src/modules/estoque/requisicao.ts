/**
 * A REQUISIÇÃO DE CONSUMO INTERNO — a peça que a empresa gasta (`0069`).
 *
 * Amostra que fica no showroom, material usado na obra própria, parafuso que a
 * instalação consumiu. Sai do estoque e não gera receita — e é essa a razão de
 * ela não ser `sale`: se fosse, todo relatório de faturamento contaria consumo
 * como venda, e o erro apareceria como margem boa demais num mês em que a
 * empresa gastou peça própria.
 *
 * **O sinal não é do operador, é da operação.** A linha guarda `quantity`
 * POSITIVA e o kardex recebe `-quantity`. Guardar o negativo aqui obrigaria toda
 * tela que soma "quanto foi requisitado" a inverter o sinal para exibir, e a
 * primeira que esquecesse mostraria consumo negativo. É a mesma decisão de
 * `stock_transfer_items` (`0042`), e o contrário da de `stock_adjustment_items`,
 * onde o sinal É a informação.
 *
 * **Nada aqui escreve saldo:** cada linha passa por `lancarMovimento`. Requisitar
 * mais do que há no depósito bate na recusa de saldo negativo como qualquer
 * outra saída — e `permitirNegativo` NÃO é ligado aqui de propósito: a exceção
 * existe para a expedição de venda, onde a peça já foi prometida ao cliente e a
 * nota do fornecedor é que atrasou. Consumo próprio não tem essa urgência, e
 * herdar a permissão em silêncio é exatamente o que o campo foi desenhado para
 * impedir.
 */

import type { BancoTipado } from '../../core/db/tipado.ts'
import { esquema } from '../../core/db/tipado.ts'
import { conflito } from '../../core/http/problema.ts'
import { exigirDepositoUtilizavel } from './deposito.ts'
import { type LinhaDeMovimento, lancarMovimento } from './lancamento.ts'

export type LinhaDaRequisicao = {
  readonly variantId: string
  /** POSITIVA, como texto (`numeric(18,3)`). O CHECK da `0069` recusa o resto. */
  readonly quantity: string
}

export type PedidoDeRequisicao = {
  readonly empresa: string
  readonly locationId: string
  /** PARA QUE saiu. É o que distingue consumo de sumiço. */
  readonly purpose: string
  readonly employeeId: string | null
  readonly linhas: readonly LinhaDaRequisicao[]
}

export type RequisicaoGravada = {
  readonly id: string
  readonly number: string
  readonly movimentos: readonly LinhaDeMovimento[]
}

export async function lancarRequisicao(
  banco: BancoTipado,
  pedido: PedidoDeRequisicao,
): Promise<RequisicaoGravada> {
  const { empresa, locationId, linhas } = pedido

  if (linhas.length === 0) {
    throw conflito('Requisição sem itens não consome nada.')
  }
  await exigirDepositoUtilizavel(banco, locationId)

  const cabecalho = await banco
    .insert(esquema.stock_requisitions)
    .values({
      tenant_id: empresa,
      location_id: locationId,
      purpose: pedido.purpose,
      employee_id: pedido.employeeId,
    })
    .returning({
      id: esquema.stock_requisitions.id,
      number: esquema.stock_requisitions.number,
    })

  const documento = cabecalho[0]
  if (documento === undefined) {
    throw new Error('requisição: INSERT não devolveu o cabeçalho gravado.')
  }

  await banco.insert(esquema.stock_requisition_items).values(
    linhas.map((linha, indice) => ({
      tenant_id: empresa,
      requisition_id: documento.id,
      line_number: indice + 1,
      variant_id: linha.variantId,
      quantity: linha.quantity,
    })),
  )

  const origem = { tipo: 'requisition', documento: documento.id } as const
  const movimentos: LinhaDeMovimento[] = []
  for (const linha of linhas) {
    // `-${quantity}` e não `Number(...) * -1`: a quantidade é `numeric(18,3)` e
    // atravessa como texto exato. Trocar o sinal passando por `number` é trocar
    // precisão por conveniência num número que precisa fechar.
    movimentos.push(
      await lancarMovimento(banco, {
        empresa,
        varianteId: linha.variantId,
        localId: locationId,
        delta: `-${linha.quantity}`,
        motivo: pedido.purpose,
        funcionarioId: pedido.employeeId,
        origem,
      }),
    )
  }

  return { id: documento.id, number: String(documento.number), movimentos }
}
