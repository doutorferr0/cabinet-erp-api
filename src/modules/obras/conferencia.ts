/**
 * A conferência da OBRA na escrita de um documento — orçamento e pedido.
 *
 * Vive aqui, no módulo dono da entidade, e não numa cópia dentro de cada
 * documento. Ela é regra de FRONTEIRA, e fronteira em duas cópias vira duas
 * fronteiras: no dia em que uma das cópias apertar a regra e a outra não, o
 * orçamento recusa a obra que o pedido aceita — e o defeito aparece como "o
 * mesmo documento, convertido, mudou de resposta", que é onde ninguém procura.
 * As duas cópias que existiam antes disto (`orcamento/rotas.ts` e
 * `vendas/rotas.ts`) eram idênticas menos a palavra final da mensagem.
 *
 * **Nenhuma consulta daqui escreve `WHERE tenant_id`.** `works` é tabela por
 * empresa: quem recorta é a política, sobre a empresa que a borda declarou na
 * transação deste request. Obra de outra empresa não volta da consulta, e por
 * isso cai — corretamente — em "não encontrada".
 */

import type { PoolClient } from 'pg'
import type { ErroDeCampo } from '../../core/http/problema.ts'

/** A palavra que nomeia o documento na recusa. */
export type DocumentoDaObra = 'orçamento' | 'pedido'

/**
 * Empilha em `erros` a recusa de `workId`, quando houver. Não lança: o chamador
 * junta os campos inválidos e responde 400 uma vez só, com `fields[]`.
 *
 * **As duas recusas são DISTINTAS aqui, e isso não contradiz o 404 de
 * `customerId`.** Lá, "não existe" e "existe no grupo, mas esta empresa não o
 * enxerga" viram a mesma resposta de propósito, porque distinguir contaria a
 * carteira da empresa vizinha. Aqui as duas obras comparadas são da MESMA
 * empresa — o RLS já recortou antes da comparação —, e quem pergunta já
 * enxerga as duas. Juntar as respostas não protegeria nada e faria o servidor
 * dizer "não pertence ao cliente" sobre uma obra que ele simplesmente não tem,
 * mandando quem integra procurar um vínculo que nunca existiu.
 */
export async function conferirObra(
  cliente: PoolClient,
  workId: string | null,
  customerId: string | undefined,
  erros: ErroDeCampo[],
  documento: DocumentoDaObra,
): Promise<void> {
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

  // `customerId` ausente já foi recusado no seu próprio campo por quem confere o
  // cliente. Sem esta guarda, `undefined !== '...'` empilharia um segundo erro
  // em `workId` culpando a obra pelo campo que faltou no cliente.
  if (customerId === undefined) return

  if (obra.customer_id !== customerId) {
    erros.push({
      path: 'workId',
      message: `A obra não pertence ao cliente do ${documento}.`,
    })
  }
}
