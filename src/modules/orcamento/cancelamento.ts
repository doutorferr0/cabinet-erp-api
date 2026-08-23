/**
 * O MOTIVO do cancelamento — a conferência que os dois documentos compartilham.
 *
 * Orçamento e pedido cancelam pela mesma regra: motivo é item da lista de apoio
 * `MOTIVO_CANCELAMENTO` (o `Mod_codigo` do legado), a nota é texto livre de até
 * 200 caracteres, e o corpo inteiro é opcional. Duas cópias desta função
 * divergiriam no dia em que uma delas ganhasse um kind novo ou um limite outro,
 * e o defeito sairia como "o pedido aceita este motivo e o orçamento não".
 *
 * Mora AQUI e não no módulo de vendas pela mesma razão que `calculo.ts`: o
 * módulo do pedido já importa deste, e a dependência ao contrário faria ciclo.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos, type ErroDeCampo } from '../../core/http/problema.ts'

/** O corpo de `POST .../cancel`. Ausente por inteiro é caso legítimo. */
export type CorpoDeCancelamento = { reasonId?: string | null; note?: string | null }

/** O limite de `cancel_note` no banco e no contrato — um número, um lugar. */
const MAXIMO_DA_NOTA = 200

/**
 * Confere o motivo pelo KIND, e não só pela existência.
 *
 * `catalog_lookups` guarda listas de assuntos diferentes na mesma tabela; um id
 * de MARCA passaria por "existe" e o documento sairia cancelado por "EVOLED" —
 * é o defeito da api#72 (escrita aceita lookup do kind errado), e a conferência
 * é a mesma: id + kind, numa consulta só.
 *
 * **Não escreve `WHERE tenant_id` porque não há um:** `catalog_lookups` é tabela
 * da ORGANIZAÇÃO (`0001`), digitada uma vez para o grupo inteiro, como
 * `products` e `services`. Não existe "motivo de outra empresa" — quem recorta
 * aqui é o `kind`, e é só ele que separa a lista de motivos da lista de marcas.
 */
export async function conferirMotivo(
  cliente: PoolClient,
  corpo: CorpoDeCancelamento | null,
): Promise<{ reasonId: string | null; note: string | null }> {
  const reasonId = corpo?.reasonId ?? null
  const note = corpo?.note ?? null
  const erros: ErroDeCampo[] = []

  if (reasonId !== null) {
    const { rows } = await cliente.query<{ id: string }>(
      `SELECT id FROM catalog_lookups WHERE id = $1 AND kind = 'MOTIVO_CANCELAMENTO'`,
      [reasonId],
    )
    if (rows[0] === undefined) {
      erros.push({ path: 'reasonId', message: 'Motivo de cancelamento não encontrado.' })
    }
  }
  if ((note?.length ?? 0) > MAXIMO_DA_NOTA) {
    erros.push({
      path: 'note',
      message: `A observação tem no máximo ${MAXIMO_DA_NOTA} caracteres.`,
    })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
  return { reasonId, note }
}
