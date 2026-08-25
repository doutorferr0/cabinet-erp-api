/**
 * O PERÍODO FECHADO — a trava que faz o fechamento de contas valer alguma coisa.
 *
 * `treasury_closings` (migração `0065`) guarda, por conta, o ÚLTIMO dia
 * conferido (`closed_through`). Este arquivo responde a única pergunta que se
 * faz dessa tabela em tempo de escrita: **esta data já foi fechada nesta
 * conta?** — e recusa com 409 quando foi.
 *
 * ## Por que a recusa mora aqui e não num CHECK
 *
 * A trava é sobre DUAS tabelas: o movimento que está entrando e o fechamento que
 * já existe. Um CHECK só enxerga a linha; um trigger enxergaria as duas, e foi
 * decisão declarada da `0065` não ter trigger — a regra é do módulo, e o módulo
 * é quem sabe transformá-la em `ProblemDetails` com a URN que a tela lê. O que o
 * banco garante é o que só ele pode garantir: que o fechamento não some
 * (`GRANT` sem `DELETE`) e que ele é de uma conta só.
 *
 * ## A leitura é uma consulta por CONTA, dentro da transação do request
 *
 * O índice parcial `ix_treasury_closings_conta`/`_caixa` existe exatamente para
 * esta pergunta (`tenant_id, conta, closed_through DESC`), e por isso ela é
 * barata mesmo repetida — a transferência a faz duas vezes, uma por ponta, e o
 * lote a faz uma vez por destino distinto.
 *
 * **A transferência confere as DUAS pontas, e isso é o contrato falando:** "as
 * duas contam: metade da transferência dentro de um período fechado é o buraco
 * que o fechamento existe para não ter". Conferir só a origem deixaria o dinheiro
 * entrar num extrato já conferido.
 *
 * ## Herança da PR #126
 *
 * `URN_PERIODO_FECHADO` nasceu naquela PR, num arquivo com este nome, à espera de
 * o contrato declarar a URN — e a issue api#112 registrou por escrito que ela
 * migraria para o `TIPO` de `problema.ts` "no mesmo commit que sincronizar o
 * contrato com tesouraria dentro". É este commit, e é de lá que a constante sai
 * agora: `TIPO.periodoFechado`.
 */

import type { PoolClient } from 'pg'
import { conflito, type ErroHttp, TIPO } from '../../core/http/problema.ts'
import type { Destino } from './destino.ts'

/**
 * Recusa a data que cai dentro do que já foi conferido.
 *
 * `closed_through` é o último dia FECHADO, então a comparação é `>=`: lançar no
 * próprio dia do fechamento é lançar dentro dele. Um `>` deixaria o dia da
 * conferência aberto, que é justo o dia que alguém acabou de somar.
 */
export async function exigirPeriodoAberto(
  cliente: PoolClient,
  destino: Destino,
  data: string,
): Promise<void> {
  const fechado = await ultimoFechamento(cliente, destino)
  if (fechado !== null && data <= fechado) {
    throw recusaPorPeriodoFechado(data, fechado)
  }
}

/** As duas pontas da transferência, na ordem em que o operador as vê. */
export async function exigirPeriodoAbertoNasDuas(
  cliente: PoolClient,
  origem: Destino,
  destino: Destino,
  data: string,
): Promise<void> {
  await exigirPeriodoAberto(cliente, origem, data)
  await exigirPeriodoAberto(cliente, destino, data)
}

/**
 * O último dia fechado desta conta, ou `null` se ela nunca foi fechada.
 *
 * `MAX` e não `ORDER BY ... LIMIT 1` por clareza: fechamentos podem entrar fora
 * de ordem (alguém fecha janeiro depois de fevereiro), e o que a trava quer é o
 * maior, não o mais recente. Os dois índices parciais servem os dois ramos.
 */
export async function ultimoFechamento(
  cliente: PoolClient,
  destino: Destino,
): Promise<string | null> {
  const coluna = destino.especie === 'bank' ? 'bank_account_id' : 'cash_register_id'
  const { rows } = await cliente.query<{ fechado: string | null }>(
    `SELECT MAX(closed_through)::text AS fechado
       FROM treasury_closings
      WHERE ${coluna} = $1`,
    [destino.contaId],
  )
  return rows[0]?.fechado ?? null
}

/**
 * A recusa, com a data pedida E a data da trava no `detail`.
 *
 * As duas juntas porque só elas dizem o que fazer: "31/07 está fechado" sem
 * dizer até quando manda o operador tentar 30/07, 29/07, uma por vez. O
 * discriminador viaja em `type` (a URN), nunca num campo extra — o serializador
 * do Fastify apaga em silêncio o que não está em `ProblemDetails`.
 */
export function recusaPorPeriodoFechado(data: string, fechadoAte: string): ErroHttp {
  return conflito(
    `A data ${data} está dentro de período já fechado (conferido até ${fechadoAte}).`,
    TIPO.periodoFechado,
  )
}
