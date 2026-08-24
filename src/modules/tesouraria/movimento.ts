/**
 * O LANÇAMENTO avulso — a entrada e a saída de dinheiro numa conta.
 *
 * É a escrita mais simples do módulo e a que todas as outras usam: a
 * transferência grava dois destes, e a baixa de título gravará um.
 *
 * **A origem é TIPADA**, no mesmo desenho de `src/modules/estoque/origem.ts`: a
 * `0065` amarra `source_type`, `source_id` e `source_number` por CHECK, e a
 * união discriminada daqui faz o par incoerente não compilar.
 *
 * **`settlement` é o elo baixa→conta/caixa, e ele continua faltando mesmo com o
 * G6 pronto.** `financial_settlements` (`0071`) grava `payment_mode_id` — o MEIO
 * pelo qual o dinheiro andou, "dinheiro", "boleto", "cartão" —, e meio não é
 * conta: nenhuma coluna de lá diz em QUAL banco ou caixa o valor entrou. Quem
 * fechar esse elo grava um lançamento daqui com `{ tipo: 'settlement',
 * documentoId }`, e o vocabulário já o aceita desde a `0065`.
 */

import type { PoolClient } from 'pg'
import { type ContaDeDinheiro, colunasDaConta } from './conta.ts'
import {
  ehRecusaDePeriodoFechado,
  exigirPeriodoAberto,
  PeriodoFechado,
  ultimoDiaFechado,
} from './fechamento.ts'

/**
 * De onde veio o lançamento.
 *
 * `transfer` NÃO está aqui de propósito: ela não é escolha de quem lança, é
 * consequência de transferir. Quem a grava é `transferencia.ts`, pelo caminho
 * interno — deixá-la nesta união deixaria representável um movimento que se diz
 * de transferência sem par nenhum atrás, que é exatamente o que o módulo existe
 * para impedir.
 *
 * **`installment` carrega o ORDINAL, e é a única que carrega.** As parcelas do
 * documento não têm `id` próprio: a PK de `order_installments` (`0048`) é
 * `(tenant_id, order_id, number)`, e a identidade da parcela é o par documento +
 * ordinal. Com o documento sozinho, "recebi a 3ª de 6" ficaria indistinguível de
 * "entrou dinheiro do pedido X". As outras origens não têm linha numerada, e o
 * `ck_cash_movements_parcela` recusa ordinal fora daqui — o tipo recusa antes.
 */
export type OrigemDoLancamento =
  | { readonly tipo: 'manual' }
  | {
      readonly tipo: 'settlement' | 'sale' | 'purchase' | 'commission'
      readonly documentoId: string
    }
  | { readonly tipo: 'installment'; readonly documentoId: string; readonly parcela: number }

export type Lancamento = {
  readonly conta: ContaDeDinheiro
  /** `in` entra dinheiro, `out` sai. O valor é sempre grandeza — ver a `0065`. */
  readonly sentido: 'in' | 'out'
  readonly valorEmCentavos: number
  /** O dia de caixa, `YYYY-MM-DD`. Não é instante — ver `occurred_on` na `0065`. */
  readonly dia: string
  readonly descricao: string
  /** `catalog_lookups` kind `PLANO_CONTA` — FK SIMPLES. Quem confere o kind é a borda. */
  readonly planoDeContaId?: string | null | undefined
  /** `cost_centers` (`0058`), FK COMPOSTA: o centro de custo é da EMPRESA. */
  readonly centroDeCustoId?: string | null | undefined
  readonly origem?: OrigemDoLancamento | undefined
  readonly colaboradorId?: string | null | undefined
}

/** Valor que não é inteiro de centavos não é dinheiro — é arredondamento futuro. */
export class ValorInvalido extends Error {
  constructor(valor: number) {
    super(`O valor ${valor} não é um número inteiro de centavos maior que zero.`)
    this.name = 'ValorInvalido'
  }
}

/** Parcela é ordinal: 1ª, 2ª, 3ª. Zero e fração não numeram linha nenhuma. */
export class OrdinalInvalido extends Error {
  constructor(ordinal: number) {
    super(`A parcela ${ordinal} não é um ordinal — o primeiro é 1.`)
    this.name = 'OrdinalInvalido'
  }
}

/**
 * Grava um lançamento na conta, recusando data em período fechado.
 *
 * Recebe `cliente`, e não `pool`: quem abre a transação e declara a empresa é
 * `comEmpresa`, na borda. É o que permite a transferência gravar os dois lados e
 * o cabeçalho na MESMA unidade de trabalho — passar o pool aqui faria cada
 * escrita pegar a sua conexão, e "dois movimentos ou nenhum" deixaria de ser
 * verdade no primeiro erro.
 */
export async function lancar(
  cliente: PoolClient,
  empresa: string,
  entrada: Lancamento,
): Promise<string> {
  conferirValor(entrada.valorEmCentavos)
  if (entrada.origem?.tipo === 'installment') conferirOrdinal(entrada.origem.parcela)
  await exigirPeriodoAberto(cliente, entrada.conta, entrada.dia)
  return await gravar(cliente, empresa, entrada, { origemTransferencia: null })
}

/**
 * O INSERT, sem a conferência prévia — usado por `lancar` e pela transferência.
 *
 * `origemTransferencia` é o id do cabeçalho quando o movimento é uma perna do
 * par; nulo em lançamento avulso. É por aqui que `source_type = 'transfer'`
 * entra, e é por isso que ele não está na união de `OrigemDoLancamento`.
 */
export async function gravar(
  cliente: PoolClient,
  empresa: string,
  entrada: Lancamento,
  ligacao: { readonly origemTransferencia: string | null },
): Promise<string> {
  const colunas = colunasDaConta(entrada.conta)
  const origem = entrada.origem ?? { tipo: 'manual' as const }

  const [tipoDaOrigem, documento, ordinal] =
    ligacao.origemTransferencia !== null
      ? (['transfer', null, null] as const)
      : origem.tipo === 'manual'
        ? (['manual', null, null] as const)
        : origem.tipo === 'installment'
          ? ([origem.tipo, origem.documentoId, origem.parcela] as const)
          : ([origem.tipo, origem.documentoId, null] as const)

  try {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO cash_movements
         (tenant_id, bank_account_id, cash_register_id, direction, amount_cents,
          occurred_on, chart_account_id, cost_center_id, description,
          source_type, source_id, source_number, transfer_id, employee_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        empresa,
        colunas.bank_account_id,
        colunas.cash_register_id,
        entrada.sentido,
        entrada.valorEmCentavos,
        entrada.dia,
        entrada.planoDeContaId ?? null,
        entrada.centroDeCustoId ?? null,
        entrada.descricao,
        tipoDaOrigem,
        documento,
        ordinal,
        ligacao.origemTransferencia,
        entrada.colaboradorId ?? null,
      ],
    )

    const id = rows[0]?.id
    if (id === undefined) {
      throw new Error('o lançamento não foi gravado — a política recusou a linha')
    }
    return id
  } catch (erro) {
    // A corrida: o período fechou entre a leitura de `exigirPeriodoAberto` e
    // este INSERT. O trigger é quem pega, e aqui a recusa do banco volta a ser a
    // mesma recusa de domínio — ver `fechamento.ts` para por que a tradução
    // casa por `code` e nunca por texto.
    if (ehRecusaDePeriodoFechado(erro)) {
      const fechadoAte = await ultimoDiaFechado(cliente, entrada.conta)
      throw new PeriodoFechado(entrada.conta, entrada.dia, fechadoAte ?? entrada.dia)
    }
    throw erro
  }
}

/**
 * Marca o movimento como conferido contra o extrato do banco.
 *
 * Conciliar é a única razão pela qual `cash_movements` tem `UPDATE` no GRANT.
 * Devolve `false` quando não achou a linha — que é o mesmo resultado para
 * "movimento de outra empresa" (a política o esconde) e "movimento que não
 * existe", e os dois merecem a mesma resposta: quem pergunta por um id que não
 * enxerga não deve descobrir pela mensagem que ele existe em outro lugar.
 *
 * Conciliar de novo é permitido e NÃO reescreve quem conferiu: o `WHERE
 * reconciled_at IS NULL` faz da operação um passo que só acontece uma vez. Sem
 * ele, reconciliar em lote sobrescreveria a autoria de tudo o que já estava
 * conferido.
 */
export async function conciliar(
  cliente: PoolClient,
  movimentoId: string,
  colaboradorId: string,
): Promise<boolean> {
  const { rowCount } = await cliente.query(
    `UPDATE cash_movements
        SET reconciled_at = now(), reconciled_by = $2
      WHERE id = $1 AND reconciled_at IS NULL`,
    [movimentoId, colaboradorId],
  )
  return (rowCount ?? 0) > 0
}

function conferirValor(valor: number): void {
  if (!Number.isInteger(valor) || valor <= 0) throw new ValorInvalido(valor)
}

function conferirOrdinal(ordinal: number): void {
  if (!Number.isInteger(ordinal) || ordinal < 1) throw new OrdinalInvalido(ordinal)
}
