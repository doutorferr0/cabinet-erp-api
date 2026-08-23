/**
 * Gravar a devolução — o documento que desfaz o que a venda fez.
 *
 * **Sem rota, e é a REGRA DA FASE, não esquecimento.** O contrato não declara
 * devolução (ZERO caminhos `return|refund|credit`, medido na api#116), e rota
 * que não está nele não existe. O que entra por baixo é o schema (`0063`), o
 * isolamento e a REGRA — que é o que leva meses para reencontrar quando se
 * descobre errada, ao contrário do handler, que é uma tarde.
 *
 * ## As quatro recusas que moram aqui, e por que não no banco
 *
 *   1. **devolver mais do que foi vendido.** O banco não sabe: a conta é a
 *      quantidade da linha do pedido MENOS o que devoluções anteriores já
 *      levaram, e `CHECK` não faz agregação. `ck_sales_return_items_quantidade_original`
 *      pega só o caso grosseiro (esta linha sozinha maior que a original).
 *   2. **devolver de venda cancelada.** Um `CHECK` não enxerga a outra tabela, e
 *      um TRIGGER que enxergasse decidiria no momento errado — o pedido pode
 *      cancelar depois.
 *   3. **deságio maior que o documento.** O `CHECK` de total não-negativo
 *      recusaria também, com uma mensagem que ninguém sabe ler; aqui a recusa
 *      diz o número.
 *   4. **desconto de linha no modo `general`.** Mesma regra do orçamento, e pelo
 *      mesmo motivo: descontar nos dois lugares é desconto composto, e 10% de
 *      item com 10% de documento dá 19%, que ninguém explica ao cliente.
 *
 * ## O que este módulo NÃO decide
 *
 * **O estado do pedido.** `orders.status` ganhou `concluded` na `0060`
 * (api#145), e devolver NÃO o reescreve: devolução parcial não reabre uma venda
 * entregue, e devolução total não a cancela — cancelar é outra operação, com
 * motivo próprio. Devolução aqui APONTA para o pedido. Ver o cabeçalho da
 * `0063`.
 *
 * **O crédito do cliente.** O que se grava é quanto cada linha gerou
 * (`credit_cents`) e se o operador mandou virar crédito financeiro
 * (`create_financial_credit`). O razão e o consumo são do Financeiro (G6) —
 * saldo que nasce em dois trilhos é saldo que diverge.
 *
 * **A entrada no estoque.** Ela é passo PRÓPRIO e posterior: enquanto o carimbo
 * do item é nulo, a peça voltou no papel e não na prateleira. Ver `entrada.ts`.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado, pedidoInvalido } from '../../core/http/problema.ts'
import { milesimosDaQuantidade } from '../orcamento/calculo.ts'
import {
  calcularDevolucao,
  type DesagioDaDevolucao,
  type LinhaParaCalculo,
  RODAPE_ZERADO,
  type RodapeDaNatureza,
  type TotaisDaDevolucao,
} from './calculo.ts'

export type ModoDeDesconto = 'product' | 'general'

export type LinhaDeProduto = {
  readonly variantId?: string | null
  /** A linha do PEDIDO que está voltando. Nula na devolução sem venda de origem. */
  readonly orderLineNumber?: number | null
  readonly description: string
  readonly finish?: string | null
  readonly size?: string | null
  readonly unit?: string | null
  readonly quantity: number
  readonly unitPriceCents: number
  readonly discountPercent?: number
  readonly reasonId?: string | null
  /** Grupo de produto — o que o deságio recorta. Texto, como em `order_items`. */
  readonly productGroup?: string | null
}

export type LinhaDeServico = {
  readonly serviceId?: string | null
  readonly description: string
  readonly unit?: string | null
  readonly quantity: number
  readonly unitPriceCents: number
  readonly discountPercent?: number
  readonly reasonId?: string | null
}

export type RodapeEmNumero = {
  readonly acrescimoPercent?: number
  readonly descontoPercent?: number
}

export type PedidoDeDevolucao = {
  readonly orderId?: string | null
  readonly customerId: string
  readonly customerName: string
  readonly description?: string | null
  readonly notes?: string | null
  readonly discountMode?: ModoDeDesconto
  readonly createFinancialCredit?: boolean
  readonly rodapeDeProduto?: RodapeEmNumero
  readonly rodapeDeServico?: RodapeEmNumero
  readonly rodapeGeral?: RodapeEmNumero
  readonly desagio?:
    | { readonly modo: 'percent'; readonly porGrupo: Readonly<Record<string, number>> }
    | { readonly modo: 'amount'; readonly valorCents: number }
    | null
  readonly itens: readonly LinhaDeProduto[]
  readonly servicos?: readonly LinhaDeServico[]
}

export type DevolucaoGravada = {
  readonly id: string
  readonly number: string
  readonly totais: TotaisDaDevolucao
}

/**
 * Grava o documento inteiro — cabeçalho, as duas grades e o deságio por grupo.
 *
 * **Não abre transação, e é de propósito:** quem chama já está dentro da do
 * request (`comEmpresa`), que é onde o GUC do tenant vive. Abrir outra aqui
 * gravaria fora do recorte e o RLS recusaria tudo — ou, pior, a segunda
 * transação commitaria sozinha e deixaria meia devolução de pé.
 */
export async function registrarDevolucao(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeDevolucao,
): Promise<DevolucaoGravada> {
  if (pedido.itens.length === 0 && (pedido.servicos ?? []).length === 0) {
    throw pedidoInvalido('Devolução sem nenhuma linha.')
  }

  const modo = pedido.discountMode ?? 'product'
  const servicos = pedido.servicos ?? []
  const produtos = pedido.itens

  // O modo `general` recusa desconto de LINHA em vez de ignorá-lo — ignorar
  // devolveria 200 sobre um documento que não é o que foi pedido.
  if (modo === 'general') {
    const temDescontoDeLinha = [...produtos, ...servicos].some(
      (linha) => (linha.discountPercent ?? 0) > 0,
    )
    if (temDescontoDeLinha) {
      throw pedidoInvalido('No modo de desconto geral a linha não leva desconto próprio.')
    }
  }

  const produtosParaCalculo = produtos.map((linha, i) => paraCalculo(linha, i, 'item'))
  const servicosParaCalculo = servicos.map((linha, i) => paraCalculo(linha, i, 'serviço'))

  const origem = await conferirPedidoDeOrigem(banco, pedido.orderId ?? null)
  const originais = await conferirQuantidades(banco, pedido.orderId ?? null, produtos)

  const totais = calcularDevolucao({
    produtos: produtosParaCalculo,
    servicos: servicosParaCalculo,
    rodapeDeProduto: emEscala(pedido.rodapeDeProduto),
    rodapeDeServico: emEscala(pedido.rodapeDeServico),
    rodapeGeral: emEscala(pedido.rodapeGeral),
    desagio: desagioEmEscala(pedido.desagio ?? null),
  })

  if (totais.geral.totalCents < 0n) {
    throw conflito(
      `O deságio (${totais.desagioCents} centavos) é maior que o documento ` +
        `(${totais.geral.subtotalCents + totais.geral.acrescimoCents - totais.geral.descontoCents} centavos).`,
    )
  }

  const cabecalho = await banco
    .insert(esquema.sales_returns)
    .values({
      tenant_id: empresa,
      order_id: origem,
      customer_id: pedido.customerId,
      customer_name: pedido.customerName,
      description: pedido.description ?? null,
      notes: pedido.notes ?? null,
      discount_mode: modo,
      create_financial_credit: pedido.createFinancialCredit ?? false,
      subtotal_cents: Number(totais.geral.subtotalCents),
      surcharge_percent: Number(emEscala(pedido.rodapeGeral).acrescimoPercent),
      surcharge_cents: Number(totais.geral.acrescimoCents),
      discount_percent: Number(emEscala(pedido.rodapeGeral).descontoPercent),
      discount_cents: Number(totais.geral.descontoCents),
      total_cents: Number(totais.geral.totalCents),
      product_subtotal_cents: Number(totais.produto.subtotalCents),
      product_surcharge_percent: Number(emEscala(pedido.rodapeDeProduto).acrescimoPercent),
      product_surcharge_cents: Number(totais.produto.acrescimoCents),
      product_discount_percent: Number(emEscala(pedido.rodapeDeProduto).descontoPercent),
      product_discount_cents: Number(totais.produto.descontoCents),
      product_total_cents: Number(totais.produto.totalCents),
      service_subtotal_cents: Number(totais.servico.subtotalCents),
      service_surcharge_percent: Number(emEscala(pedido.rodapeDeServico).acrescimoPercent),
      service_surcharge_cents: Number(totais.servico.acrescimoCents),
      service_discount_percent: Number(emEscala(pedido.rodapeDeServico).descontoPercent),
      service_discount_cents: Number(totais.servico.descontoCents),
      service_total_cents: Number(totais.servico.totalCents),
      rebate_cents: Number(totais.desagioCents),
      // O par do `CHECK`: modo só existe quando há valor. Deságio de zero é
      // deságio que não houve, e gravar o modo dele deixaria a tela desenhar um
      // abatimento vazio.
      rebate_mode: totais.desagioCents > 0n ? (pedido.desagio?.modo ?? null) : null,
    })
    .returning({ id: esquema.sales_returns.id, number: esquema.sales_returns.number })

  const gravado = cabecalho[0]
  if (gravado === undefined) throw new Error('INSERT da devolução não devolveu linha')

  if (produtos.length > 0) {
    await banco.insert(esquema.sales_return_items).values(
      produtos.map((linha, i) => ({
        tenant_id: empresa,
        return_id: gravado.id,
        line_number: i + 1,
        order_line_number: linha.orderLineNumber ?? null,
        variant_id: linha.variantId ?? null,
        description: linha.description,
        finish: linha.finish ?? null,
        size: linha.size ?? null,
        unit: linha.unit ?? null,
        quantity: String(linha.quantity),
        // **A original sai do PEDIDO, nunca do cliente.** Vinda do corpo, seria
        // o cliente afirmando quanto foi vendido — e é justamente contra essa
        // afirmação que a conferência de saldo existe.
        original_quantity: originais.get(linha.orderLineNumber ?? -1) ?? null,
        unit_price_cents: linha.unitPriceCents,
        discount_percent: linha.discountPercent ?? 0,
        total_cents: Number(totais.linhasDeProdutoCents[i] ?? 0n),
        credit_cents: Number(totais.creditosDeProdutoCents[i] ?? 0n),
        reason_id: linha.reasonId ?? null,
      })),
    )
  }

  if (servicos.length > 0) {
    await banco.insert(esquema.sales_return_service_items).values(
      servicos.map((linha, i) => ({
        tenant_id: empresa,
        return_id: gravado.id,
        line_number: i + 1,
        service_id: linha.serviceId ?? null,
        description: linha.description,
        quantity: String(linha.quantity),
        unit: linha.unit ?? null,
        unit_price_cents: linha.unitPriceCents,
        discount_percent: linha.discountPercent ?? 0,
        total_cents: Number(totais.linhasDeServicoCents[i] ?? 0n),
        credit_cents: Number(totais.creditosDeServicoCents[i] ?? 0n),
        reason_id: linha.reasonId ?? null,
      })),
    )
  }

  // Só os grupos que de fato têm base: deságio declarado sobre grupo que não
  // aparece em linha nenhuma gravaria uma linha de zero, e a tela desenharia um
  // abatimento que não existe.
  const desagios = totais.desagiosPorGrupo.filter((d) => d.baseCents > 0n)
  if (desagios.length > 0) {
    await banco.insert(esquema.sales_return_group_rebates).values(
      desagios.map((d) => ({
        tenant_id: empresa,
        return_id: gravado.id,
        product_group: d.grupo,
        rebate_percent: Number(d.percent),
        base_cents: Number(d.baseCents),
        rebate_cents: Number(d.valorCents),
      })),
    )
  }

  return { id: gravado.id, number: String(gravado.number), totais }
}

/**
 * O pedido de origem existe NESTA empresa e não está cancelado.
 *
 * O recorte é do RLS: a consulta não leva `tenant_id`, e pedido de outra empresa
 * simplesmente não aparece — 404, que é a resposta certa também do ponto de
 * vista de quem pergunta (não está lá, para você).
 */
async function conferirPedidoDeOrigem(
  banco: BancoTipado,
  orderId: string | null,
): Promise<string | null> {
  if (orderId === null) return null

  const achado = await banco
    .select({ id: esquema.orders.id, status: esquema.orders.status })
    .from(esquema.orders)
    .where(eq(esquema.orders.id, orderId))
    .limit(1)

  const pedido = achado[0]
  if (pedido === undefined) throw naoEncontrado('Pedido de origem não encontrado.')
  // **Recusa só o CANCELADO, e a diferença é a `0060`.** O vocabulário de
  // `orders.status` passou a ter três palavras (`active`, `concluded`,
  // `cancelled`) quando o ciclo de venda entrou (api#145), e `concluded` é
  // justamente o pedido ENTREGUE — o caso normal de devolução. Escrito como
  // `status !== 'active'`, isto recusaria a devolução de tudo o que a loja
  // efetivamente entregou, com a frase errada.
  //
  // O que continua recusado é a venda cancelada: devolver peça a um documento
  // que não vale faria o crédito sair de uma venda que ninguém deve.
  if (pedido.status === 'cancelled') {
    throw conflito('O pedido de origem está cancelado.')
  }
  return pedido.id
}

/**
 * Quanto de cada linha do pedido ainda pode voltar — e as originais, que só
 * daqui são confiáveis.
 *
 * A soma do que já voltou considera apenas devoluções ATIVAS: cancelar uma
 * devolução tem de LIBERAR a quantidade dela, senão o operador que errou o
 * documento e o refez descobre que a peça "já foi devolvida" para sempre.
 */
async function conferirQuantidades(
  banco: BancoTipado,
  orderId: string | null,
  produtos: readonly LinhaDeProduto[],
): Promise<Map<number, string>> {
  const originais = new Map<number, string>()
  const linhasPedidas = produtos
    .map((linha) => linha.orderLineNumber)
    .filter((n): n is number => typeof n === 'number')

  if (linhasPedidas.length === 0) return originais

  if (orderId === null) {
    throw pedidoInvalido('Linha aponta para o pedido, mas a devolução não tem pedido de origem.')
  }

  const doPedido = await banco
    .select({
      line_number: esquema.order_items.line_number,
      quantity: esquema.order_items.quantity,
    })
    .from(esquema.order_items)
    .where(
      and(
        eq(esquema.order_items.order_id, orderId),
        inArray(esquema.order_items.line_number, linhasPedidas),
      ),
    )

  const vendidas = new Map<number, bigint>()
  for (const linha of doPedido) {
    originais.set(linha.line_number, linha.quantity)
    vendidas.set(linha.line_number, milesimos(linha.quantity))
  }

  for (const numero of linhasPedidas) {
    if (!vendidas.has(numero)) {
      throw naoEncontrado(`A linha ${numero} não existe no pedido de origem.`)
    }
  }

  // O que devoluções ATIVAS anteriores já levaram, por linha do pedido. Uma
  // consulta só: perguntar linha a linha abriria janela entre as respostas.
  const jaDevolvido = await banco.execute<{ order_line_number: number; devolvido: string }>(sql`
    SELECT i.order_line_number, sum(i.quantity) AS devolvido
      FROM sales_return_items i
      JOIN sales_returns d ON d.tenant_id = i.tenant_id AND d.id = i.return_id
     WHERE d.order_id = ${orderId}
       AND d.status = 'active'
       AND i.order_line_number IS NOT NULL
     GROUP BY i.order_line_number
  `)

  const anteriores = new Map<number, bigint>()
  for (const linha of jaDevolvido.rows) {
    anteriores.set(Number(linha.order_line_number), milesimos(linha.devolvido))
  }

  const pedindo = new Map<number, bigint>()
  for (const linha of produtos) {
    if (typeof linha.orderLineNumber !== 'number') continue
    const quantidade = milesimosDaQuantidade(linha.quantity)
    if (quantidade === null) continue
    pedindo.set(linha.orderLineNumber, (pedindo.get(linha.orderLineNumber) ?? 0n) + quantidade)
  }

  for (const [numero, querendo] of pedindo) {
    const vendida = vendidas.get(numero) as bigint
    const antes = anteriores.get(numero) ?? 0n
    if (antes + querendo > vendida) {
      throw conflito(
        `A linha ${numero} tem ${emUnidades(vendida)} vendida(s), ` +
          `${emUnidades(antes)} já devolvida(s), e a devolução pediria mais ${emUnidades(querendo)}.`,
      )
    }
  }

  return originais
}

function paraCalculo(
  linha: LinhaDeProduto | LinhaDeServico,
  indice: number,
  rotulo: string,
): LinhaParaCalculo {
  const quantidadeMilesimos = milesimosDaQuantidade(linha.quantity)
  if (quantidadeMilesimos === null || quantidadeMilesimos <= 0n) {
    throw pedidoInvalido(
      `Quantidade inválida no ${rotulo} ${indice + 1}: até três casas decimais e maior que zero.`,
    )
  }
  return {
    quantidadeMilesimos,
    precoUnitarioCents: BigInt(linha.unitPriceCents),
    descontoDoItem: BigInt(linha.discountPercent ?? 0),
    grupo: 'productGroup' in linha ? (linha.productGroup ?? null) : null,
  }
}

function emEscala(rodape: RodapeEmNumero | undefined): RodapeDaNatureza {
  if (rodape === undefined) return RODAPE_ZERADO
  return {
    acrescimoPercent: BigInt(rodape.acrescimoPercent ?? 0),
    descontoPercent: BigInt(rodape.descontoPercent ?? 0),
  }
}

function desagioEmEscala(desagio: PedidoDeDevolucao['desagio']): DesagioDaDevolucao | null {
  if (desagio === null || desagio === undefined) return null
  if (desagio.modo === 'amount') {
    return { modo: 'amount', valorCents: BigInt(desagio.valorCents) }
  }
  return {
    modo: 'percent',
    porGrupo: new Map(Object.entries(desagio.porGrupo).map(([g, p]) => [g, BigInt(p)])),
  }
}

/** `numeric(18,3)` chega como texto pelo `pg` — para milésimos inteiros. */
function milesimos(quantidade: string): bigint {
  const [inteira, decimal = ''] = quantidade.split('.')
  return BigInt(inteira as string) * 1000n + BigInt(decimal.padEnd(3, '0').slice(0, 3) || '0')
}

function emUnidades(milesimos: bigint): string {
  return (Number(milesimos) / 1000).toString()
}
