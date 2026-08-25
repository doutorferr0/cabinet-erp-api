/**
 * A LEITURA do financeiro — títulos, parcelas e as baixas de cada uma.
 *
 * Tudo aqui roda dentro da transação já recortada pela borda: nenhuma consulta
 * escreve `WHERE tenant_id`, porque quem recorta é o RLS, e escrever o filtro à
 * mão daria a impressão de que ele é opcional.
 *
 * ## Duas listagens, e a segunda não é a primeira com outro `sortBy`
 *
 * A LINHA é outra. Em `financial-titles` a linha é uma DÍVIDA (um título de
 * cinco parcelas é uma linha); em `financial-installments` a linha é um
 * VENCIMENTO. A pergunta que o financeiro faz todo dia — "o que vence hoje" —
 * não tem resposta na primeira sem escolher uma parcela por título em silêncio,
 * e é por isso que `dueDate` não está na whitelist de `sortBy` dos títulos: cada
 * escolha (a menor, a maior, a próxima) produz uma lista diferente que parece a
 * mesma.
 *
 * ## `settledCents`/`openCents` saem de subconsulta, não de `GROUP BY`
 *
 * Agrupar obrigaria toda coluna do `SELECT` a entrar no `GROUP BY`, e o
 * `count(*) OVER ()` da paginação passaria a contar GRUPOS — o mesmo número
 * aqui, mas por acidente. É a mesma decisão que `pagamento/consulta.ts` tomou e
 * escreveu.
 *
 * O ALIAS (`aberto`) é ordenável porque o Postgres resolve alias do `SELECT` no
 * `ORDER BY`; ele não serve ao `WHERE`, e nenhum filtro desta listagem precisa
 * dele.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'
import type { Parametros } from '../../core/listagem/parametros.ts'

/**
 * A whitelist de `sortBy` dos TÍTULOS, igual à do contrato.
 *
 * `partnerName` entra sendo coluna desnormalizada (`financial_titles.partner_name`,
 * carimbada no lançamento) — ordenar por ela não paga `JOIN`, e o nome congelado
 * é o certo aqui: o título é do CNPJ como ele se chamava quando a conta nasceu.
 */
export const CAMPOS_DO_TITULO: MapaDeCampos = {
  number: { coluna: 't.number', variante: 'number' },
  issuedAt: { coluna: 't.issued_at', variante: 'date' },
  totalCents: { coluna: 't.total_cents', variante: 'number' },
  openCents: { coluna: 'aberto', variante: 'number' },
  status: { coluna: 't.status', variante: 'text' },
  partnerName: { coluna: 't.partner_name', variante: 'text' },
}

/** A whitelist das PARCELAS. `titleNumber` e `partnerName` vêm do título. */
export const CAMPOS_DA_PARCELA: MapaDeCampos = {
  dueDate: { coluna: 'i.due_date', variante: 'date' },
  amountCents: { coluna: 'i.amount_cents', variante: 'number' },
  openCents: { coluna: 'aberto', variante: 'number' },
  partnerName: { coluna: 't.partner_name', variante: 'text' },
  titleNumber: { coluna: 't.number', variante: 'number' },
  sequence: { coluna: 'i.sequence', variante: 'number' },
}

const SALDO_DO_TITULO = `coalesce((SELECT sum(x.settled_cents) FROM financial_installments x
                                    WHERE x.tenant_id = t.tenant_id AND x.title_id = t.id), 0)`

export type FiltroDeTitulo = {
  direction?: string | undefined
  status?: string | undefined
  partnerId?: string | undefined
  issuedFrom?: string | undefined
  issuedTo?: string | undefined
}

export type FiltroDeParcela = {
  direction?: string | undefined
  status?: string | undefined
  partnerId?: string | undefined
  dueFrom?: string | undefined
  dueTo?: string | undefined
  overdue?: boolean | undefined
}

export function recorteDosTitulos(pedido: PedidoDeLista, filtro: FiltroDeTitulo): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DO_TITULO,
    // O contrato NÃO publica `filters` nesta listagem — os recortes que ela
    // oferece são parâmetros nomeados, e filtro que chegar é 400 em voz alta.
    buscaEm: ['t.number::text', 't.document_number', 't.partner_name'],
    ordemPadrao: 'issuedAt',
    fixas: (p) => condicoesDoTitulo(filtro, p),
  })
}

export function recorteDasParcelas(pedido: PedidoDeLista, filtro: FiltroDeParcela): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_PARCELA,
    buscaEm: ['t.number::text', 'i.document_number', 't.partner_name'],
    // "O que vence primeiro" é a primeira linha da agenda, e é a leitura de que
    // esta listagem existe.
    ordemPadrao: 'dueDate',
    fixas: (p) => condicoesDaParcela(filtro, p),
  })
}

function condicoesDoTitulo(filtro: FiltroDeTitulo, p: Parametros): string[] {
  const condicoes: string[] = []
  // `direction` AUSENTE traz os dois lados, e é de propósito: é a leitura que a
  // busca por número de documento precisa, quando o operador tem a nota na mão e
  // não sabe se ela é de compra ou de venda.
  if (filtro.direction) condicoes.push(`t.direction = ${p.proximo(filtro.direction)}`)
  if (filtro.status) condicoes.push(`t.status = ${p.proximo(filtro.status)}`)
  if (filtro.partnerId) condicoes.push(`t.partner_id = ${p.proximo(filtro.partnerId)}`)
  if (filtro.issuedFrom) condicoes.push(`t.issued_at >= ${p.proximo(filtro.issuedFrom)}::date`)
  if (filtro.issuedTo) condicoes.push(`t.issued_at <= ${p.proximo(filtro.issuedTo)}::date`)
  return condicoes
}

function condicoesDaParcela(filtro: FiltroDeParcela, p: Parametros): string[] {
  const condicoes: string[] = []
  if (filtro.direction) condicoes.push(`t.direction = ${p.proximo(filtro.direction)}`)
  if (filtro.status) condicoes.push(`i.status = ${p.proximo(filtro.status)}`)
  if (filtro.partnerId) condicoes.push(`t.partner_id = ${p.proximo(filtro.partnerId)}`)
  if (filtro.dueFrom) condicoes.push(`i.due_date >= ${p.proximo(filtro.dueFrom)}::date`)
  if (filtro.dueTo) condicoes.push(`i.due_date <= ${p.proximo(filtro.dueTo)}::date`)
  // **`overdue` é do SERVIDOR, e o contrato diz por quê:** "hoje" é o dia do
  // servidor, e o relógio errado de uma estação marcaria vencido o que não está
  // — bem na coluna que decide o que será pago. `CURRENT_DATE` é o mesmo "hoje"
  // que o fechamento e a baixa usam.
  //
  // Vencida é a que passou do dia E continua aberta: parcela quitada com atraso
  // não está vencida, está paga. Sem a segunda metade, a agenda de cobrança
  // listaria para sempre tudo o que um dia atrasou.
  if (filtro.overdue === true) condicoes.push(`i.due_date < CURRENT_DATE AND i.status = 'open'`)
  if (filtro.overdue === false) condicoes.push(`(i.due_date >= CURRENT_DATE OR i.status <> 'open')`)
  return condicoes
}

export type LinhaDoTitulo = {
  id: string
  direction: 'payable' | 'receivable'
  number: string
  document_number: string | null
  partner_id: string
  partner_name: string
  document_type_id: string | null
  chart_account_id: string | null
  cost_center_id: string | null
  payment_term_id: string | null
  source_type: string
  source_id: string | null
  issued_at: string
  competence_month: string | null
  total_cents: string
  settled_cents: string
  aberto: string
  status: string
  notes: string | null
}

const COLUNAS_DO_TITULO = `t.id, t.direction, t.number, t.document_number, t.partner_id,
       t.partner_name, t.document_type_id, t.chart_account_id, t.cost_center_id,
       t.payment_term_id, t.source_type, t.source_id,
       t.issued_at::text AS issued_at, t.competence_month::text AS competence_month,
       t.total_cents, ${SALDO_DO_TITULO} AS settled_cents,
       (t.total_cents - ${SALDO_DO_TITULO}) AS aberto,
       t.status, t.notes`

export async function listarTitulos(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDoTitulo[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDoTitulo & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS_DO_TITULO}
       FROM financial_titles t
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export async function tituloPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDoTitulo | undefined> {
  const { rows } = await cliente.query<LinhaDoTitulo>(
    `SELECT ${COLUNAS_DO_TITULO} FROM financial_titles t WHERE t.id = $1`,
    [id],
  )
  return rows[0]
}

export type LinhaDaParcela = {
  id: string
  title_id: string
  direction: 'payable' | 'receivable'
  title_number: string
  partner_id: string
  partner_name: string
  sequence: number
  due_date: string
  amount_cents: string
  settled_cents: string
  aberto: string
  status: string
  overdue: boolean
  payment_mode_id: string | null
  document_number: string | null
}

const COLUNAS_DA_PARCELA = `i.id, i.title_id, t.direction, t.number AS title_number,
       t.partner_id, t.partner_name, i.sequence, i.due_date::text AS due_date,
       i.amount_cents, i.settled_cents,
       (i.amount_cents - i.settled_cents) AS aberto, i.status,
       (i.due_date < CURRENT_DATE AND i.status = 'open') AS overdue,
       i.payment_mode_id, i.document_number`

const DE_PARCELA = `FROM financial_installments i
       JOIN financial_titles t ON t.tenant_id = i.tenant_id AND t.id = i.title_id`

export async function listarParcelas(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaParcela[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaParcela & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS_DA_PARCELA}
       ${DE_PARCELA}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/**
 * As parcelas de VÁRIOS títulos — uma consulta para a página inteira.
 *
 * Uma consulta por título faria a página de 100 títulos virar 101 idas ao banco,
 * dentro da transação do request. É o mesmo N+1 que `pagamento/consulta.ts`
 * evita com `parcelasDe`, e pelo mesmo motivo.
 */
export async function parcelasDeTitulos(
  cliente: PoolClient,
  tituloIds: readonly string[],
): Promise<Map<string, LinhaDaParcela[]>> {
  const porTitulo = new Map<string, LinhaDaParcela[]>()
  if (tituloIds.length === 0) return porTitulo
  const { rows } = await cliente.query<LinhaDaParcela>(
    `SELECT ${COLUNAS_DA_PARCELA} ${DE_PARCELA}
      WHERE i.title_id = ANY($1::uuid[])
      ORDER BY t.number ASC, i.sequence ASC`,
    [[...tituloIds]],
  )
  for (const linha of rows) {
    const lista = porTitulo.get(linha.title_id)
    if (lista === undefined) porTitulo.set(linha.title_id, [linha])
    else lista.push(linha)
  }
  return porTitulo
}

/** As parcelas de UM título, na ordem do documento. */
export async function parcelasDoTitulo(
  cliente: PoolClient,
  tituloId: string,
): Promise<LinhaDaParcela[]> {
  const { rows } = await cliente.query<LinhaDaParcela>(
    `SELECT ${COLUNAS_DA_PARCELA} ${DE_PARCELA}
      WHERE i.title_id = $1
      ORDER BY i.sequence ASC`,
    [tituloId],
  )
  return rows
}

export type LinhaDaBaixa = {
  id: string
  installment_id: string
  settled_on: string
  amount_cents: string
  interest_cents: string
  fine_cents: string
  discount_cents: string
  paid_cents: string
  payment_mode_id: string
  bank_account_id: string | null
  cash_register_id: string | null
  batch_id: string | null
  notes: string | null
  created_at: string
}

/**
 * As baixas das parcelas pedidas — **com a CONTA, que vem do MOVIMENTO**.
 *
 * `financial_settlements` não tem coluna de conta, e isso é decisão do contrato:
 * "quem carrega a conta é o movimento, não a baixa". O `LEFT JOIN` por
 * `source_type = 'settlement'` é o que devolve `bankAccountId`/`cashRegisterId`
 * ao DTO sem uma coluna duplicada que pudesse divergir do extrato.
 *
 * `LEFT` e não `INNER` de propósito: baixa gravada antes desta fase (pela API
 * interna do G6, que ainda não exigia destino) não tem movimento, e um `INNER`
 * a faria SUMIR do extrato do título — apagar da tela o que existe no banco é
 * pior que mostrar sem a conta.
 *
 * Uma consulta para a página inteira, não uma por linha.
 */
export async function baixasDasParcelas(
  cliente: PoolClient,
  parcelaIds: readonly string[],
): Promise<Map<string, LinhaDaBaixa[]>> {
  if (parcelaIds.length === 0) return new Map()
  const { rows } = await cliente.query<LinhaDaBaixa>(
    `SELECT s.id, s.installment_id, s.settled_on::text AS settled_on, s.amount_cents,
            s.interest_cents, s.fine_cents, s.discount_cents, s.paid_cents,
            s.payment_mode_id, m.bank_account_id, m.cash_register_id,
            s.batch_id, s.notes, s.created_at
       FROM financial_settlements s
       LEFT JOIN cash_movements m
              ON m.tenant_id = s.tenant_id
             AND m.source_type = 'settlement'
             AND m.source_id = s.id
      WHERE s.installment_id = ANY($1::uuid[])
      ORDER BY s.settled_on ASC, s.created_at ASC`,
    [[...parcelaIds]],
  )
  const porParcela = new Map<string, LinhaDaBaixa[]>()
  for (const linha of rows) {
    const lista = porParcela.get(linha.installment_id)
    if (lista === undefined) porParcela.set(linha.installment_id, [linha])
    else lista.push(linha)
  }
  return porParcela
}

/** Uma baixa pelo id — a resposta de `SettleInstallment`, já com a conta. */
export async function baixaPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDaBaixa | undefined> {
  const { rows } = await cliente.query<LinhaDaBaixa>(
    `SELECT s.id, s.installment_id, s.settled_on::text AS settled_on, s.amount_cents,
            s.interest_cents, s.fine_cents, s.discount_cents, s.paid_cents,
            s.payment_mode_id, m.bank_account_id, m.cash_register_id,
            s.batch_id, s.notes, s.created_at
       FROM financial_settlements s
       LEFT JOIN cash_movements m
              ON m.tenant_id = s.tenant_id
             AND m.source_type = 'settlement'
             AND m.source_id = s.id
      WHERE s.id = $1`,
    [id],
  )
  return rows[0]
}

/** As baixas de um LOTE, na ordem em que entraram. */
export async function baixasDoLote(cliente: PoolClient, batchId: string): Promise<LinhaDaBaixa[]> {
  const { rows } = await cliente.query<LinhaDaBaixa>(
    `SELECT s.id, s.installment_id, s.settled_on::text AS settled_on, s.amount_cents,
            s.interest_cents, s.fine_cents, s.discount_cents, s.paid_cents,
            s.payment_mode_id, m.bank_account_id, m.cash_register_id,
            s.batch_id, s.notes, s.created_at
       FROM financial_settlements s
       LEFT JOIN cash_movements m
              ON m.tenant_id = s.tenant_id
             AND m.source_type = 'settlement'
             AND m.source_id = s.id
      WHERE s.batch_id = $1
      ORDER BY s.created_at ASC`,
    [batchId],
  )
  return rows
}

/** O título tem alguma baixa? A pergunta do `PUT` e a do `cancel`. */
export async function tituloTemBaixa(cliente: PoolClient, tituloId: string): Promise<boolean> {
  const { rows } = await cliente.query<{ existe: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM financial_settlements s
        JOIN financial_installments i ON i.tenant_id = s.tenant_id AND i.id = s.installment_id
       WHERE i.title_id = $1) AS existe`,
    [tituloId],
  )
  return rows[0]?.existe === true
}
