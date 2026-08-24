/**
 * O FECHAMENTO de contas por período, e a recusa que ele produz.
 *
 * Fechar é declarar "esta conta já foi conferida até este dia". A partir daí,
 * lançamento com data dentro do período fechado é recusado — senão o relatório
 * de ontem e o de hoje discordam sobre o mesmo passado, e quem descobre é o
 * contador.
 *
 * ## Onde a trava mora, e por que em DOIS lugares
 *
 * A garantia é do BANCO (`tg_cash_movements_periodo_aberto`, na `0065`): ela
 * vale para todo caminho de escrita, inclusive os que ainda não existem —
 * importação, carga do legado, o handler que amanhã alguém escreve.
 *
 * Este arquivo confere ANTES, e não é redundância: o trigger devolve
 * `PostgresError` com `errcode` e uma frase de banco, e o que a tela precisa é
 * de um problema com a data em campo próprio. A conferência daqui é quem produz
 * a mensagem; o trigger é quem garante que ela não pode ser contornada.
 *
 * **E o erro do trigger é traduzido de volta**, porque entre ler a última data
 * fechada e gravar o movimento cabe um fechamento de outra transação. Sem a
 * tradução, essa corrida — rara e real — sairia como 500.
 *
 * ## O que este arquivo NÃO faz, e é dívida declarada
 *
 * Não devolve `ProblemDetails`. O discriminador de erro viaja em `type` (URN), e
 * URN nova é do CONTRATO: `tests/titulos-do-contrato.test.ts` exige que todo tipo
 * que o servidor emite tenha linha na tabela do `openapi-v1.json`, e o contrato
 * não conhece tesouraria (FASE A não foi aberta — issue api#112). Então o
 * módulo lança erro de DOMÍNIO, com os dados que a URN vai precisar, e a
 * tradução para HTTP entra junto com a rota. A URN proposta está em
 * `URN_PERIODO_FECHADO`, para que a PR do contrato tenha o que copiar.
 */

import type { PoolClient } from 'pg'
import { type ContaDeDinheiro, colunasDaConta, nomeDoTipo } from './conta.ts'

/**
 * A URN que esta recusa vai usar quando a rota existir — proposta, não emitida.
 *
 * Ela NÃO entra em `TIPO` de `src/core/http/problema.ts` hoje: aquele
 * vocabulário é conferido contra o contrato texto a texto, e uma URN que o
 * contrato não publica reprovaria a bateria. Fica aqui como o que é — a forma
 * proposta para a FASE A —, e migra para lá no mesmo commit que sincronizar o
 * contrato com a tesouraria dentro.
 */
export const URN_PERIODO_FECHADO = 'urn:cabinet:erro:periodo-fechado'

/** O `errcode` que o trigger da `0065` levanta. Classe 55: estado do objeto. */
const ERRCODE_PERIODO_FECHADO = '55000'

/**
 * Lançamento recusado porque a conta já está fechada naquela data.
 *
 * Carrega a data pedida e a última fechada, e não só a frase: é isso que permite
 * à tela oferecer "lançar no primeiro dia aberto" em vez de deixar o operador
 * descobrir o limite por tentativa.
 */
export class PeriodoFechado extends Error {
  readonly conta: ContaDeDinheiro
  readonly diaPedido: string
  readonly fechadoAte: string

  constructor(conta: ContaDeDinheiro, diaPedido: string, fechadoAte: string) {
    super(
      `Lançamento em ${diaPedido} recusado: a ${nomeDoTipo(conta)} está fechada até ${fechadoAte}.`,
    )
    this.name = 'PeriodoFechado'
    this.conta = conta
    this.diaPedido = diaPedido
    this.fechadoAte = fechadoAte
  }
}

/** Fechar a mesma conta para trás do que já está fechado não fecha nada. */
export class FechamentoRetroativo extends Error {
  readonly fechadoAte: string

  constructor(diaPedido: string, fechadoAte: string) {
    super(`A conta já está fechada até ${fechadoAte}; fechar em ${diaPedido} não avança nada.`)
    this.name = 'FechamentoRetroativo'
    this.fechadoAte = fechadoAte
  }
}

/**
 * A última data conferida desta conta, ou `null` se ela nunca foi fechada.
 *
 * Sem `WHERE tenant_id`: quem recorta é a política do Postgres. O par de colunas
 * é comparado com `IS NOT DISTINCT FROM` porque uma delas é sempre nula — `=`
 * com nulo devolve nulo, e a linha do caixa sumiria da conta do caixa.
 */
export async function ultimoDiaFechado(
  cliente: PoolClient,
  conta: ContaDeDinheiro,
): Promise<string | null> {
  const colunas = colunasDaConta(conta)
  const { rows } = await cliente.query<{ fechado_ate: string | null }>(
    `SELECT max(closed_through)::text AS fechado_ate
       FROM treasury_closings
      WHERE bank_account_id  IS NOT DISTINCT FROM $1
        AND cash_register_id IS NOT DISTINCT FROM $2`,
    [colunas.bank_account_id, colunas.cash_register_id],
  )
  return rows[0]?.fechado_ate ?? null
}

/**
 * Recusa o dia se ele já foi fechado. Chamada por toda escrita do módulo.
 *
 * `dia <= fechadoAte` e não `<`: fechar "até 31/08" inclui o dia 31. É a leitura
 * que o operador faz da tela, e a mesma que o trigger faz no banco — as duas
 * comparações são a mesma comparação de propósito, e há caso na bateria cobrando
 * que elas não se separem.
 */
export async function exigirPeriodoAberto(
  cliente: PoolClient,
  conta: ContaDeDinheiro,
  dia: string,
): Promise<void> {
  const fechadoAte = await ultimoDiaFechado(cliente, conta)
  if (fechadoAte !== null && dia <= fechadoAte) {
    throw new PeriodoFechado(conta, dia, fechadoAte)
  }
}

/**
 * Fecha a conta até o dia informado.
 *
 * Fechamento é APPEND: a `0065` não dá `DELETE` nem `UPDATE` em
 * `treasury_closings`, então a linha nova não substitui a anterior — ela avança
 * o limite, e o histórico de quem conferiu o quê fica inteiro. Por isso a única
 * recusa aqui é fechar para TRÁS: seria uma linha que não muda o limite (o
 * `max()` continua o mesmo) e daria ao operador a impressão de ter desfeito o
 * fechamento anterior.
 */
export async function fecharPeriodo(
  cliente: PoolClient,
  empresa: string,
  entrada: {
    readonly conta: ContaDeDinheiro
    readonly ate: string
    readonly colaboradorId?: string | null
  },
): Promise<{ readonly id: string; readonly fechadoAte: string }> {
  const jaFechado = await ultimoDiaFechado(cliente, entrada.conta)
  if (jaFechado !== null && entrada.ate <= jaFechado) {
    throw new FechamentoRetroativo(entrada.ate, jaFechado)
  }

  const colunas = colunasDaConta(entrada.conta)
  const { rows } = await cliente.query<{ id: string; closed_through: string }>(
    `INSERT INTO treasury_closings
       (tenant_id, bank_account_id, cash_register_id, closed_through, employee_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, closed_through::text AS closed_through`,
    [
      empresa,
      colunas.bank_account_id,
      colunas.cash_register_id,
      entrada.ate,
      entrada.colaboradorId ?? null,
    ],
  )

  const linha = rows[0]
  if (linha === undefined) {
    // Só chega aqui se a política recusou a linha — `WITH CHECK` sobre uma
    // empresa que não é a declarada. Falhar alto é o certo: seguir daqui diria
    // "fechado" para quem não fechou nada.
    throw new Error('o fechamento não foi gravado — a política recusou a linha')
  }
  return { id: linha.id, fechadoAte: linha.closed_through }
}

/**
 * Traduz a recusa do TRIGGER no mesmo erro de domínio da conferência prévia.
 *
 * Existe pela corrida: entre `exigirPeriodoAberto` ler e o INSERT gravar, outra
 * transação pode ter fechado o período. Sem esta tradução, esse caso — o único
 * em que o trigger fala antes do módulo — sairia como 500, e a tela mostraria
 * "erro interno" para uma recusa que tem explicação e saída.
 *
 * Casa por `code`, nunca pelo texto da mensagem: texto de exceção do Postgres
 * muda com a localidade do servidor, e casar por texto é a guarda que fica verde
 * na máquina de quem escreveu e some em produção.
 */
export function ehRecusaDePeriodoFechado(erro: unknown): boolean {
  return (
    typeof erro === 'object' &&
    erro !== null &&
    'code' in erro &&
    (erro as { code?: unknown }).code === ERRCODE_PERIODO_FECHADO
  )
}
