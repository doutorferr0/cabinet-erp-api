/**
 * A TRILHA de indicação do pedido — quem era o Profissional Externo, e quando.
 *
 * O documento guarda `professional_id` no cabeçalho porque é o que a tela lê. O
 * problema é o que essa coluna NÃO guarda: trocá-la por `UPDATE` apaga quem
 * estava antes, e a indicação é o dado que decide comissão. Comissão paga sobre
 * um campo que não sabe quando mudou não se audita — a pergunta "quem indicava
 * quando este pedido foi fechado?" fica sem fonte, e a resposta passa a ser a
 * memória de quem estava na sala.
 *
 * O legado já sabia disso: `VendaIndicacao` tem percentual, principal e
 * **vigência**. A `0037` toma a vigência e deixa o percentual de fora — a
 * participação é assunto do Financeiro, e trazê-la agora seria modelar comissão
 * pela porta da venda.
 *
 * ## Uma vigência aberta por pedido, garantida por ÍNDICE
 *
 * `uq_order_professional_assignments_corrente` é único parcial sobre
 * `(tenant_id, order_id) WHERE ended_at IS NULL`. Duas linhas abertas fariam a
 * trilha responder dois profissionais correntes para o mesmo documento, e quem
 * lesse escolheria pela ordem do plano — que muda sem aviso. A conferência em
 * código não basta: dois cliques simultâneos passam pelos dois `SELECT` antes de
 * qualquer `INSERT`.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'

/**
 * A whitelist do contrato, palavra por palavra: "`sortBy` aceita `startedAt`".
 *
 * UMA só, e de propósito — a trilha é cronológica, e ordenar por nome de
 * profissional esconderia a sequência que é o ponto dela.
 */
export const CAMPOS_DA_TRILHA: MapaDeCampos = {
  startedAt: { coluna: 'a.started_at', variante: 'date' },
}

const COLUNAS = `a.id, a.professional_id, prof.legal_name AS professional_name,
       a.started_at, a.ended_at, a.changed_by_employee_id, a.note`

const DE = `FROM order_professional_assignments a
       LEFT JOIN partners prof ON prof.id = a.professional_id`

export type LinhaDaTrilha = {
  id: string
  professional_id: string | null
  professional_name: string | null
  started_at: Date
  ended_at: Date | null
  changed_by_employee_id: string | null
  note: string | null
}

/** A vigência corrente — a linha aberta. `undefined` quando o pedido nunca teve uma. */
export async function vigenciaCorrente(
  cliente: PoolClient,
  orderId: string,
): Promise<{ id: string; professional_id: string | null } | undefined> {
  const { rows } = await cliente.query<{ id: string; professional_id: string | null }>(
    `SELECT id, professional_id FROM order_professional_assignments
      WHERE order_id = $1 AND ended_at IS NULL`,
    [orderId],
  )
  return rows[0]
}

/**
 * Fecha a vigência aberta e abre a próxima, nesta ordem.
 *
 * A ordem não é estilo: com o `INSERT` primeiro, o índice único parcial recusa a
 * segunda linha aberta e a transferência morre com 500 em vez de gravar. Fechar
 * antes deixa o índice ver uma aberta de cada vez.
 *
 * **O pedido que nunca teve vigência não ganha uma linha vazia retroativa.** A
 * `0037` nasce sobre documentos que já existem, e inventar `started_at` para
 * eles seria afirmar uma data que ninguém registrou: a trilha começa quando a
 * primeira transferência acontece, e a ausência de linhas diz "nunca trocou".
 */
export async function trocarIndicacao(
  cliente: PoolClient,
  empresa: string,
  orderId: string,
  novo: {
    professionalId: string | null
    note: string | null
    porEmpregado: string | null
    anterior: string | null
  },
): Promise<void> {
  await cliente.query(
    `UPDATE order_professional_assignments SET ended_at = now()
      WHERE order_id = $1 AND ended_at IS NULL`,
    [orderId],
  )
  // A vigência que FECHOU precisa existir para a trilha ter as duas pontas. Se o
  // pedido não tinha nenhuma aberta (documento anterior à `0037`, ou que nunca
  // trocou), a linha do estado ANTERIOR nasce aqui, já fechada — senão a trilha
  // diria que o pedido sempre foi de quem é agora, que é a mentira que ela
  // existe para impedir.
  if ((await vigenciaCorrente(cliente, orderId)) === undefined && novo.anterior !== null) {
    await cliente.query(
      `INSERT INTO order_professional_assignments
         (tenant_id, order_id, professional_id, started_at, ended_at)
       SELECT $1, $2, $3, o.created_at, now() FROM orders o WHERE o.id = $2`,
      [empresa, orderId, novo.anterior],
    )
  }
  await cliente.query(
    `INSERT INTO order_professional_assignments
       (tenant_id, order_id, professional_id, changed_by_employee_id, note)
     VALUES ($1,$2,$3,$4,$5)`,
    [empresa, orderId, novo.professionalId, novo.porEmpregado, novo.note],
  )
}

/**
 * A trilha paginada de um pedido.
 *
 * `fixas` carrega o `order_id` para dentro do `WHERE` do recorte, e não uma
 * concatenação ao lado: o valor viaja LIGADO, como todo o resto. Quem recorta
 * por empresa continua sendo a política de RLS — não há `tenant_id` escrito aqui.
 *
 * **A DIREÇÃO padrão é decidida pelo handler, não aqui.** `recortar` lê
 * `sortDesc` do pedido e assume ascendente na ausência, e a trilha se lê de trás
 * para a frente — a pergunta que a abre é "quem é o de agora, e quem era antes
 * dele". Inverter dentro do recorte esconderia a decisão de quem lê o SQL; o
 * handler a toma onde o contrato a promete.
 */
export function recorteDaTrilha(pedido: PedidoDeLista): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_TRILHA,
    buscaEm: [],
    ordemPadrao: 'startedAt',
  })
}

export async function listarTrilha(
  cliente: PoolClient,
  orderId: string,
  recorteDoPedido: Recorte,
): Promise<{ linhas: LinhaDaTrilha[]; total: number }> {
  // O `order_id` entra AQUI, e não no recorte: ele não vem do cliente, vem do
  // caminho — e o recorte é calculado antes de o handler saber se o documento
  // existe. Viaja LIGADO, como todo o resto.
  const recorte = {
    ...recorteDoPedido,
    onde: `a.order_id = $${recorteDoPedido.valores.length + 1}${recorteDoPedido.onde === 'true' ? '' : ` AND ${recorteDoPedido.onde}`}`,
    valores: [...recorteDoPedido.valores, orderId],
  }
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaTrilha & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS}
       ${DE}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/** A linha da trilha como o contrato a publica. */
export function paraDtoDaTrilha(linha: LinhaDaTrilha): Record<string, unknown> {
  return {
    id: linha.id,
    professionalId: linha.professional_id,
    professionalName: linha.professional_name,
    startedAt: linha.started_at,
    endedAt: linha.ended_at,
    changedByEmployeeId: linha.changed_by_employee_id,
    note: linha.note,
  }
}
