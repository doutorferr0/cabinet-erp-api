/**
 * O AJUSTE EM LOTE — uma decisão, um motivo, N efeitos no kardex (`0069`).
 *
 * O que ele resolve não é digitação: é RASTRO. Sem documento, corrigir vinte
 * linhas depois de um inventário mal lançado são vinte movimentos `manual`
 * soltos, cada um com o motivo repetido à mão em `reason` — e desfazer o lote
 * vira casar texto livre digitado por gente. A `0035` fechou essa porta para as
 * origens que ela conhecia; esta migração a fecha para o lote.
 *
 * **Ajuste NÃO é balanço, e as duas tabelas existem por isso.** O balanço guarda
 * o ESPERADO congelado e o CONTADO, e a diferença é derivada — ele responde "o
 * que achamos quando fomos olhar". O ajuste guarda o DELTA que alguém decidiu
 * aplicar, sem contagem atrás — ele responde "o que decidimos mexer, e por quê".
 * Um mesmo `-3` significa coisas diferentes nos dois, e é a origem
 * (`inventory` × `adjustment`) que preserva a diferença no kardex.
 *
 * **Nada aqui escreve saldo:** cada linha passa por `lancarMovimento`, que é a
 * única escrita de estoque do repositório. Em particular, a recusa de saldo
 * negativo do depósito vale sem este arquivo saber dela — um lote que tire mais
 * do que há bate na mesma parede que a tela, e o `ROLLBACK` da borda desfaz o
 * documento inteiro junto com as linhas já lançadas.
 */

import type { BancoTipado } from '../../core/db/tipado.ts'
import { esquema } from '../../core/db/tipado.ts'
import { conflito } from '../../core/http/problema.ts'
import { exigirDepositoUtilizavel } from './deposito.ts'
import { type LinhaDeMovimento, lancarMovimento } from './lancamento.ts'

export type LinhaDoAjuste = {
  readonly variantId: string
  /**
   * COM SINAL, como texto (`numeric(18,3)`). Negativo é o caso comum — perda,
   * quebra, sobra devolvida —, positivo é peça achada. Ver a nota de precisão em
   * `PedidoDeLancamento.delta`.
   */
  readonly delta: string
}

export type PedidoDeAjuste = {
  readonly empresa: string
  readonly locationId: string
  readonly reason: string
  readonly employeeId: string | null
  readonly linhas: readonly LinhaDoAjuste[]
}

export type AjusteGravado = {
  readonly id: string
  readonly number: string
  readonly movimentos: readonly LinhaDeMovimento[]
}

export async function lancarAjuste(
  banco: BancoTipado,
  pedido: PedidoDeAjuste,
): Promise<AjusteGravado> {
  const { empresa, locationId, linhas } = pedido

  // Documento sem linha grava cabeçalho e não mexe em nada — um ajuste que não
  // ajustou. Nenhum CHECK pega isso (não há como contar linhas de outra tabela),
  // então é aqui ou em lugar nenhum. Mesma recusa da transferência.
  if (linhas.length === 0) {
    throw conflito('Ajuste sem itens não mexe em nada.')
  }
  await exigirDepositoUtilizavel(banco, locationId)

  const cabecalho = await banco
    .insert(esquema.stock_adjustments)
    .values({
      tenant_id: empresa,
      location_id: locationId,
      reason: pedido.reason,
      employee_id: pedido.employeeId,
    })
    .returning({
      id: esquema.stock_adjustments.id,
      number: esquema.stock_adjustments.number,
    })

  const documento = cabecalho[0]
  if (documento === undefined) {
    throw new Error('ajuste: INSERT não devolveu o cabeçalho gravado.')
  }

  await banco.insert(esquema.stock_adjustment_items).values(
    linhas.map((linha, indice) => ({
      tenant_id: empresa,
      adjustment_id: documento.id,
      line_number: indice + 1,
      variant_id: linha.variantId,
      delta: linha.delta,
    })),
  )

  const origem = { tipo: 'adjustment', documento: documento.id } as const
  const movimentos: LinhaDeMovimento[] = []
  for (const linha of linhas) {
    movimentos.push(
      await lancarMovimento(banco, {
        empresa,
        varianteId: linha.variantId,
        localId: locationId,
        delta: linha.delta,
        motivo: pedido.reason,
        funcionarioId: pedido.employeeId,
        origem,
      }),
    )
  }

  return { id: documento.id, number: String(documento.number), movimentos }
}
