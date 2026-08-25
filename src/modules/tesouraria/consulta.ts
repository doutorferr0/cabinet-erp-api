/**
 * A LEITURA da tesouraria — o extrato e as três listas de apoio.
 *
 * O extrato serve as DUAS telas do legado (`Caixa → Lançamento` e `Movimentos
 * Bancários → Lançamentos`) por um caminho só, e o que as distingue é o filtro
 * de conta. Foi decisão do contrato juntar as duas: a linha é a mesma, e dois
 * caminhos com a mesma linha divergem no primeiro campo que uma tela ganha.
 *
 * **`bankAccountId` e `cashRegisterId` são exclusivos entre si na LEITURA
 * também, e não por simetria com a escrita:** extrato é de UMA conta, e somar
 * duas contas numa lista ordenada por data produz um saldo corrente que não
 * existe em nenhuma delas. Mandar os dois é 400.
 *
 * `accountName` sai de `COALESCE` das duas pontas — a linha sabe de qual conta
 * ela é, e a tela não deveria ter de escolher qual dos dois campos ler.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos } from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'
import type { Parametros } from '../../core/listagem/parametros.ts'

export const CAMPOS_DO_MOVIMENTO: MapaDeCampos = {
  occurredOn: { coluna: 'm.occurred_on', variante: 'date' },
  amountCents: { coluna: 'm.amount_cents', variante: 'number' },
  direction: { coluna: 'm.direction', variante: 'text' },
  createdAt: { coluna: 'm.created_at', variante: 'date' },
}

export const CAMPOS_DA_CONTA: MapaDeCampos = {
  name: { coluna: 'a.name', variante: 'text' },
  number: { coluna: 'a.number', variante: 'text' },
  bankCode: { coluna: 'b.code', variante: 'text' },
  active: { coluna: 'a.active', variante: 'boolean' },
}

export const CAMPOS_DO_CAIXA: MapaDeCampos = {
  code: { coluna: 'c.code', variante: 'text' },
  name: { coluna: 'c.name', variante: 'text' },
  active: { coluna: 'c.active', variante: 'boolean' },
}

export const CAMPOS_DO_MODO: MapaDeCampos = {
  code: { coluna: 'p.code', variante: 'text' },
  name: { coluna: 'p.name', variante: 'text' },
  active: { coluna: 'p.active', variante: 'boolean' },
}

export type FiltroDoExtrato = {
  bankAccountId?: string | undefined
  cashRegisterId?: string | undefined
  direction?: string | undefined
  occurredFrom?: string | undefined
  occurredTo?: string | undefined
  reconciled?: boolean | undefined
}

export function recorteDoExtrato(pedido: PedidoDeLista, filtro: FiltroDoExtrato): Recorte {
  if (filtro.bankAccountId && filtro.cashRegisterId) {
    throw camposInvalidos([
      { path: 'bankAccountId', message: 'o extrato é de uma conta OU de um caixa, não dos dois' },
      { path: 'cashRegisterId', message: 'o extrato é de uma conta OU de um caixa, não dos dois' },
    ])
  }
  return recortar(pedido, {
    campos: CAMPOS_DO_MOVIMENTO,
    buscaEm: ['m.description'],
    // Extrato se lê em ordem de dia — é o contrato.
    ordemPadrao: 'occurredOn',
    fixas: (p) => condicoesDoExtrato(filtro, p),
  })
}

function condicoesDoExtrato(filtro: FiltroDoExtrato, p: Parametros): string[] {
  const condicoes: string[] = []
  if (filtro.bankAccountId) condicoes.push(`m.bank_account_id = ${p.proximo(filtro.bankAccountId)}`)
  if (filtro.cashRegisterId)
    condicoes.push(`m.cash_register_id = ${p.proximo(filtro.cashRegisterId)}`)
  if (filtro.direction) condicoes.push(`m.direction = ${p.proximo(filtro.direction)}`)
  if (filtro.occurredFrom)
    condicoes.push(`m.occurred_on >= ${p.proximo(filtro.occurredFrom)}::date`)
  if (filtro.occurredTo) condicoes.push(`m.occurred_on <= ${p.proximo(filtro.occurredTo)}::date`)
  if (filtro.reconciled === true) condicoes.push('m.reconciled_at IS NOT NULL')
  if (filtro.reconciled === false) condicoes.push('m.reconciled_at IS NULL')
  return condicoes
}

export type LinhaDoMovimento = {
  id: string
  bank_account_id: string | null
  cash_register_id: string | null
  account_name: string
  direction: 'in' | 'out'
  amount_cents: string
  occurred_on: string
  chart_account_id: string | null
  cost_center_id: string | null
  description: string
  source_type: string
  source_id: string | null
  source_number: number | null
  transfer_id: string | null
  reconciled_at: string | null
  created_at: string
}

const COLUNAS_DO_MOVIMENTO = `m.id, m.bank_account_id, m.cash_register_id,
       coalesce(a.name, c.name) AS account_name,
       m.direction, m.amount_cents, m.occurred_on::text AS occurred_on,
       m.chart_account_id, m.cost_center_id, m.description,
       m.source_type, m.source_id, m.source_number, m.transfer_id,
       m.reconciled_at, m.created_at`

const DE_MOVIMENTO = `FROM cash_movements m
       LEFT JOIN bank_accounts a ON a.tenant_id = m.tenant_id AND a.id = m.bank_account_id
       LEFT JOIN cash_registers c ON c.tenant_id = m.tenant_id AND c.id = m.cash_register_id`

export async function listarMovimentos(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDoMovimento[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDoMovimento & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS_DO_MOVIMENTO}
       ${DE_MOVIMENTO}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export async function movimentoPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDoMovimento | undefined> {
  const { rows } = await cliente.query<LinhaDoMovimento>(
    `SELECT ${COLUNAS_DO_MOVIMENTO} ${DE_MOVIMENTO} WHERE m.id = $1`,
    [id],
  )
  return rows[0]
}

/** Os dois movimentos de uma transferência, saída primeiro. */
export async function movimentosDaTransferencia(
  cliente: PoolClient,
  transferId: string,
): Promise<LinhaDoMovimento[]> {
  const { rows } = await cliente.query<LinhaDoMovimento>(
    `SELECT ${COLUNAS_DO_MOVIMENTO} ${DE_MOVIMENTO}
      WHERE m.transfer_id = $1
      ORDER BY m.direction DESC`,
    [transferId],
  )
  return rows
}

export type LinhaDaConta = {
  id: string
  name: string
  bank_id: string | null
  bank_code: string | null
  bank_name: string | null
  branch_id: string
  branch_number: string | null
  number: string
  digit: string | null
  kind: string
  opening_balance_cents: string
  active: boolean
}

export function recorteDasContas(pedido: PedidoDeLista, ativo?: boolean): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_CONTA,
    buscaEm: ['a.name', 'a.number'],
    ordemPadrao: 'name',
    fixas: (p) => (ativo === undefined ? [] : [`a.active = ${p.proximo(ativo)}`]),
  })
}

export async function listarContas(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaConta[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaConta & { total: string }>(
    `SELECT count(*) OVER () AS total,
            a.id, a.name, b.id AS bank_id, b.code AS bank_code, b.name AS bank_name,
            a.branch_id, r.number AS branch_number, a.number, a.digit, a.kind,
            a.opening_balance_cents, a.active
       FROM bank_accounts a
       JOIN bank_branches r ON r.id = a.branch_id
       JOIN banks b ON b.id = r.bank_id
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export type LinhaDoCaixa = {
  id: string
  code: string
  name: string
  opening_balance_cents: string
  active: boolean
}

export function recorteDosCaixas(pedido: PedidoDeLista, ativo?: boolean): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DO_CAIXA,
    buscaEm: ['c.code', 'c.name'],
    ordemPadrao: 'code',
    fixas: (p) => (ativo === undefined ? [] : [`c.active = ${p.proximo(ativo)}`]),
  })
}

export async function listarCaixas(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDoCaixa[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDoCaixa & { total: string }>(
    `SELECT count(*) OVER () AS total,
            c.id, c.code, c.name, c.opening_balance_cents, c.active
       FROM cash_registers c
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export type LinhaDoModo = {
  id: string
  code: string
  name: string
  admin_fee_percent: number
  term_days: number
  fixed_day: number | null
  usable_in_settlement: boolean
  active: boolean
}

export function recorteDosModos(pedido: PedidoDeLista, ativo?: boolean, quita?: boolean): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DO_MODO,
    buscaEm: ['p.code', 'p.name'],
    ordemPadrao: 'code',
    fixas: (par) => {
      const condicoes: string[] = []
      if (ativo !== undefined) condicoes.push(`p.active = ${par.proximo(ativo)}`)
      // O filtro que a tela de baixa usa: só o modo que representa dinheiro
      // andando serve para quitar. Os pseudo-modos do legado (1000/1001) existem
      // para lançamento interno e ficam de fora por `usable_in_settlement`.
      if (quita !== undefined) condicoes.push(`p.usable_in_settlement = ${par.proximo(quita)}`)
      return condicoes
    },
  })
}

export async function listarModos(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDoModo[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDoModo & { total: string }>(
    `SELECT count(*) OVER () AS total,
            p.id, p.code, p.name, p.admin_fee_percent, p.term_days, p.fixed_day,
            p.usable_in_settlement, p.active
       FROM payment_modes p
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}
