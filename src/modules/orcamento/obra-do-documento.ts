/**
 * A OBRA do documento de venda — a conferência que orçamento e pedido dividem.
 *
 * O contrato publica `workId` na escrita dos dois desde a web#306, e a regra é
 * uma só: a obra tem de existir NESTA empresa e ser **do mesmo cliente** do
 * documento. A segunda metade é a que carrega risco — `works.customer_id` é
 * `NOT NULL` (`0027`), e um documento apontando para a obra de outro cliente
 * reescreveria esse vínculo pela porta dos fundos: a tela do cliente A passaria
 * a listar um orçamento que está na obra do cliente B, e ninguém saberia por
 * onde isso entrou.
 *
 * Mora aqui, e não em cada módulo, pelo mesmo motivo de `calculo.ts` e de
 * `cancelamento.ts`: duas cópias divergem no dia em que uma delas ganhar um caso
 * novo, e o defeito sai como "o pedido aceita esta obra e o orçamento não".
 *
 * **Não escreve `WHERE tenant_id`**: `works` está sob `FORCE ROW LEVEL
 * SECURITY`, então obra de outra empresa não existe deste lado e a consulta
 * devolve zero linhas — a recusa sai como "não encontrada", que é a verdade do
 * ponto de vista de quem pergunta.
 */

import type { PoolClient } from 'pg'
import type { ErroDeCampo } from '../../core/http/problema.ts'

export async function conferirObra(
  cliente: PoolClient,
  workId: string | null,
  customerId: string | null,
  erros: ErroDeCampo[],
): Promise<void> {
  // Ausente é caso REAL, e não campo faltando: `Obr_codigo` é nulável no legado
  // porque venda de balcão existe.
  if (workId === null) return

  const { rows } = await cliente.query<{ customer_id: string }>(
    'SELECT customer_id FROM works WHERE id = $1',
    [workId],
  )
  const obra = rows[0]
  if (obra === undefined) {
    erros.push({ path: 'workId', message: 'Obra não encontrada nesta empresa.' })
    return
  }
  // A conferência do cliente só é possível quando ele veio; quando não veio, o
  // erro dele já está na lista e repetir aqui daria dois `fields[]` para o mesmo
  // problema.
  if (customerId !== null && obra.customer_id !== customerId) {
    erros.push({ path: 'workId', message: 'Esta obra é de outro cliente.' })
  }
}
