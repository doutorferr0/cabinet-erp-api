/**
 * A BAIXA — individual, parcial e em lote.
 *
 * Três invariantes moram aqui, e duas delas moram no BANCO porque código não as
 * segura sozinho:
 *
 * 1. **Não se amortiza mais do que se deve.** O `UPDATE` é condicional e
 *    incremental (`settled_cents = settled_cents + $n WHERE ... <= amount_cents`),
 *    e é ele que trava a linha. Ler o saldo, decidir em JavaScript e escrever
 *    depois deixaria duas baixas simultâneas passarem pela mesma conferência —
 *    o modo de falhar mais caro do módulo, porque o excesso só aparece na
 *    conciliação. Zero linhas afetadas É a recusa; não há caminho em que ela
 *    escape.
 * 2. **O status da parcela não é escrito por ninguém.** É coluna GERADA na
 *    `0071`. Um caminho que esqueça de atualizá-lo não existe.
 * 3. **A baixa é append-only por GRANT.** Corrigir é estornar — linha nova —, e o
 *    estorno entra quando o contrato o declarar. `UPDATE`/`DELETE` em
 *    `financial_settlements` nem estão concedidos ao papel de runtime.
 *
 * **Juros, multa e desconto não amortizam principal.** `amount_cents` é o que sai
 * do saldo da parcela; os três encargos entram em colunas próprias e a soma vira
 * `paid_cents`, gerada. Somar juros ao principal faria uma parcela de R$ 100 paga
 * com R$ 110 (R$ 10 de juros) aparecer como quitada por R$ 110 — e o próximo
 * relatório de recebimentos mediria receita onde havia encargo.
 */

import type { PoolClient } from 'pg'

/**
 * Os opcionais carregam `| undefined` explícito por causa de
 * `exactOptionalPropertyTypes`: sem ele, repassar um campo ausente de um objeto
 * para outro não compila, e o módulo inteiro é feito disso.
 */
export type Encargos = {
  readonly interestCents?: number | undefined
  readonly fineCents?: number | undefined
  readonly discountCents?: number | undefined
}

export type PedidoDeBaixa = {
  readonly installmentId: string
  /** Quanto do PRINCIPAL amortizar. Menor que o saldo = baixa parcial. */
  readonly amountCents: number
  readonly paymentModeId: string
  /** `YYYY-MM-DD`. Sem valor, o banco usa `CURRENT_DATE`. */
  readonly settledOn?: string | undefined
  readonly notes?: string | null | undefined
  /** Só a baixa em lote preenche — todas as linhas de uma operação partilham o id. */
  readonly batchId?: string | null | undefined
} & Encargos

export type BaixaRegistrada = {
  readonly id: string
  readonly installmentId: string
  readonly amountCents: number
  readonly paidCents: number
  /** Quanto ainda falta nesta parcela depois desta baixa. Zero = quitada. */
  readonly remainingCents: number
  readonly installmentSettled: boolean
}

/** O que a recusa significa — o chamador é quem decide qual status HTTP é cada uma. */
export type MotivoDaRecusa =
  | 'parcela-inexistente'
  | 'saldo-insuficiente'
  | 'modo-nao-quita'
  | 'titulo-cancelado'

export class BaixaRecusada extends Error {
  // Campo declarado e atribuído no corpo, e não `parameter property`: Node 24
  // executa TypeScript apagando os tipos, e `erasableSyntaxOnly` proíbe a
  // sintaxe que precisa ser TRANSFORMADA em vez de apagada.
  readonly motivo: MotivoDaRecusa

  constructor(motivo: MotivoDaRecusa, mensagem: string) {
    super(mensagem)
    this.name = 'BaixaRecusada'
    this.motivo = motivo
  }
}

/**
 * Uma baixa. Parcial é o caso normal, não a exceção.
 *
 * A transação já está aberta e a empresa declarada — quem chama é a borda, e o
 * `ROLLBACK` dela desfaz baixa e amortização juntas.
 */
export async function baixar(
  cliente: PoolClient,
  empresaId: string,
  pedido: PedidoDeBaixa,
): Promise<BaixaRegistrada> {
  if (!Number.isInteger(pedido.amountCents) || pedido.amountCents <= 0) {
    throw new BaixaRecusada(
      'saldo-insuficiente',
      `valor da baixa tem de ser inteiro positivo em centavos: ${pedido.amountCents}`,
    )
  }

  await conferirModo(cliente, pedido.paymentModeId)

  // **A conferência e a escrita são o MESMO comando.** O `WHERE` carrega as DUAS
  // regras — o saldo e o título vivo —, e `RETURNING` traz o estado depois: não
  // há janela entre decidir e gravar. `status` é coluna gerada e já vem
  // recalculada.
  //
  // O `EXISTS` do título cancelado mora AQUI e não numa consulta anterior pelo
  // mesmo motivo do saldo: entre ler e escrever cabe um cancelamento, e o
  // dinheiro entraria num documento anulado. Foi um caminho MORTO na primeira
  // escrita deste módulo — `explicarRecusa` já sabia dizer `titulo-cancelado` e
  // o `UPDATE` deixava passar, então a recusa existia só no texto.
  const { rows } = await cliente.query<{
    amount_cents: string
    settled_cents: string
    status: string
    title_id: string
  }>(
    `UPDATE financial_installments i
        SET settled_cents = i.settled_cents + $2,
            updated_at = now()
      WHERE i.id = $1
        AND i.settled_cents + $2 <= i.amount_cents
        AND EXISTS (SELECT 1 FROM financial_titles t
                     WHERE t.tenant_id = i.tenant_id
                       AND t.id = i.title_id
                       AND t.status <> 'cancelled')
      RETURNING i.amount_cents, i.settled_cents, i.status, i.title_id`,
    [pedido.installmentId, pedido.amountCents],
  )

  const parcela = rows[0]
  if (parcela === undefined) throw await explicarRecusa(cliente, pedido)

  const baixa = await cliente.query<{ id: string; paid_cents: string }>(
    `INSERT INTO financial_settlements
       (tenant_id, installment_id, settled_on, amount_cents,
        interest_cents, fine_cents, discount_cents, payment_mode_id, batch_id, notes)
     VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, paid_cents`,
    [
      empresaId,
      pedido.installmentId,
      pedido.settledOn ?? null,
      pedido.amountCents,
      pedido.interestCents ?? 0,
      pedido.fineCents ?? 0,
      pedido.discountCents ?? 0,
      pedido.paymentModeId,
      pedido.batchId ?? null,
      pedido.notes ?? null,
    ],
  )
  const registro = baixa.rows[0]
  if (registro === undefined) throw new Error('INSERT da baixa não devolveu linha')

  await atualizarStatusDoTitulo(cliente, parcela.title_id)

  const restante = Number(parcela.amount_cents) - Number(parcela.settled_cents)
  return {
    id: registro.id,
    installmentId: pedido.installmentId,
    amountCents: pedido.amountCents,
    paidCents: Number(registro.paid_cents),
    remainingCents: restante,
    installmentSettled: parcela.status === 'settled',
  }
}

export type PedidoDeLote = {
  readonly installmentIds: readonly string[]
  readonly paymentModeId: string
  readonly settledOn?: string
  readonly notes?: string | null
} & Encargos

export type LoteRegistrado = {
  readonly batchId: string
  readonly baixas: readonly BaixaRegistrada[]
  readonly totalCents: number
}

/**
 * Quitação em LOTE: cada parcela pelo SALDO INTEGRAL, todas com o mesmo
 * `batch_id`.
 *
 * **Lote não faz baixa parcial.** Quem quita em lote está marcando um pacote de
 * contas como pagas de uma vez — escolher quanto pagar de cada uma é a tela
 * individual. Cada linha é baixada pelo que resta nela.
 *
 * **Tudo ou nada, e ele NÃO se apoia no `ROLLBACK`.** Toda conferência — o modo
 * e o saldo de cada parcela — acontece ANTES da primeira escrita. A tentação é
 * deixar o loop estourar e confiar que a transação desfaz, e isso é frágil por um
 * motivo medido: quem chama pode capturar a recusa para responder 409, e capturar
 * DENTRO da transação faz o `comEmpresa` COMMITAR as baixas que já passaram — o
 * lote quita metade e reporta erro, que é o pior estado possível num módulo de
 * dinheiro. Validando antes, não existe estado intermediário para preservar.
 *
 * O `ROLLBACK` continua sendo a rede para o que só o banco pode recusar: duas
 * quitações simultâneas da mesma parcela, onde a segunda descobre no `UPDATE`
 * que o saldo mudou depois da conferência.
 *
 * Os encargos, quando informados, valem para CADA parcela do lote. É o que a
 * tela de quitação em lote do legado faz com a multa do dia.
 */
export async function baixarEmLote(
  cliente: PoolClient,
  empresaId: string,
  pedido: PedidoDeLote,
): Promise<LoteRegistrado> {
  if (pedido.installmentIds.length === 0) {
    throw new BaixaRecusada('parcela-inexistente', 'lote sem parcela nenhuma')
  }

  const { rows } = await cliente.query<{ id: string }>('SELECT gen_random_uuid() AS id')
  const batchId = rows[0]?.id
  if (batchId === undefined) throw new Error('não foi possível gerar o id do lote')

  // --- conferência COMPLETA, antes de escrever qualquer coisa ---
  await conferirModo(cliente, pedido.paymentModeId)

  const saldos = await lerSaldos(cliente, pedido.installmentIds)
  const aQuitar: Array<{ installmentId: string; amountCents: number }> = []

  for (const installmentId of pedido.installmentIds) {
    const saldo = saldos.get(installmentId)
    if (saldo === undefined) {
      throw new BaixaRecusada(
        'parcela-inexistente',
        `parcela ${installmentId} não existe nesta empresa`,
      )
    }
    if (saldo <= 0) {
      throw new BaixaRecusada('saldo-insuficiente', `parcela ${installmentId} já está quitada`)
    }
    aQuitar.push({ installmentId, amountCents: saldo })
  }

  // --- só agora, escrita ---
  const baixas: BaixaRegistrada[] = []
  for (const { installmentId, amountCents } of aQuitar) {
    baixas.push(
      await baixar(cliente, empresaId, {
        installmentId,
        amountCents,
        paymentModeId: pedido.paymentModeId,
        settledOn: pedido.settledOn,
        notes: pedido.notes,
        batchId,
        interestCents: pedido.interestCents,
        fineCents: pedido.fineCents,
        discountCents: pedido.discountCents,
      }),
    )
  }

  return {
    batchId,
    baixas,
    totalCents: baixas.reduce((soma, b) => soma + b.paidCents, 0),
  }
}

/**
 * O modo tem de existir, estar ativo e SERVIR para quitar.
 *
 * **Divergência declarada do legado:** lá o `mdo_codigo not in (1000, 1001)`
 * aparece só na quitação em LOTE — a tela individual aceita os pseudo-modos. Aqui
 * a regra vale nos dois caminhos, porque um modo que não representa dinheiro
 * andando não representa dinheiro andando em caminho nenhum; a exceção do legado
 * é a porta pela qual o lançamento interno vira recebimento no relatório.
 */
async function conferirModo(cliente: PoolClient, modoId: string): Promise<void> {
  const { rows } = await cliente.query<{ usable_in_settlement: boolean; active: boolean }>(
    'SELECT usable_in_settlement, active FROM payment_modes WHERE id = $1',
    [modoId],
  )
  const modo = rows[0]
  if (modo === undefined) {
    throw new BaixaRecusada(
      'modo-nao-quita',
      `modo de pagamento ${modoId} não existe nesta empresa`,
    )
  }
  if (!modo.usable_in_settlement || !modo.active) {
    throw new BaixaRecusada(
      'modo-nao-quita',
      `modo de pagamento ${modoId} não serve para quitar (inativo ou de uso interno)`,
    )
  }
}

/**
 * O `UPDATE` não pegou linha — e "não pegou" tem três causas diferentes.
 *
 * Roda só no caminho de erro: distinguir antes custaria uma consulta extra em
 * toda baixa bem-sucedida. E distinguir importa, porque o chamador responde 404
 * numa e 409 na outra.
 */
async function explicarRecusa(cliente: PoolClient, pedido: PedidoDeBaixa): Promise<BaixaRecusada> {
  const { rows } = await cliente.query<{
    amount_cents: string
    settled_cents: string
    title_status: string
  }>(
    `SELECT i.amount_cents, i.settled_cents, t.status AS title_status
       FROM financial_installments i
       JOIN financial_titles t ON t.tenant_id = i.tenant_id AND t.id = i.title_id
      WHERE i.id = $1`,
    [pedido.installmentId],
  )
  const parcela = rows[0]
  if (parcela === undefined) {
    return new BaixaRecusada(
      'parcela-inexistente',
      `parcela ${pedido.installmentId} não existe nesta empresa`,
    )
  }
  if (parcela.title_status === 'cancelled') {
    return new BaixaRecusada('titulo-cancelado', 'o título desta parcela está cancelado')
  }
  const saldo = Number(parcela.amount_cents) - Number(parcela.settled_cents)
  return new BaixaRecusada(
    'saldo-insuficiente',
    `a parcela tem saldo de ${saldo} centavos e a baixa pede ${pedido.amountCents}`,
  )
}

/**
 * Título fica `settled` quando NENHUMA parcela dele continua aberta — e volta a
 * `open` se deixar de ser verdade.
 *
 * O `WHERE status = 'open'`/`'settled'` evita reescrever a linha quando nada
 * mudou, e o `cancelled` fica de fora dos dois: título cancelado não muda de
 * estado por causa de parcela.
 */
async function atualizarStatusDoTitulo(cliente: PoolClient, tituloId: string): Promise<void> {
  await cliente.query(
    `UPDATE financial_titles t
        SET status = CASE
              WHEN EXISTS (SELECT 1 FROM financial_installments i
                            WHERE i.tenant_id = t.tenant_id AND i.title_id = t.id
                              AND i.status = 'open')
              THEN 'open' ELSE 'settled' END,
            updated_at = now()
      WHERE t.id = $1
        AND t.status <> 'cancelled'`,
    [tituloId],
  )
}

async function lerSaldos(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const { rows } = await cliente.query<{ id: string; saldo: string }>(
    `SELECT id, (amount_cents - settled_cents) AS saldo
       FROM financial_installments
      WHERE id = ANY($1::uuid[])`,
    [[...ids]],
  )
  return new Map(rows.map((linha) => [linha.id, Number(linha.saldo)]))
}
