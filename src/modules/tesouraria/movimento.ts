/**
 * O MOVIMENTO de caixa — a linha do extrato, e o ponto por onde TODO dinheiro
 * passa.
 *
 * Três caminhos gravam aqui, e é de propósito que seja um só `INSERT`:
 *
 *   `manual`     — o lançamento avulso (`POST /api/cash-movements`);
 *   `transfer`   — as duas pernas do par (`POST /api/cash-transfers`);
 *   `settlement` — a baixa de parcela, na MESMA transação em que ela é gravada.
 *
 * **O terceiro é o elo que a api#112 registrou como aberto por dois trilhos.** O
 * G6 fez a baixa gravar `payment_mode_id` — o MODO —, e saber que foi PIX não
 * diz em qual conta o dinheiro entrou; é a conta que o extrato e a conciliação
 * leem. A porta que a PR #126 deixou pronta (`source_type = 'settlement'` +
 * `source_id`) é usada aqui, sem coluna nova: **quem carrega a conta é o
 * movimento, não a baixa.**
 *
 * ## Por que o lançamento manual não aceita os outros tipos
 *
 * `POST /api/cash-movements` só grava `manual`, e o contrato diz por quê:
 * aceitar `transfer` deixaria existir transferência de uma perna só, e aceitar
 * `settlement` deixaria existir baixa sem parcela. Os dois estados são
 * indetectáveis depois — o extrato fecha, e o que não fecha é a conciliação com
 * o documento, meses adiante.
 *
 * ## Sem `PUT` e sem `DELETE`
 *
 * A correção é o lançamento CONTRÁRIO, e a `0065` já tira o `DELETE` do `GRANT`.
 * Extrato que se reescreve não concilia com o do banco: o papel dele é ser a
 * segunda opinião, e uma segunda opinião editável é a primeira de novo.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos, conflito, TIPO } from '../../core/http/problema.ts'
import { colunasDoDestino, type Destino } from './destino.ts'
import { exigirPeriodoAberto } from './fechamento.ts'

export type Sentido = 'in' | 'out'

/** Espelha `ck_cash_movements_source_type` e o CHECK do par da `0065`. */
export type OrigemDoMovimento =
  | { readonly tipo: 'manual' }
  | { readonly tipo: 'transfer'; readonly transferId: string }
  | {
      readonly tipo: 'settlement' | 'sale' | 'purchase' | 'commission'
      readonly documento: string
    }
  | { readonly tipo: 'installment'; readonly documento: string; readonly ordinal: number }

export type LancamentoDeMovimento = {
  readonly destino: Destino
  readonly direction: Sentido
  readonly amountCents: number
  /** `YYYY-MM-DD`: é DIA de caixa, e é com ele que o fechamento compara. */
  readonly occurredOn: string
  readonly description: string
  readonly origem: OrigemDoMovimento
  readonly chartAccountId?: string | null | undefined
  readonly costCenterId?: string | null | undefined
  readonly employeeId?: string | null | undefined
}

export type MovimentoGravado = {
  readonly id: string
  readonly occurredOn: string
}

/**
 * Grava uma linha de extrato, conferindo o período fechado ANTES.
 *
 * A conferência mora aqui e não em cada chamador porque ela vale para os três —
 * e um chamador novo que esquecesse dela abriria o buraco exatamente onde ele é
 * invisível: o lançamento entra, o extrato de um mês já conferido muda, e quem
 * conferiu não é avisado. Toda escrita de dinheiro passa por esta função, então
 * ela é o lugar certo para a trava.
 *
 * A transação já está aberta e a empresa declarada — quem chama é a borda, pelo
 * ponto único (`src/core/tenancy/contexto.ts`).
 */
export async function lancarMovimento(
  cliente: PoolClient,
  empresaId: string,
  lancamento: LancamentoDeMovimento,
): Promise<MovimentoGravado> {
  if (!Number.isInteger(lancamento.amountCents) || lancamento.amountCents <= 0) {
    throw camposInvalidos([
      { path: 'amountCents', message: 'o valor do movimento é inteiro positivo, em centavos' },
    ])
  }

  await exigirPeriodoAberto(cliente, lancamento.destino, lancamento.occurredOn)

  const [conta, caixa] = colunasDoDestino(lancamento.destino)
  const { tipo } = lancamento.origem
  const documento = 'documento' in lancamento.origem ? lancamento.origem.documento : null
  const ordinal = 'ordinal' in lancamento.origem ? lancamento.origem.ordinal : null
  const transferId = 'transferId' in lancamento.origem ? lancamento.origem.transferId : null

  const { rows } = await cliente.query<{ id: string; occurred_on: string }>(
    `INSERT INTO cash_movements
       (tenant_id, bank_account_id, cash_register_id, direction, amount_cents, occurred_on,
        chart_account_id, cost_center_id, description,
        source_type, source_id, source_number, transfer_id, employee_id)
     VALUES ($1, $2, $3, $4, $5, $6,
             $7, $8, $9,
             $10, $11, $12, $13, $14)
     RETURNING id, occurred_on::text AS occurred_on`,
    [
      empresaId,
      conta,
      caixa,
      lancamento.direction,
      lancamento.amountCents,
      lancamento.occurredOn,
      lancamento.chartAccountId ?? null,
      lancamento.costCenterId ?? null,
      lancamento.description,
      tipo,
      documento,
      ordinal,
      transferId,
      lancamento.employeeId ?? null,
    ],
  )

  const linha = rows[0]
  if (linha === undefined) throw new Error('INSERT do movimento não devolveu linha')
  return { id: linha.id, occurredOn: linha.occurred_on }
}

/**
 * CONCILIAR: marcar a linha como conferida contra o extrato do banco.
 *
 * **O `UPDATE` é condicional (`WHERE reconciled_at IS NULL`) e é ele quem
 * decide** — ler o estado e escrever depois deixaria duas telas conciliando a
 * mesma linha, e as duas responderiam 200. Zero linhas afetadas É a recusa, e
 * ela distingue os dois motivos: quem não existe é 404 (o handler já conferiu),
 * quem existe e voltou zero já estava conciliado.
 *
 * Quem conferiu e quando andam juntos, e não por convenção — o
 * `ck_cash_movements_conciliacao` da `0065` recusa a conciliação pela metade.
 */
export async function conciliar(
  cliente: PoolClient,
  movimentoId: string,
  employeeId: string,
): Promise<void> {
  const { rowCount } = await cliente.query(
    `UPDATE cash_movements
        SET reconciled_at = now(), reconciled_by = $2
      WHERE id = $1
        AND reconciled_at IS NULL`,
    [movimentoId, employeeId],
  )
  if (rowCount === 0) {
    throw conflito(
      'Este movimento já foi conciliado. A conferência é feita uma vez só.',
      TIPO.movimentoJaConciliado,
    )
  }
}

/**
 * A conta contábil tem de existir E ser do kind certo.
 *
 * `chart_account_id` aponta `catalog_lookups` com FK SIMPLES (a lista é da
 * organização e não tem `tenant_id` a levar junto), e o banco garante que o id
 * existe — **não** que ele é `PLANO_CONTA`. Sem esta conferência, um id de
 * `SETOR` ou de `TIPO_OBRA` entraria como classificação contábil e só apareceria
 * no relatório de rateio, meses depois, como uma conta que ninguém reconhece.
 *
 * A `0065` declara essa divisão de trabalho por escrito: "quem confere isso é o
 * módulo".
 */
export async function conferirContaContabil(
  cliente: PoolClient,
  chartAccountId: string | null | undefined,
): Promise<void> {
  if (chartAccountId == null) return
  const { rows } = await cliente.query<{ kind: string; active: boolean }>(
    'SELECT kind, active FROM catalog_lookups WHERE id = $1',
    [chartAccountId],
  )
  const linha = rows[0]
  if (linha === undefined || linha.kind !== 'PLANO_CONTA') {
    throw camposInvalidos([{ path: 'chartAccountId', message: 'conta contábil não encontrada' }])
  }
  if (!linha.active) {
    throw camposInvalidos([{ path: 'chartAccountId', message: 'esta conta contábil está inativa' }])
  }
}

/**
 * O centro de custo, com a MESMA conferência e um motivo a menos.
 *
 * Aqui a FK é COMPOSTA (`cost_centers`, `0058`), então o banco já garante que o
 * centro é DESTA empresa — o que sobra para o módulo é o estado: centro inativo
 * continua existindo e continua sendo referência válida para o Postgres.
 */
export async function conferirCentroDeCusto(
  cliente: PoolClient,
  costCenterId: string | null | undefined,
): Promise<void> {
  if (costCenterId == null) return
  const { rows } = await cliente.query<{ active: boolean }>(
    'SELECT active FROM cost_centers WHERE id = $1',
    [costCenterId],
  )
  const linha = rows[0]
  if (linha === undefined) {
    throw camposInvalidos([{ path: 'costCenterId', message: 'centro de custo não encontrado' }])
  }
  if (!linha.active) {
    throw camposInvalidos([{ path: 'costCenterId', message: 'este centro de custo está inativo' }])
  }
}

/** A conta de destino tem de existir, ser desta empresa e estar ATIVA. */
export async function conferirContaAtiva(cliente: PoolClient, destino: Destino): Promise<void> {
  const tabela = destino.especie === 'bank' ? 'bank_accounts' : 'cash_registers'
  const campo = destino.especie === 'bank' ? 'bankAccountId' : 'cashRegisterId'
  const { rows } = await cliente.query<{ active: boolean }>(
    `SELECT active FROM ${tabela} WHERE id = $1`,
    [destino.contaId],
  )
  const linha = rows[0]
  if (linha === undefined) {
    throw camposInvalidos([
      {
        path: campo,
        message: destino.especie === 'bank' ? 'conta não encontrada' : 'caixa não encontrado',
      },
    ])
  }
  if (!linha.active) {
    throw camposInvalidos([
      { path: campo, message: 'esta conta está inativa e não recebe lançamento' },
    ])
  }
}
