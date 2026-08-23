/**
 * A ESCRITA do kardex, separada da rota que a estreou.
 *
 * Até a `0062` havia um caminho só que movia estoque: `CreateStockMovement`, o
 * lançamento de tela. A separação de venda é o segundo, e ele move estoque pelos
 * mesmos cinco passos, na mesma ordem, pelas mesmas razões — só muda a ORIGEM
 * (`sale` com o pedido na mão, em vez de `manual`) e quem chama.
 *
 * **Por que extrair em vez de repetir.** É a mesma regra do CLAUDE.md sobre
 * listagem: fronteira em duas cópias vira duas fronteiras. Aqui a "fronteira" é
 * a ordem das escritas, e ela não é estilo — é o que evita deadlock. A ordem
 * COMPLETA, contando o passo que o chamador dá antes:
 *
 *   depósito (resolvido pelo chamador) → `product_tenant` → `stock_balances`
 *   → `product_tenant` (delta) → `stock_movements`
 *
 * Dois movimentos simultâneos na mesma variante pegam as mesmas travas na mesma
 * ordem e serializam. Uma segunda cópia que invertesse dois passos produziria um
 * deadlock que só aparece sob concorrência, em produção, e some quando alguém
 * tenta reproduzir.
 *
 * **O depósito subiu para o chamador quando esta função nasceu, e é por isso que
 * a ordem está reescrita aqui e em `rotas.ts`:** até a `0062` ele era resolvido
 * DEPOIS do `INSERT` em `product_tenant`, porque havia um caminho só. Agora há
 * dois, e `locationId` é parâmetro — quem escolhe o galpão é quem tem o
 * documento na mão. A ordem continua ÚNICA para os dois caminhos, que é o que a
 * garantia exige; o que mudou é qual ela é.
 *
 * **A conta de `balance_after` sai do `RETURNING`, nunca de uma segunda
 * consulta.** O `ON CONFLICT DO UPDATE` trava a linha e devolve o valor que de
 * fato ficou; ler o saldo depois seria a janela por onde kardex e cache
 * divergem.
 *
 * **Este módulo NÃO decide política.** Ele grava e devolve o saldo resultante; a
 * recusa por saldo negativo é do CHAMADOR, e essa separação é o motivo de o
 * arquivo existir num lugar próprio em vez de virar mais um parâmetro da rota:
 *
 *   · O lançamento de TELA recusa (409): quem digita 40 numa saída de 10 errou o
 *     número, e deixar passar transforma erro de digitação em saldo fantasma.
 *   · A SEPARAÇÃO de venda NÃO recusa: peça vendida sai antes de a nota de
 *     entrada ser lançada — é a rotina da loja, não um defeito —, e é a mesma
 *     razão pela qual o ADR-009 deixou `stock_balances.qty` sem CHECK de sinal.
 *     Recusar aqui pararia a operação por causa da papelada do fornecedor.
 */

import { and, eq, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { colunasDaOrigem, type OrigemDoMovimento } from './origem.ts'

/** O movimento a gravar. `locationId` já vem RESOLVIDO — quem escolhe o
 *  depósito (o pedido do corpo, ou o padrão da empresa) é o chamador. */
export type MovimentoAGravar = {
  empresa: string
  variantId: string
  locationId: string
  /** Positivo entra, negativo sai. Zero é aceito — o contrato não o proíbe. */
  delta: number
  reason: string
  employeeId: string | null
  origem: OrigemDoMovimento
}

export type MovimentoGravado = {
  id: string
  variant_id: string
  location_id: string
  delta: string
  balance_after: string
  reason: string
  occurred_at: Date | string
  employee_id: string | null
}

/**
 * Os cinco passos, na ordem fixa. Devolve a linha gravada — inclusive
 * `balance_after`, que é o número sobre o qual o chamador decide se recusa.
 */
export async function movimentarEstoque(
  banco: BancoTipado,
  movimento: MovimentoAGravar,
): Promise<MovimentoGravado> {
  const { empresa, variantId, locationId, delta } = movimento
  const passo = String(delta)

  // 1. A linha da empresa nasce aqui se ainda não nasceu — preço e mínimo seguem
  //    nos defaults até alguém decidir precificar. Estoque é fato físico, preço é
  //    decisão comercial, e um não espera o outro (decisão do user, 2026-08-18).
  await banco
    .insert(esquema.product_tenant)
    .values({ tenant_id: empresa, variant_id: variantId })
    .onConflictDoNothing()

  // 2. O saldo DAQUELE depósito, por delta e com trava de linha.
  const saldoDoLocal = await banco
    .insert(esquema.stock_balances)
    .values({ tenant_id: empresa, location_id: locationId, variant_id: variantId, qty: passo })
    .onConflictDoUpdate({
      target: [
        esquema.stock_balances.tenant_id,
        esquema.stock_balances.location_id,
        esquema.stock_balances.variant_id,
      ],
      set: {
        qty: sql`${esquema.stock_balances.qty} + ${passo}::numeric`,
        updated_at: sql`now()`,
      },
    })
    .returning({ qty: esquema.stock_balances.qty })

  // 3. E o total da empresa, que é o que `ProductVariantDto` carrega. O mesmo
  //    delta, na mesma transação: a soma dos depósitos e este número andam
  //    juntos ou não andam.
  await banco
    .update(esquema.product_tenant)
    .set({
      stock_qty: sql`${esquema.product_tenant.stock_qty} + ${passo}::numeric`,
      updated_at: sql`now()`,
    })
    .where(eq(esquema.product_tenant.variant_id, variantId))

  // 4. O kardex, por último, com o "onde", o saldo do local e o "de onde".
  const gravado = await banco
    .insert(esquema.stock_movements)
    .values({
      tenant_id: empresa,
      variant_id: variantId,
      location_id: locationId,
      delta: passo,
      balance_after: saldoDoLocal[0]?.qty as string,
      reason: movimento.reason,
      employee_id: movimento.employeeId,
      ...colunasDaOrigem(movimento.origem),
    })
    .returning({
      id: esquema.stock_movements.id,
      variant_id: esquema.stock_movements.variant_id,
      location_id: esquema.stock_movements.location_id,
      delta: esquema.stock_movements.delta,
      balance_after: esquema.stock_movements.balance_after,
      reason: esquema.stock_movements.reason,
      occurred_at: esquema.stock_movements.occurred_at,
      employee_id: esquema.stock_movements.employee_id,
    })

  const linha = gravado[0]
  // Vazio aqui não é "nada a fazer": é a política tendo recusado a gravação, e
  // seguir daqui devolveria sucesso sobre uma escrita que não aconteceu.
  if (linha === undefined) throw new Error('INSERT do movimento não devolveu linha')
  return linha
}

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
