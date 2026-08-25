/**
 * O TÍTULO nasce — das três origens que o financeiro conhece.
 *
 * Toda função aqui recebe um `PoolClient` de uma transação JÁ aberta e com a
 * empresa já declarada (`comEmpresa`, o ponto único). Nenhuma delas abre
 * transação própria, e isso é deliberado: gerar o financeiro de um pedido é
 * parte da mesma unidade de trabalho que fecha o pedido — commitar o título e
 * falhar depois deixaria a venda sem documento e o cliente com uma cobrança.
 *
 * **Por que existe uma função por ORIGEM, e não uma só com um `switch`.** Cada
 * origem sabe uma coisa diferente e IGNORA outra:
 *
 *   - o pedido de venda sabe cliente, valor e condição de pagamento — está tudo
 *     na linha de `orders`, e a função só precisa do id;
 *   - o recebimento de mercadoria **não sabe dinheiro**. `stock_movements` tem
 *     quantidade, saldo e motivo, e nenhum custo: o kardex nunca foi contábil.
 *     Então o CP do recebimento precisa que fornecedor e valor cheguem de fora,
 *     e a função existe para amarrar o título ao movimento — não para adivinhar
 *     o que ele não guarda. Fingir uma assinatura simétrica com a do pedido
 *     esconderia exatamente isso;
 *   - o manual não sabe nada e recebe tudo.
 *
 * **`audit_log` NÃO é escrito aqui.** O `INSERT` do rastro mora em
 * `src/core/auditoria/registro.ts` e é emitido pela BORDA, no `onSend`, dentro da
 * transação do request — mutação e rastro são uma escrita só. Escrever à mão
 * daqui criaria a segunda autoridade que o CLAUDE.md proíbe. A consequência
 * enquanto não houver rota é honesta e está registrada na issue #110: **a baixa
 * ainda não gera linha em `audit_log`**, porque não há operação de contrato para
 * a borda auditar. As linhas de `ENTIDADES` entram junto com os handlers.
 */

import type { PoolClient } from 'pg'
import { type LinhaDaCondicao, type ParcelaPlanejada, planejarParcelas } from './condicao.ts'

export type Direcao = 'payable' | 'receivable'

/** Espelha `ck_financial_titles_source_type` e `ck_financial_titles_source_id`. */
export type OrigemDoTitulo =
  | { readonly tipo: 'manual' }
  | { readonly tipo: 'sale_order' | 'goods_receipt'; readonly documento: string }

export type DadosDoTitulo = {
  readonly direction: Direcao
  readonly partnerId: string
  readonly partnerName: string
  /** `YYYY-MM-DD`. */
  readonly issuedAt: string
  readonly totalCents: number
  readonly origem: OrigemDoTitulo
  readonly paymentTermId?: string | null
  readonly documentTypeId?: string | null
  readonly chartAccountId?: string | null
  readonly costCenterId?: string | null
  readonly documentNumber?: string | null
  /** Dia 1 do mês de competência (`YYYY-MM-01`), ou nulo. */
  readonly competenceMonth?: string | null
  readonly notes?: string | null
  /** O modo PREVISTO das parcelas. O realizado é o da baixa. */
  readonly paymentModeId?: string | null
}

export type TituloCriado = {
  readonly id: string
  readonly number: string
  readonly direction: Direcao
  readonly totalCents: number
  readonly parcelas: readonly ParcelaCriada[]
}

export type ParcelaCriada = {
  readonly id: string
  readonly sequence: number
  readonly dueDate: string
  readonly amountCents: number
}

/**
 * O título e as suas parcelas, numa escrita só.
 *
 * O número sai da sequência do LADO (`financial_payable_number_seq` ou
 * `financial_receivable_number_seq`): são dois livros que o operador conta
 * separado.
 */
export async function criarTitulo(
  cliente: PoolClient,
  empresaId: string,
  dados: DadosDoTitulo,
): Promise<TituloCriado> {
  const linhas = dados.paymentTermId != null ? await lerCondicao(cliente, dados.paymentTermId) : []
  const plano = planejarParcelas(dados.totalCents, dados.issuedAt, linhas)

  const sequencia =
    dados.direction === 'payable'
      ? 'financial_payable_number_seq'
      : 'financial_receivable_number_seq'

  const { rows } = await cliente.query<{ id: string; number: string }>(
    `INSERT INTO financial_titles
       (tenant_id, direction, number, document_number, partner_id, partner_name,
        document_type_id, chart_account_id, cost_center_id, payment_term_id,
        source_type, source_id, issued_at, competence_month, total_cents, notes)
     VALUES ($1, $2, nextval('${sequencia}'), $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13, $14, $15)
     RETURNING id, number`,
    [
      empresaId,
      dados.direction,
      dados.documentNumber ?? null,
      dados.partnerId,
      dados.partnerName,
      dados.documentTypeId ?? null,
      dados.chartAccountId ?? null,
      dados.costCenterId ?? null,
      dados.paymentTermId ?? null,
      dados.origem.tipo,
      dados.origem.tipo === 'manual' ? null : dados.origem.documento,
      dados.issuedAt,
      dados.competenceMonth ?? null,
      dados.totalCents,
      dados.notes ?? null,
    ],
  )

  const titulo = rows[0]
  if (titulo === undefined) throw new Error('INSERT do título não devolveu linha')

  const parcelas = await inserirParcelas(
    cliente,
    empresaId,
    titulo.id,
    plano,
    dados.paymentModeId ?? null,
  )

  return {
    id: titulo.id,
    // `bigint` chega do `pg` como string, e é assim que ele sai: número de
    // documento se lê e se digita, não se soma.
    number: String(titulo.number),
    direction: dados.direction,
    totalCents: dados.totalCents,
    parcelas,
  }
}

/**
 * O CR que nasce do PEDIDO DE VENDA.
 *
 * Tudo o que ele precisa está na linha de `orders` — cliente (com o nome já
 * congelado na emissão), total e condição de pagamento. Passar qualquer um deles
 * por parâmetro faria a mesma venda gerar financeiros diferentes conforme quem
 * chamasse.
 *
 * Pedido inexistente na empresa ativa é `undefined` e não exceção: para o RLS,
 * "não é seu" e "não existe" são a mesma resposta, e é o chamador quem sabe se
 * isso é 404, 409 ou silêncio.
 *
 * **Gerar duas vezes o mesmo pedido não é problema desta função.** Quem recusa é
 * `ux_financial_titles_origem`, no banco — um `SELECT` antes do `INSERT` aqui
 * deixaria duas requisições simultâneas passarem juntas.
 */
export async function gerarContaAReceberDoPedido(
  cliente: PoolClient,
  empresaId: string,
  pedidoId: string,
  extras: Pick<
    DadosDoTitulo,
    'documentTypeId' | 'chartAccountId' | 'costCenterId' | 'paymentModeId' | 'notes'
  > = {},
): Promise<TituloCriado | undefined> {
  const { rows } = await cliente.query<{
    customer_id: string
    customer_name: string
    total_cents: string
    payment_term_id: string | null
    number: string
    issued_at: string | null
  }>(
    `SELECT customer_id, customer_name, total_cents, payment_term_id, number,
            to_char(COALESCE(issued_at, CURRENT_DATE), 'YYYY-MM-DD') AS issued_at
       FROM orders
      WHERE id = $1 AND status <> 'cancelled'`,
    [pedidoId],
  )
  const pedido = rows[0]
  if (pedido === undefined) return undefined

  return criarTitulo(cliente, empresaId, {
    direction: 'receivable',
    partnerId: pedido.customer_id,
    partnerName: pedido.customer_name,
    issuedAt: pedido.issued_at ?? hojeISO(),
    totalCents: Number(pedido.total_cents),
    paymentTermId: pedido.payment_term_id,
    documentNumber: String(pedido.number),
    origem: { tipo: 'sale_order', documento: pedidoId },
    ...extras,
  })
}

/**
 * O CP que nasce do RECEBIMENTO de mercadoria.
 *
 * O recebimento é um movimento de estoque com `source_type = 'purchase'` (0035).
 * Ele dá a data e a rastreabilidade; **o dinheiro e o fornecedor vêm de fora**,
 * porque o kardex não os guarda — e é melhor exigi-los na assinatura do que
 * inventar um custo a partir do preço de venda.
 *
 * Movimento que não é de compra devolve `undefined`: gerar conta a pagar de uma
 * venda ou de um ajuste de inventário seria dinheiro saindo por nada.
 */
export async function gerarContaAPagarDoRecebimento(
  cliente: PoolClient,
  empresaId: string,
  recebimento: {
    readonly movimentoId: string
    readonly partnerId: string
    readonly partnerName: string
    readonly totalCents: number
  } & Pick<
    DadosDoTitulo,
    | 'paymentTermId'
    | 'documentTypeId'
    | 'chartAccountId'
    | 'costCenterId'
    | 'documentNumber'
    | 'paymentModeId'
    | 'notes'
  >,
): Promise<TituloCriado | undefined> {
  const { rows } = await cliente.query<{ ocorrido_em: string }>(
    `SELECT to_char(occurred_at, 'YYYY-MM-DD') AS ocorrido_em
       FROM stock_movements
      WHERE id = $1 AND source_type = 'purchase'`,
    [recebimento.movimentoId],
  )
  const movimento = rows[0]
  if (movimento === undefined) return undefined

  const { movimentoId, partnerId, partnerName, totalCents, ...extras } = recebimento
  return criarTitulo(cliente, empresaId, {
    direction: 'payable',
    partnerId,
    partnerName,
    issuedAt: movimento.ocorrido_em,
    totalCents,
    origem: { tipo: 'goods_receipt', documento: movimentoId },
    ...extras,
  })
}

/** Uma parcela DITADA pelo corpo — ordinal, vencimento e valor vêm de fora. */
export type ParcelaPedida = {
  readonly sequence: number
  readonly dueDate: string
  readonly amountCents: number
  readonly paymentModeId?: string | null
  readonly documentNumber?: string | null
}

/**
 * O título com as parcelas que o CLIENTE mandou — o caminho de
 * `POST /api/financial-titles`.
 *
 * **Por que não é `criarTitulo` com um parâmetro a mais.** Aquela função PLANEJA
 * as parcelas a partir da condição de pagamento (`planejarParcelas`), e é isso
 * que ela sabe fazer: o pedido de venda e o recebimento de mercadoria chegam com
 * um total e uma condição, e as parcelas são consequência. Aqui é o contrário —
 * a tela do lançamento manual desenha a grade de vencimentos, e o total é a SOMA
 * delas. Um `if` no meio da outra função faria as duas ideias competirem pelo
 * mesmo corpo, e a pergunta "quem manda, a condição ou a grade?" ficaria sem
 * resposta escrita.
 *
 * `payment_term_id` continua sendo gravado quando informado, e isso não é
 * contradição: ele é a condição que ORIGINOU a grade na tela, guardada como
 * referência do documento. Quem calcula não é ele.
 */
export async function criarTituloComParcelas(
  cliente: PoolClient,
  empresaId: string,
  dados: Omit<DadosDoTitulo, 'totalCents'> & { readonly parcelas: readonly ParcelaPedida[] },
): Promise<TituloCriado> {
  const totalCents = dados.parcelas.reduce((soma, p) => soma + p.amountCents, 0)
  const sequencia =
    dados.direction === 'payable'
      ? 'financial_payable_number_seq'
      : 'financial_receivable_number_seq'

  const { rows } = await cliente.query<{ id: string; number: string }>(
    `INSERT INTO financial_titles
       (tenant_id, direction, number, document_number, partner_id, partner_name,
        document_type_id, chart_account_id, cost_center_id, payment_term_id,
        source_type, source_id, issued_at, competence_month, total_cents, notes)
     VALUES ($1, $2, nextval('${sequencia}'), $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13, $14, $15)
     RETURNING id, number`,
    [
      empresaId,
      dados.direction,
      dados.documentNumber ?? null,
      dados.partnerId,
      dados.partnerName,
      dados.documentTypeId ?? null,
      dados.chartAccountId ?? null,
      dados.costCenterId ?? null,
      dados.paymentTermId ?? null,
      dados.origem.tipo,
      dados.origem.tipo === 'manual' ? null : dados.origem.documento,
      dados.issuedAt,
      dados.competenceMonth ?? null,
      totalCents,
      dados.notes ?? null,
    ],
  )
  const titulo = rows[0]
  if (titulo === undefined) throw new Error('INSERT do título não devolveu linha')

  const parcelas: ParcelaCriada[] = []
  for (const parcela of dados.parcelas) {
    const inserida = await cliente.query<{ id: string }>(
      `INSERT INTO financial_installments
         (tenant_id, title_id, sequence, due_date, amount_cents, payment_mode_id, document_number)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7)
       RETURNING id`,
      [
        empresaId,
        titulo.id,
        parcela.sequence,
        parcela.dueDate,
        parcela.amountCents,
        parcela.paymentModeId ?? dados.paymentModeId ?? null,
        parcela.documentNumber ?? null,
      ],
    )
    const id = inserida.rows[0]?.id
    if (id === undefined) throw new Error('INSERT da parcela não devolveu linha')
    parcelas.push({
      id,
      sequence: parcela.sequence,
      dueDate: parcela.dueDate,
      amountCents: parcela.amountCents,
    })
  }

  return {
    id: titulo.id,
    number: String(titulo.number),
    direction: dados.direction,
    totalCents,
    parcelas,
  }
}

/** O lançamento avulso: sem documento atrás, e é o operador quem sabe. */
export async function lancarTituloManual(
  cliente: PoolClient,
  empresaId: string,
  dados: Omit<DadosDoTitulo, 'origem'>,
): Promise<TituloCriado> {
  return criarTitulo(cliente, empresaId, { ...dados, origem: { tipo: 'manual' } })
}

/**
 * O plano da condição, lido da `0048` — **não de uma tabela deste trilho.**
 *
 * `payment_term_installments` é da migração do pagamento do documento, que
 * chegou antes e espelha o `PaymentTermDto` publicado. Os nomes de coluna são os
 * DELA (`number`, `days_after_issue`, `payment_term_id`), e o `AS` traz cada um
 * para o vocabulário deste módulo — que é o do `LinhaDaCondicao` e o do cálculo
 * puro em `condicao.ts`, onde `sequence` é campo de tipo, não coluna.
 */
async function lerCondicao(cliente: PoolClient, termId: string): Promise<LinhaDaCondicao[]> {
  const { rows } = await cliente.query<{
    sequence: number
    days_from_issue: number
    percent: number | null
    amount_cents: string | null
  }>(
    `SELECT number AS sequence, days_after_issue AS days_from_issue, percent, amount_cents
       FROM payment_term_installments
      WHERE payment_term_id = $1
      ORDER BY number`,
    [termId],
  )
  // Condição cadastrada sem linha nenhuma cairia como "à vista" em silêncio, e o
  // operador que escolheu "30/60/90" receberia parcela única sem aviso.
  if (rows.length === 0) {
    throw new Error(`condição de pagamento ${termId} não tem parcelas cadastradas`)
  }
  return rows.map((linha) => ({
    sequence: Number(linha.sequence),
    daysFromIssue: Number(linha.days_from_issue),
    // `null` sobrevive à conversão de propósito: é ele que distingue parcela
    // percentual de parcela de valor fixo, e `Number(null)` seria `0`, um
    // percentual válido que faria a linha fixa passar por uma de 0%.
    percent: linha.percent === null ? null : Number(linha.percent),
    amountCents: linha.amount_cents === null ? null : Number(linha.amount_cents),
  }))
}

async function inserirParcelas(
  cliente: PoolClient,
  empresaId: string,
  tituloId: string,
  plano: readonly ParcelaPlanejada[],
  modoPrevisto: string | null,
): Promise<ParcelaCriada[]> {
  const criadas: ParcelaCriada[] = []
  for (const parcela of plano) {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO financial_installments
         (tenant_id, title_id, sequence, due_date, amount_cents, payment_mode_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [empresaId, tituloId, parcela.sequence, parcela.dueDate, parcela.amountCents, modoPrevisto],
    )
    const id = rows[0]?.id
    if (id === undefined) throw new Error('INSERT da parcela não devolveu linha')
    criadas.push({ ...parcela, id })
  }
  return criadas
}

function hojeISO(): string {
  return new Date().toISOString().slice(0, 10)
}
