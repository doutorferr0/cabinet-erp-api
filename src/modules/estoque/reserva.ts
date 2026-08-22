/**
 * A RESERVA de saldo, separada do LANÇAMENTO no kardex.
 *
 * `reservarEstoque` mexe em `stock_balances.quantity_allocated` e em mais nada:
 * ela não escreve no kardex, não toca `product_tenant` e não muda `qty`. É por
 * isso que ela mora aqui e não em `lancamento.ts` — são duas invariantes, e a
 * reserva é a única que pode acontecer SEM que nada tenha se movido de lugar.
 *
 * Nasceu junto com a separação de venda, dentro de um `movimentar.ts` que
 * também trazia a sequência do kardex. Essa segunda metade era a MESMA
 * invariante que `lancamento.ts` já guardava desde o recebimento de compra — os
 * mesmos cinco passos, na mesma ordem, pelas mesmas razões —, e duas cópias da
 * ordem das travas é exatamente o deadlock que as duas se propunham a evitar.
 * Ficou a metade que é só desta rotina.
 */

import { and, eq, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'

/**
 * A RESERVA do saldo — `stock_balances.quantity_allocated`, a coluna que a
 * `0035` criou declarando que só ganharia sentido com a separação de venda.
 *
 * Ganhou. Liberar para separação RESERVA a peça (`+`), e separar a consome
 * (`-`), na mesma transação em que o kardex baixa: disponível é `qty -
 * quantity_allocated`, e o número que a próxima venda vê já desconta o que esta
 * prometeu.
 *
 * **A linha de saldo nasce aqui se não existir**, com `qty` zero. Reservar peça
 * de um depósito que nunca a viu é caso REAL — o pedido foi liberado antes de a
 * mercadoria chegar — e recusar transformaria sequência normal da loja em erro.
 * O saldo fica negativo por disponibilidade, que é o que ele deve dizer.
 *
 * **Reserva negativa é recusada pelo BANCO** (`ck_stock_balances_reserva_nao_
 * negativa`, `0035`), e não aqui: liberar de menos não é estado, é subtração a
 * mais numa liberação — defeito de contagem, e o lugar de recusar defeito de
 * contagem é a invariante, não o handler que alguém pode esquecer de chamar.
 */
export async function reservarEstoque(
  banco: BancoTipado,
  reserva: { empresa: string; variantId: string; locationId: string; delta: number },
): Promise<void> {
  const passo = String(reserva.delta)

  // **Os dois sentidos usam comandos DIFERENTES, e a razão foi MEDIDA, não
  // suposta:** `INSERT ... ON CONFLICT DO UPDATE` valida os CHECK da tabela sobre
  // o tuple PROPOSTO, antes de descobrir que há conflito — `ExecConstraints` roda
  // na inserção especulativa. Um UPSERT com `quantity_allocated = -3` nos
  // `values` reprova em `ck_stock_balances_reserva_nao_negativa` mesmo quando a
  // linha existe com 10 reservados e o resultado seria 7. O sintoma é uma
  // violação de constraint que a leitura da tabela desmente, e o caminho do
  // UPDATE nunca chega a rodar.
  //
  // Corrigir clampando o valor do `values` esconderia o defeito de verdade que
  // esta assimetria expõe: **liberar de menos não é a mesma operação de liberar
  // de mais.** Reservar cria linha (a peça pode não estar naquele galpão ainda);
  // DESreservar não pode criar nada — só se desfaz o que foi feito.
  if (reserva.delta < 0) {
    const afetadas = await banco
      .update(esquema.stock_balances)
      .set({
        quantity_allocated: sql`${esquema.stock_balances.quantity_allocated} + ${passo}::numeric`,
        updated_at: sql`now()`,
      })
      .where(
        and(
          eq(esquema.stock_balances.location_id, reserva.locationId),
          eq(esquema.stock_balances.variant_id, reserva.variantId),
        ),
      )
      .returning({ id: esquema.stock_balances.variant_id })

    // Zero linhas aqui é defeito, não "nada a fazer": significa desreservar peça
    // num depósito que nunca a reservou. Seguir daqui baixaria o estoque com a
    // reserva presa em OUTRO lugar, e o sintoma seria disponível menor que o real
    // sem nada errado à vista.
    if (afetadas.length === 0) {
      throw new Error('não há reserva a desfazer para esta variante neste depósito')
    }
    return
  }

  await banco
    .insert(esquema.stock_balances)
    .values({
      tenant_id: reserva.empresa,
      location_id: reserva.locationId,
      variant_id: reserva.variantId,
      qty: '0',
      quantity_allocated: passo,
    })
    .onConflictDoUpdate({
      target: [
        esquema.stock_balances.tenant_id,
        esquema.stock_balances.location_id,
        esquema.stock_balances.variant_id,
      ],
      set: {
        quantity_allocated: sql`${esquema.stock_balances.quantity_allocated} + ${passo}::numeric`,
        updated_at: sql`now()`,
      },
    })
}
