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
 *     na linha de `orders`, e a função só precisa do id. Mais que isso: ele já
 *     sabe as PARCELAS, em `order_installments` (`0048`), acordadas na venda com
 *     a política da empresa aplicada. O CR copia esse plano em vez de recalcular
 *     a condição, senão o mesmo documento teria dois cronogramas e o segundo
 *     seria o que vira boleto;
 *   - o recebimento de mercadoria **não sabe dinheiro por si**. Nem
 *     `stock_movements` nem `goods_receipt_items` guardam custo: o kardex nunca
 *     foi contábil. O preço mora na ORDEM DE COMPRA, e desde a `0078` a linha da
 *     nota aponta para a linha da ordem — então o CP se monta lendo o acordado,
 *     não recebendo um valor digitado. Até a `0078` o valor chegava por
 *     parâmetro, e o que a assinatura escondia era que a dívida com o fornecedor
 *     passava a ser o que alguém lembrou de digitar;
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

/**
 * A nota fecha ordens que combinaram vencimentos DIFERENTES, e ratear um
 * documento entre dois cronogramas não foi decidido por ninguém.
 *
 * Classe própria, e não `Error` cru, pelo mesmo motivo de `BaixaRecusada`: **é o
 * CHAMADOR quem sabe qual status HTTP isto é.** Hoje não há chamador HTTP —
 * `GoodsReceipt` não está no contrato —, e é justamente por isso que ela precisa
 * ser reconhecível já: quando a rota chegar, um `Error` genérico viraria 500
 * silenciosamente, e um 500 diz ao operador "o servidor quebrou" quando a
 * verdade é "estas duas ordens não combinam, e você pode resolver".
 *
 * A recusa derruba o lançamento INTEIRO, de propósito. Lançar o estoque e pular
 * o título deixaria mercadoria no galpão sem ninguém a quem pagar — e é
 * exatamente esse buraco que o gancho existe para fechar.
 */
export class CondicoesDivergentes extends Error {
  // Campo no corpo, não `parameter property`: `erasableSyntaxOnly`.
  readonly recebimentoId: string

  constructor(recebimentoId: string, mensagem: string) {
    super(mensagem)
    this.name = 'CondicoesDivergentes'
    this.recebimentoId = recebimentoId
  }
}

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
  /**
   * O plano JÁ RESOLVIDO, quando o documento tem um — e aí é ELE que vale.
   *
   * Ausente, o plano é recalculado a partir de `paymentTermId`. Presente, a
   * condição não é lida: o documento já disse quais são as parcelas.
   *
   * **Por que isto existe, e é o gancho com o G1.** O pedido de venda guarda o
   * plano acordado em `order_installments` (`0048`), montado por
   * `src/modules/pagamento/parcelamento.ts` — que aplica a POLÍTICA da empresa
   * (total mínimo para parcelar, valor mínimo da parcela, teto de parcelas) e
   * sabe resolver parcela de valor FIXO. Recalcular a condição aqui daria um
   * segundo cronograma para o mesmo documento: a política que colapsou 3×
   * em à vista na hora da venda voltaria a parcelar na hora de cobrar, e o
   * cliente receberia boleto de um acordo que ele não fez.
   *
   * É a mesma classe de defeito de duas cópias da regra de fronteira — só que a
   * divergência aqui sai impressa, com valor e vencimento.
   */
  readonly plano?: readonly ParcelaPlanejada[] | undefined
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
 *
 * **O plano ACORDADO vence o recalculado.** Quem passa `plano` já resolveu as
 * parcelas com a política do documento; quem não passa deixa a condição
 * responder. A ordem importa: recalcular por cima de um plano existente é como
 * o mesmo documento passa a ter dois cronogramas — ver `plano` em
 * `DadosDoTitulo`.
 */
export async function criarTitulo(
  cliente: PoolClient,
  empresaId: string,
  dados: DadosDoTitulo,
): Promise<TituloCriado> {
  const plano = dados.plano ?? (await planoDaCondicao(cliente, dados))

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

  const totalCents = Number(pedido.total_cents)
  return criarTitulo(cliente, empresaId, {
    direction: 'receivable',
    partnerId: pedido.customer_id,
    partnerName: pedido.customer_name,
    issuedAt: pedido.issued_at ?? hojeISO(),
    totalCents,
    paymentTermId: pedido.payment_term_id,
    // O ACORDADO vence o recalculado — ver `plano` em `DadosDoTitulo`.
    plano: await planoDoPedido(cliente, pedidoId, totalCents),
    documentNumber: String(pedido.number),
    origem: { tipo: 'sale_order', documento: pedidoId },
    ...extras,
  })
}

/**
 * O CP que nasce do RECEBIMENTO de mercadoria.
 *
 * ## A origem é o DOCUMENTO, e antes era o movimento
 *
 * Esta função recebia o id de um `stock_movements` e o gravava em `source_id`
 * com `source_type = 'goods_receipt'`. Enquanto só o teste a chamava — com um
 * movimento só — nada aparecia. Ligada ao lançamento de verdade, uma nota de dez
 * linhas lança **dez movimentos**, e `ux_financial_titles_origem` não recusa
 * nenhum deles, porque cada movimento tem id próprio: uma nota fiscal viraria
 * dez contas a pagar, com o índice antiduplicidade verde o tempo todo.
 *
 * A origem passa a ser o RECEBIMENTO — que é o que `'goods_receipt'` sempre
 * disse. Aí o índice único vira a trava de verdade: uma nota, um título.
 *
 * ## De onde vem o dinheiro, já que o recebimento não sabe dinheiro
 *
 * `goods_receipt_items` tem quantidade pedida, quantidade recebida e motivo da
 * divergência, e **nenhum preço** — o kardex nunca foi contábil. O preço mora
 * onde ele foi negociado: `purchase_order_items.unit_cost_cents`, alcançado pelo
 * elo que a `0078` criou. O valor da dívida com o fornecedor é o ACORDADO na
 * ordem, aplicado à quantidade que realmente chegou.
 *
 * Recebeu 8 das 10 pedidas: deve-se 8 × o custo da linha. É a mesma decisão do
 * lançamento de estoque, que lança o que chegou e deixa a divergência registrada
 * como pergunta ao fornecedor — não como trava.
 *
 * ## Linha AVULSA não vira dívida, e isso é contado em voz alta
 *
 * Mercadoria sem ordem existe (a `0047` a declara estado normal) e não tem preço
 * acordado. Ela entra no estoque e fica fora da conta: inventar um custo a partir
 * do preço de venda seria dívida fabricada.
 *
 * Mas uma nota com linhas dos dois tipos geraria um CP menor que a nota, e um
 * título que cobre parte do documento é pior do que título nenhum se ninguém for
 * avisado. Por isso o retorno CONTA as linhas sem preço em vez de devolver só o
 * título: quem chama tem de encarar o número, e não descobrir a diferença na
 * conciliação.
 *
 * ## A condição de pagamento sai da ORDEM
 *
 * `purchase_orders.payment_term_id` (`0056`) — o gancho com o cadastro de
 * condições do G1. Nota que fecha duas ordens com condições DIFERENTES é
 * recusada: ratear um documento entre dois vencimentos é regra que ninguém
 * decidiu, e escolher uma delas aqui a fixaria no servidor para sempre. Mesma
 * postura da parcela de valor fixo em `condicao.ts`.
 *
 * Recebimento que não está `posted` devolve título nenhum: dívida por mercadoria
 * que ainda não foi aceita é dívida por nada. O gancho roda DEPOIS do `UPDATE`
 * que carimba `posted`, na mesma transação, então ele enxerga o que acabou de
 * gravar.
 */
export type ContaAPagarDoRecebimento = {
  /** Ausente quando nenhuma linha recebida tinha preço acordado. */
  readonly titulo: TituloCriado | undefined
  /**
   * Linhas COM quantidade recebida e SEM elo com a ordem — a parte da nota que
   * ficou fora da dívida.
   */
  readonly linhasSemPreco: number
}

export async function gerarContaAPagarDoRecebimento(
  cliente: PoolClient,
  empresaId: string,
  recebimentoId: string,
  extras: Pick<
    DadosDoTitulo,
    'documentTypeId' | 'chartAccountId' | 'costCenterId' | 'paymentModeId' | 'notes'
  > = {},
): Promise<ContaAPagarDoRecebimento> {
  const { rows } = await cliente.query<{
    supplier_id: string
    supplier_name: string
    invoice_number: string | null
    issued_at: string
    total_cents: string
    linhas_sem_preco: string
    condicoes: (string | null)[] | null
  }>(
    // Uma consulta só, e os agregados como subconsultas correlacionadas em vez de
    // três idas ao banco: o cabeçalho, o dinheiro e a condição são a MESMA
    // pergunta sobre a mesma nota, e separá-los abriria janela para lerem estados
    // diferentes se algum dia isto rodar fora de transação.
    `SELECT r.supplier_id,
            f.legal_name AS supplier_name,
            r.invoice_number,
            to_char(COALESCE(r.issued_at, r.received_at), 'YYYY-MM-DD') AS issued_at,
            (SELECT COALESCE(SUM(ROUND(i.quantity_received * o.unit_cost_cents)), 0)::bigint
               FROM goods_receipt_items i
               JOIN purchase_order_items o
                 ON o.tenant_id = i.tenant_id
                AND o.purchase_order_id = i.purchase_order_id
                AND o.line_number = i.purchase_order_line
              WHERE i.receipt_id = r.id) AS total_cents,
            (SELECT count(*)
               FROM goods_receipt_items i
              WHERE i.receipt_id = r.id
                AND i.quantity_received > 0
                AND i.purchase_order_id IS NULL) AS linhas_sem_preco,
            (SELECT array_agg(DISTINCT o.payment_term_id)
               FROM goods_receipt_items i
               JOIN purchase_orders o
                 ON o.tenant_id = i.tenant_id AND o.id = i.purchase_order_id
              WHERE i.receipt_id = r.id) AS condicoes
       FROM goods_receipts r
       JOIN partners f ON f.id = r.supplier_id
      WHERE r.id = $1 AND r.status = 'posted'`,
    [recebimentoId],
  )
  const nota = rows[0]
  // Recebimento que não existe nesta empresa, ou que não foi lançado. Para o RLS,
  // "não é seu" e "não existe" são a mesma resposta — quem sabe se isso é 404,
  // 409 ou silêncio é o chamador.
  if (nota === undefined) return { titulo: undefined, linhasSemPreco: 0 }

  const linhasSemPreco = Number(nota.linhas_sem_preco)
  const condicoes = nota.condicoes ?? []
  if (condicoes.length > 1) {
    throw new CondicoesDivergentes(
      recebimentoId,
      `o recebimento ${recebimentoId} fecha ordens com condições de pagamento diferentes ` +
        `(${condicoes.map((c) => c ?? 'à vista').join(', ')}) — ratear uma nota entre dois ` +
        `vencimentos ainda não foi decidido; separe a nota por ordem ou alinhe as condições`,
    )
  }

  const totalCents = Number(nota.total_cents)
  // Nota inteiramente avulsa: estoque entra, dívida não nasce. Zero também é o
  // que `planejarParcelas` recusa, e recusar aqui diria "o total é zero" em vez
  // de "o total tem de ser positivo" — a primeira frase é a que explica.
  if (totalCents === 0) return { titulo: undefined, linhasSemPreco }

  return {
    titulo: await criarTitulo(cliente, empresaId, {
      direction: 'payable',
      partnerId: nota.supplier_id,
      partnerName: nota.supplier_name,
      issuedAt: nota.issued_at,
      totalCents,
      paymentTermId: condicoes[0] ?? null,
      documentNumber: nota.invoice_number,
      origem: { tipo: 'goods_receipt', documento: recebimentoId },
      ...extras,
    }),
    linhasSemPreco,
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
 * O plano quando o documento NÃO trouxe um — a condição, recalculada.
 *
 * Sem `paymentTermId` é a venda à vista: `planejarParcelas` com lista vazia dá
 * uma parcela vencendo na emissão.
 */
async function planoDaCondicao(
  cliente: PoolClient,
  dados: DadosDoTitulo,
): Promise<ParcelaPlanejada[]> {
  const linhas = dados.paymentTermId != null ? await lerCondicao(cliente, dados.paymentTermId) : []
  return planejarParcelas(dados.totalCents, dados.issuedAt, linhas)
}

/**
 * O plano ACORDADO do pedido, de `order_installments` (`0048`).
 *
 * Vazio quando o documento não tem plano — pedido à vista, ou linha semeada
 * direto em `orders`. Aí quem responde é a condição, e o comportamento é o de
 * antes deste gancho.
 *
 * A soma é conferida contra o total do título: `order_installments` é apagado e
 * regravado a cada `PUT` (`apagarPlano`/`gravarPlano`), e um plano que não fecha
 * com o total é plano velho — o título nasceria cobrando um número e vencendo
 * outro, e a diferença só apareceria na conciliação.
 */
async function planoDoPedido(
  cliente: PoolClient,
  pedidoId: string,
  totalCents: number,
): Promise<ParcelaPlanejada[] | undefined> {
  const { rows } = await cliente.query<{
    number: number
    due_date: string
    amount_cents: string
  }>(
    `SELECT number, to_char(due_date, 'YYYY-MM-DD') AS due_date, amount_cents
       FROM order_installments
      WHERE order_id = $1
      ORDER BY number`,
    [pedidoId],
  )
  if (rows.length === 0) return undefined

  const plano = rows.map((linha) => ({
    sequence: Number(linha.number),
    dueDate: linha.due_date,
    amountCents: Number(linha.amount_cents),
  }))
  const soma = plano.reduce((total, parcela) => total + parcela.amountCents, 0)
  if (soma !== totalCents) {
    throw new Error(
      `o plano do pedido ${pedidoId} soma ${soma} e o total é ${totalCents} — ` +
        `o plano está desatualizado em relação ao documento`,
    )
  }
  return plano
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
