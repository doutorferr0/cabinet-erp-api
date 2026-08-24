/**
 * O CRÉDITO DO CLIENTE — um razão, e não um saldo.
 *
 * Este arquivo mora no Financeiro por decisão medida, não por arrumação: a
 * api#116 (§3) mediu `Credito` no legado como menu Financeiro, com 7.477 linhas
 * e telas próprias (`FrmCreditoCliente`, `FrmConsultaCreditoCliente`). O EVENTO
 * que gera crédito é da devolução (G5) e vive em `devolucao/credito.ts`; o RAZÃO
 * e o CONSUMO são daqui. Saldo que nasce em dois trilhos é saldo que diverge.
 *
 * ## Não existe coluna de saldo, e é de propósito
 *
 * `customer_credits` (`0077`) guarda LANÇAMENTOS. Saldo é `SUM`, sempre, a cada
 * leitura. Materializar o número seria mais rápido e criaria a única coluna do
 * sistema capaz de ficar errada sem que nada a contradiga — não há de onde
 * recalculá-la. Somando, um lançamento perdido some da soma E do extrato, e o
 * cliente que confere reclama no mesmo dia.
 *
 * ## A invariante que o banco NÃO alcança
 *
 * "O saldo não pode ficar negativo" é invariante de AGREGADO: o `CHECK` enxerga
 * a linha proposta, nunca a soma das outras. Ela é mantida aqui — e a parte que
 * importa é o TRAVAMENTO, não a conferência.
 *
 * Sem trava, dois abates simultâneos de R$ 60 sobre um saldo de R$ 100 leem os
 * mesmos R$ 100 antes de qualquer um gravar, os dois aprovam, e o cliente fica
 * com -R$ 20 que ninguém autorizou. `READ COMMITTED` não impede isso: as duas
 * transações enxergam o estado anterior às duas escritas, e nenhuma delas
 * conflita com a outra — não há linha em comum para o Postgres serializar,
 * porque a linha em comum ainda não existe.
 *
 * `pg_advisory_xact_lock` cria essa linha em comum. A chave inclui a EMPRESA,
 * porque crédito é por empresa: travar só pelo cliente serializaria a Vertz
 * contra a Via HF sem nenhum motivo. O lock é `_xact_`, então ele sai no COMMIT
 * ou no ROLLBACK da transação do request — não há o que liberar à mão, e
 * conexão devolvida ao pool não leva trava pendurada.
 *
 * ## Por que o débito não é um valor negativo
 *
 * `entry_type` carrega o sinal e `amount_cents` é sempre positivo. Guardar o
 * sinal no valor pareceria mais enxuto e apagaria a diferença entre "estorno de
 * um crédito" e "uso de um crédito": os dois são -100, e só o tipo diz qual foi.
 * Perder isso é perder o extrato — e o extrato é o produto desta tabela.
 */

import { sql } from 'drizzle-orm'
import type { Rastro } from '../../core/auditoria/registro.ts'
import type { BancoTipado } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'

/** As três origens do vínculo polimórfico, espelhando o CHECK da `0077`. */
export type OrigemDoCredito =
  | { readonly tipo: 'sales_return' | 'sales_order'; readonly documento: string }
  | { readonly tipo: 'manual' }

export type PedidoDeLancamento = {
  readonly clienteId: string
  /** Sempre POSITIVO. O sentido vem de qual função é chamada, não do sinal. */
  readonly valorCents: bigint
  readonly origem: OrigemDoCredito
  readonly funcionarioId: string
  readonly observacao?: string | null
}

export type LancamentoDeCredito = {
  readonly id: string
  readonly entryType: 'credit' | 'debit'
  readonly amountCents: bigint
  readonly issuedAt: string
}

/**
 * O extrato de uma linha, como ele volta do banco.
 *
 * `amount_cents` chega como TEXTO: o driver `pg` devolve `bigint` assim para não
 * perder precisão em `number`, e é o comportamento que o projeto quer — dinheiro
 * que passa por `Number` é dinheiro que arredonda em silêncio acima de 2^53.
 */
type LinhaCrua = {
  id: string
  entry_type: 'credit' | 'debit'
  amount_cents: string
  issued_at: string
}

/**
 * Trava o par (empresa, cliente) até o fim da transação do request.
 *
 * `hashtextextended` devolve `bigint`, que é o que `pg_advisory_xact_lock` quer
 * na forma de um argumento só. A chave é a CONCATENAÇÃO das duas: dois clientes
 * diferentes na mesma empresa não se esperam, e a mesma pessoa em duas empresas
 * também não.
 *
 * O separador `:` existe porque sem ele `('ab','c')` e `('a','bc')` produziriam a
 * mesma chave — colisão que não quebraria nada (o pior caso é uma espera a mais)
 * e que é barata demais de evitar para deixar passar.
 */
async function travarConta(banco: BancoTipado, empresa: string, clienteId: string): Promise<void> {
  await banco.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${`${empresa}:${clienteId}`}, 0))
  `)
}

/**
 * O saldo do cliente NESTA empresa, em centavos.
 *
 * `FILTER` em vez de `CASE`: é a mesma conta e diz o que está fazendo. A soma
 * volta como texto (ou `null`, quando não há lançamento nenhum) e vira `bigint`
 * aqui — `COALESCE` no SQL resolveria o `null` e não resolveria o texto, então a
 * conversão acontece de um lado só.
 *
 * **Não trava.** Ler saldo para MOSTRAR não precisa de trava; ler saldo para
 * DECIDIR precisa, e quem decide é `abaterCredito`, que trava antes de chamar.
 * Travar aqui faria toda tela de consulta serializar contra o caixa.
 */
export async function saldoDeCredito(banco: BancoTipado, clienteId: string): Promise<bigint> {
  const { rows } = await banco.execute<{ saldo: string | null }>(sql`
    SELECT COALESCE(SUM(amount_cents) FILTER (WHERE entry_type = 'credit'), 0)
         - COALESCE(SUM(amount_cents) FILTER (WHERE entry_type = 'debit'), 0) AS saldo
      FROM customer_credits
     WHERE customer_id = ${clienteId}
  `)
  return BigInt(rows[0]?.saldo ?? 0)
}

/**
 * O extrato, mais novo primeiro. É o que a tela do crédito mostra, e o índice
 * `ix_customer_credits_tenant_customer` existe para esta ordem.
 */
export async function extratoDeCredito(
  banco: BancoTipado,
  clienteId: string,
  limite = 100,
): Promise<
  ReadonlyArray<{
    id: string
    entryType: 'credit' | 'debit'
    amountCents: bigint
    sourceType: string
    sourceId: string | null
    issuedAt: string
  }>
> {
  const { rows } = await banco.execute<
    LinhaCrua & { source_type: string; source_id: string | null }
  >(sql`
    SELECT id, entry_type, amount_cents, source_type, source_id, issued_at
      FROM customer_credits
     WHERE customer_id = ${clienteId}
     ORDER BY issued_at DESC, id DESC
     LIMIT ${limite}
  `)
  return rows.map((l) => ({
    id: l.id,
    entryType: l.entry_type,
    amountCents: BigInt(l.amount_cents),
    sourceType: l.source_type,
    sourceId: l.source_id,
    issuedAt: l.issued_at,
  }))
}

/**
 * Lança crédito A FAVOR do cliente. É o que a devolução chama.
 *
 * Não trava e não precisa: creditar não tem invariante de agregado a defender —
 * o saldo só sobe, e nenhuma soma concorrente pode torná-lo inválido. Travar
 * aqui faria a geração de crédito de um lote de devoluções esperar em fila por
 * nada.
 */
export async function lancarCredito(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeLancamento,
): Promise<LancamentoDeCredito> {
  if (pedido.valorCents <= 0n) {
    throw conflito('Crédito precisa de valor maior que zero.')
  }
  return await inserir(banco, empresa, pedido, 'credit')
}

/**
 * Abate crédito — o consumo. É o que a venda chama.
 *
 * A ordem aqui é a regra inteira, e ela não pode ser reordenada:
 *
 *   1. TRAVA o par (empresa, cliente);
 *   2. SÓ ENTÃO lê o saldo;
 *   3. recusa o que não cabe;
 *   4. grava.
 *
 * Ler antes de travar é o mesmo defeito com um passo a mais: a leitura estaria
 * velha no instante em que a trava fosse concedida, e o abate seria decidido por
 * um número que já não vale.
 *
 * A recusa é **409** e não 400: o pedido está bem formado, o valor é válido, e o
 * que falta é ESTADO — saldo. É o código que o contrato reserva para "este
 * recurso não está em condição de receber isto", o mesmo da escrita sem empresa
 * ativa. E o `detalhe` diz os dois números, porque "saldo insuficiente" sem
 * dizer quanto há obriga o operador a sair da tela para descobrir.
 */
export async function abaterCredito(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeLancamento,
): Promise<LancamentoDeCredito> {
  if (pedido.valorCents <= 0n) {
    throw conflito('Abatimento precisa de valor maior que zero.')
  }

  await travarConta(banco, empresa, pedido.clienteId)

  const saldo = await saldoDeCredito(banco, pedido.clienteId)
  if (saldo < pedido.valorCents) {
    throw conflito(
      `Crédito insuficiente: saldo de ${saldo} centavos, abatimento de ${pedido.valorCents} centavos.`,
    )
  }

  return await inserir(banco, empresa, pedido, 'debit')
}

/**
 * O `INSERT`, num lugar só.
 *
 * As duas funções públicas diferem em `entry_type` e em travar ou não; o resto é
 * idêntico, e escrever o `INSERT` duas vezes é como as duas colunas do vínculo
 * polimórfico se descolam uma da outra.
 *
 * `tenant_id` vai EXPLÍCITO mesmo com o RLS ligado: a política de `WITH CHECK`
 * recusa a linha de outra empresa, mas não PREENCHE a coluna — `INSERT` sem ela
 * violaria o `NOT NULL` antes de a política ser consultada, e o erro falaria de
 * coluna nula em vez de falar de empresa.
 */
async function inserir(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeLancamento,
  entryType: 'credit' | 'debit',
): Promise<LancamentoDeCredito> {
  const sourceId = pedido.origem.tipo === 'manual' ? null : pedido.origem.documento

  const { rows } = await banco.execute<LinhaCrua>(sql`
    INSERT INTO customer_credits
      (tenant_id, customer_id, entry_type, amount_cents, source_type, source_id, notes, created_by)
    VALUES
      (${empresa}, ${pedido.clienteId}, ${entryType}, ${pedido.valorCents.toString()},
       ${pedido.origem.tipo}, ${sourceId}, ${pedido.observacao ?? null}, ${pedido.funcionarioId})
    RETURNING id, entry_type, amount_cents, issued_at
  `)

  const linha = rows[0]
  // O `INSERT ... RETURNING` sem linha de volta com RLS ligado é a política
  // recusando em silêncio: a empresa do GUC não é a do `tenant_id` proposto.
  // Sem esta checagem o erro sairia como `undefined` lido adiante, longe daqui.
  if (linha === undefined)
    throw conflito('O lançamento de crédito foi recusado pela empresa ativa.')

  return {
    id: linha.id,
    entryType: linha.entry_type,
    amountCents: BigInt(linha.amount_cents),
    issuedAt: linha.issued_at,
  }
}

/**
 * O cliente do documento, para quem gera crédito a partir dele.
 *
 * Existe aqui, e não no chamador, porque o `customer_id` do crédito TEM de sair
 * do documento e não do corpo do pedido: crédito lançado para o cliente que o
 * cliente disse ser é crédito que muda de dono por digitação.
 */
export async function clienteDaDevolucao(
  banco: BancoTipado,
  devolucaoId: string,
): Promise<{ clienteId: string; numero: string; criarCredito: boolean; status: string }> {
  const { rows } = await banco.execute<{
    customer_id: string
    number: string
    create_financial_credit: boolean
    status: string
  }>(sql`
    SELECT customer_id, number, create_financial_credit, status
      FROM sales_returns
     WHERE id = ${devolucaoId}
     LIMIT 1
  `)

  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Devolução não encontrada.')
  return {
    clienteId: linha.customer_id,
    numero: linha.number,
    criarCredito: linha.create_financial_credit,
    status: linha.status,
  }
}

/**
 * O ABATE amarrado a uma VENDA — o consumo do crédito, com as duas conferências
 * que `abaterCredito` sozinha não pode fazer.
 *
 * `abaterCredito` conhece cliente e valor. Ela não conhece o PEDIDO, e por isso
 * não sabe recusar as duas coisas que só o pedido revela:
 *
 *   1. **pedido cancelado** — abater crédito contra um documento que declara não
 *      valer é gastar dinheiro do cliente num nada. O lançamento ficaria no razão
 *      append-only, corrigível só por estorno.
 *   2. **pedido de OUTRO cliente** — e esta é a grave. Sem a conferência, o
 *      crédito da dona Maria pagaria a venda do seu João, e o razão registraria
 *      tudo direitinho: valor certo, empresa certa, documento certo, dono errado.
 *      Nada no banco recusa isso — `customer_id` e `source_id` são colunas
 *      independentes, e o vínculo polimórfico não tem FK que as case. Por isso o
 *      cliente sai do PEDIDO e não do argumento: quem passa o cliente escolhe de
 *      quem é o dinheiro.
 *
 * O `cancelled` é o ÚNICO status recusado, de propósito. Pedido `concluded` é o
 * caso normal — abate-se crédito numa venda que está fechando —, e escrever
 * `status !== 'active'` bloquearia justamente ele. Foi o defeito que a `0063`
 * pagou no rebase dela, e ele não se repete aqui.
 *
 * ## A trilha, e o que dela existe hoje
 *
 * Esta função devolve o rastro PRONTO, na forma que `auditar(req, …)` consome.
 * Ela não escreve `audit_log` e não pode: o `INSERT` mora num lugar só
 * (`core/auditoria/registro.ts`), emitido pela borda no `onSend`, DENTRO da
 * transação do request — mutação e rastro são uma escrita só. Módulo que
 * gravasse por fora deixaria rastro fantasma no ROLLBACK, e
 * `tests/arquitetura.test.ts` proíbe até a menção.
 *
 * **O handler que um dia chamar isto tem de emitir DUAS declarações:**
 *
 * ```ts
 * auditar(req)                 // a escrita da venda, derivada do caminho
 * auditar(req, abate.rastro)   // o abate do crédito
 * ```
 *
 * Declarar só o extra faz a linha derivada sumir: `auditar` com argumento
 * descreve UMA escrita, e a da venda passaria a não ter quem a declarasse.
 *
 * **Enquanto não há rota, a trilha efetiva é o próprio razão**, e ela é forte:
 * `customer_credits` tem `GRANT SELECT, INSERT` e mais nada (`0077`), carrega
 * `created_by NOT NULL` e o documento de origem. Quem, quanto, quando e por
 * causa de quê — append-only por privilégio, exatamente como `audit_log`. O
 * contrato não declara crédito (ZERO caminhos casando `credit`), e rota que não
 * está no contrato não existe.
 */
export async function abaterCreditoEmVenda(
  banco: BancoTipado,
  empresa: string,
  pedido: {
    readonly pedidoId: string
    readonly valorCents: bigint
    readonly funcionarioId: string
  },
): Promise<{ lancamento: LancamentoDeCredito; rastro: Rastro }> {
  const { rows } = await banco.execute<{
    customer_id: string
    number: string
    status: string
  }>(sql`
    SELECT customer_id, number, status FROM orders WHERE id = ${pedido.pedidoId} LIMIT 1
  `)

  const venda = rows[0]
  if (venda === undefined) throw naoEncontrado('Pedido não encontrado.')
  if (venda.status === 'cancelled') {
    throw conflito('O pedido está cancelado e não aceita abatimento de crédito.')
  }

  const lancamento = await abaterCredito(banco, empresa, {
    clienteId: venda.customer_id,
    valorCents: pedido.valorCents,
    origem: { tipo: 'sales_order', documento: pedido.pedidoId },
    funcionarioId: pedido.funcionarioId,
    observacao: `Abatimento no pedido ${venda.number}`,
  })

  return {
    lancamento,
    rastro: {
      tabela: 'customer_credits',
      linhaId: lancamento.id,
      // Verbo de DOMÍNIO: o padrão derivado do método seria `create`, e "criou um
      // customer_credits" não é o que aconteceu — o cliente GASTOU crédito.
      acao: 'credit-debit',
      // IDENTIFICADORES, nunca conteúdo de campo: `audit_log` é append-only por
      // `GRANT`, então o que entra ali não sai — nem por pedido de exclusão. O
      // valor entra porque é o objeto da operação; nome de cliente, não.
      detalhe: {
        orderId: pedido.pedidoId,
        customerId: venda.customer_id,
        amountCents: pedido.valorCents.toString(),
      },
    },
  }
}
