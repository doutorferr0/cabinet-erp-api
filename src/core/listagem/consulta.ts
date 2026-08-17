/**
 * As regras de listagem do contrato, num lugar só.
 *
 * `{rows,total}` · `page` começa em 1 · `pageSize` tem teto 100 · `sortBy` fora
 * da whitelist é 400 · `q` é texto livre sobre os campos que o recurso escolheu e
 * se soma a `filters` com AND.
 *
 * **Nada aqui escreve `WHERE tenant_id`.** Quem recorta é a política do Postgres,
 * sobre a empresa que a borda declarou na transação. A listagem só acrescenta o
 * que o operador pediu.
 *
 * Fora da whitelist é 400 e nunca "ordenação ignorada": pedido recusado em voz
 * alta é bug de quem chamou, aparecendo na hora. Pedido ignorado é resultado
 * errado com a tela mostrando o filtro aplicado — e ninguém desconfia.
 */

import { pedidoInvalido, TIPO } from '../http/problema.ts'
import type { MapaDeCampos } from './campos.ts'
import { sqlDoFiltro } from './filtro.ts'
import { Parametros } from './parametros.ts'

export const PAGINA_PADRAO = 1
export const TAMANHO_PADRAO = 50
/** Teto do contrato. O front recusa acima disto antes de sair; aqui é 400. */
export const TAMANHO_MAXIMO = 100

export type PedidoDeLista = {
  q?: string
  sortBy?: string
  sortDesc?: boolean
  page?: number
  pageSize?: number
  filters?: string
  joinOperator?: string
}

export type Recorte = {
  /** Já pronto para entrar depois do `WHERE` — `true` quando nada foi pedido. */
  onde: string
  ordem: string
  limite: number
  deslocamento: number
  valores: unknown[]
}

export type PlanoDeLista = {
  campos: MapaDeCampos
  /** Colunas do `q`. Vazio = o recurso não oferece busca livre. */
  buscaEm: readonly string[]
  /** Campo do DTO usado quando `sortBy` não vem, e desempate estável sempre. */
  ordemPadrao: string
  /** Condições que o RECURSO impõe (papel, por exemplo), já em SQL com bind. */
  fixas?: (p: Parametros) => string[]
}

export function recortar(pedido: PedidoDeLista, plano: PlanoDeLista): Recorte {
  const p = new Parametros()

  const pagina = pedido.page ?? PAGINA_PADRAO
  if (!Number.isInteger(pagina) || pagina < 1) {
    throw pedidoInvalido(`page começa em 1; veio ${pedido.page}.`, TIPO.paginacaoInvalida)
  }
  const tamanho = pedido.pageSize ?? TAMANHO_PADRAO
  if (!Number.isInteger(tamanho) || tamanho < 1 || tamanho > TAMANHO_MAXIMO) {
    // Teto recusado, não aparado em silêncio: quem pediu 500 e recebeu 100 sem
    // aviso conclui que só existem 100 registros.
    throw pedidoInvalido(
      `pageSize vai de 1 a ${TAMANHO_MAXIMO}; veio ${pedido.pageSize}.`,
      TIPO.paginacaoInvalida,
    )
  }

  const nomeDaOrdem = pedido.sortBy ?? plano.ordemPadrao
  const campoDaOrdem = plano.campos[nomeDaOrdem]
  if (campoDaOrdem === undefined) {
    throw pedidoInvalido(
      `Não dá para ordenar por \`${pedido.sortBy}\`. Aceitos: ${Object.keys(plano.campos).join(', ')}.`,
      TIPO.ordenacaoInvalida,
    )
  }

  const condicoes: string[] = [...(plano.fixas?.(p) ?? [])]

  const busca = pedido.q?.trim()
  if (busca && plano.buscaEm.length > 0) {
    // `q` é UM trecho procurado em N colunas com OR; o conjunto inteiro se soma
    // ao `filters` com AND, como o contrato descreve.
    const marcador = p.proximo(escaparCuringas(busca))
    const alvos = plano.buscaEm.map(
      (coluna) =>
        `sem_acento(${coluna}::text) LIKE '%' || sem_acento(${marcador}) || '%' ESCAPE '\\'`,
    )
    condicoes.push(`(${alvos.join(' OR ')})`)
  }

  const doFiltro = sqlDoFiltro(pedido.filters, pedido.joinOperator, plano.campos, p)
  if (doFiltro !== null) condicoes.push(doFiltro)

  const padrao = plano.campos[plano.ordemPadrao]
  const desempate = padrao === undefined ? '' : `, ${padrao.coluna} ASC`
  return {
    onde: condicoes.length === 0 ? 'true' : condicoes.join(' AND '),
    // Direção e coluna NUNCA vêm do cliente: a coluna sai da whitelist e a
    // direção é um de dois literais. Bind não existe para identificador.
    ordem: `${campoDaOrdem.coluna} ${pedido.sortDesc ? 'DESC' : 'ASC'}${desempate}`,
    limite: tamanho,
    deslocamento: (pagina - 1) * tamanho,
    valores: p.valores,
  }
}

/**
 * `%` e `_` digitados pelo operador são texto procurado, não curinga.
 *
 * Sem isto, buscar `50%` traria a lista inteira — resultado errado sem sintoma.
 */
export function escaparCuringas(bruto: string): string {
  return bruto.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}
