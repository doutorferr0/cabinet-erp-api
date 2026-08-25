/**
 * A ORDEM DE COMPRA — o compromisso com UM fornecedor.
 *
 * Este arquivo é a escrita da ordem: resolver as linhas de pedido que ela leva,
 * recusar o que não pode existir, calcular o dinheiro e gravar. A leitura mora em
 * `consulta.ts`; a aritmética do faturamento mínimo, em `faturamento-minimo.ts`,
 * que é módulo PURO e não sabe que existe banco.
 *
 * ## As três recusas, e por que TODAS são 409
 *
 * O contrato as nomeia e explica uma a uma. O que elas têm em comum é o que
 * decide o código: **o corpo pode estar perfeitamente bem formado nas três**, e o
 * que está errado é o estado do mundo — o fornecedor da linha de origem, a ordem
 * que outro comprador montou primeiro, o mínimo que o fornecedor cadastrou. Nada
 * disso o cliente tinha como validar sozinho, e é essa a régua entre 400 e 409
 * neste servidor.
 *
 * ## A ordem em que elas são conferidas importa
 *
 * Fornecedor divergente vem antes de item já em ordem, que vem antes do
 * faturamento mínimo. Não é estética: a conta do mínimo depende dos MÍNIMOS DO
 * FORNECEDOR, e "o fornecedor" da ordem só é uma coisa depois que a primeira
 * recusa passou. Conferir o mínimo primeiro mediria uma ordem com duas
 * identidades e recusaria — ou aprovaria — pelo motivo errado.
 */

import type { PoolClient } from 'pg'
import { conflito, pedidoInvalido, TIPO } from '../../core/http/problema.ts'
import { dividirArredondando, milesimosDaQuantidade } from '../orcamento/calculo.ts'
import {
  comDesconto,
  faltasDeFaturamentoMinimo,
  frasePorFaltar,
  type MinimosDoFornecedor,
} from './faturamento-minimo.ts'

/** Uma linha da ordem como o contrato a recebe — o resto vem do pedido de origem. */
export type ItemDaOrdemNoCorpo = {
  lineNumber: number
  sourceRequestId: string
  sourceLineNumber: number
  quantity: number
  unitCostCents: number
  productGroupId?: string | null
}

export type OrdemNoCorpo = {
  supplierId: string
  buyingTenantId: string
  orderedAt: string
  expectedAt?: string | null
  carrierId?: string | null
  paymentTermId?: string | null
  discountPercent: number
  surchargeCents: number
  items: ItemDaOrdemNoCorpo[]
  notes?: string | null
}

/** Uma linha pronta para gravar: o corpo mais o que veio do pedido de origem. */
export type LinhaResolvida = {
  lineNumber: number
  sourceRequestId: string
  sourceLineNumber: number
  variantId: string | null
  description: string
  finish: string | null
  size: string | null
  unit: string | null
  quantity: number
  unitCostCents: number
  totalCents: number
  destination: string
  productGroupId: string | null
}

export type OrdemConferida = {
  linhas: LinhaResolvida[]
  subtotalCents: number
  totalCents: number
  /** O mínimo do fornecedor ECOADO — cópia do cadastro no instante da emissão. */
  minimumBillingCents: number | null
}

type LinhaDeOrigem = {
  purchase_request_id: string
  line_number: number
  variant_id: string | null
  description: string
  finish: string | null
  size: string | null
  unit: string | null
  quantity: string
  destination: string
  supplier_id: string
  ja_em_ordem: string | null
}

/**
 * Confere a ordem inteira e devolve o que gravar.
 *
 * `ordemAtual` é o id da ordem sendo EDITADA, ou `undefined` na criação. Ele
 * existe por um caso só, e é o caso que faz o PUT funcionar: as linhas que a
 * PRÓPRIA ordem já leva não contam como "já em ordem". Sem isso, editar uma ordem
 * para trocar o custo de uma linha seria recusado por si mesma.
 */
export async function conferirOrdem(
  cliente: PoolClient,
  corpo: OrdemNoCorpo,
  ordemAtual: string | undefined,
): Promise<OrdemConferida> {
  if (corpo.items.length === 0) {
    throw pedidoInvalido('A ordem precisa de ao menos uma linha.', TIPO.camposInvalidos)
  }

  const origens = await lerOrigens(cliente, corpo.items, ordemAtual)

  const linhas: LinhaResolvida[] = []
  const vistos = new Set<number>()

  for (const item of corpo.items) {
    if (vistos.has(item.lineNumber)) {
      throw pedidoInvalido(
        `A linha ${item.lineNumber} aparece duas vezes na ordem.`,
        TIPO.camposInvalidos,
      )
    }
    vistos.add(item.lineNumber)

    const chave = `${item.sourceRequestId}#${item.sourceLineNumber}`
    const origem = origens.get(chave)
    // Origem que não existe é 404 do documento de origem, não 409 de estado — mas
    // o contrato não publica 404 nesta operação, e um id de pedido inventado é
    // corpo malformado. 400, com a frase dizendo qual par não existe.
    if (origem === undefined) {
      throw pedidoInvalido(
        `O pedido ${item.sourceRequestId} não tem a linha ${item.sourceLineNumber}.`,
        TIPO.camposInvalidos,
      )
    }

    // **1. Fornecedor divergente.** A ordem é de UM fornecedor por definição, e
    // quem manda é a LINHA de origem — o `supplierId` do corpo é afirmação do
    // cliente sobre um dado que mora no documento de origem.
    if (origem.supplier_id !== corpo.supplierId) {
      throw conflito(
        `A linha ${item.sourceLineNumber} do pedido ${origem.purchase_request_id} é de outro fornecedor.`,
        TIPO.fornecedorDivergente,
      )
    }

    // **2. Item já em ordem.** É a corrida entre dois compradores montando ordem
    // ao mesmo tempo. A leitura acontece na transação do request, e o índice
    // único parcial da `0057` fecha a janela que sobra: quem perder a corrida
    // depois desta linha esbarra nele, e não grava duas vezes.
    if (origem.ja_em_ordem !== null) {
      throw conflito(
        `A linha ${item.sourceLineNumber} do pedido ${origem.purchase_request_id} já está na ordem ${origem.ja_em_ordem}.`,
        TIPO.itemJaEmOrdem,
      )
    }

    // A quantidade da ordem PODE ser menor que a do pedido — o fornecedor atende
    // parcialmente (contrato). Maior não: comprometer com o fornecedor mais do
    // que alguém pediu é decisão que nenhuma tela deste módulo toma.
    const pedida = Number(origem.quantity)
    if (item.quantity > pedida) {
      throw pedidoInvalido(
        `A linha ${item.sourceLineNumber} do pedido ${origem.purchase_request_id} pede ${pedida}; a ordem quer ${item.quantity}.`,
        TIPO.camposInvalidos,
      )
    }

    linhas.push({
      lineNumber: item.lineNumber,
      sourceRequestId: item.sourceRequestId,
      sourceLineNumber: item.sourceLineNumber,
      // **Os campos do produto são COPIADOS da linha de origem, não do corpo.**
      // O contrato não os publica em `PurchaseOrderItemWriteRequest`, e é
      // decisão: a descrição congelada na ordem tem de ser a que o comprador
      // pediu, não uma que a tela pudesse reescrever no caminho.
      variantId: origem.variant_id,
      description: origem.description,
      finish: origem.finish,
      size: origem.size,
      unit: origem.unit,
      quantity: item.quantity,
      unitCostCents: item.unitCostCents,
      totalCents: totalDaLinha(item.quantity, item.unitCostCents),
      destination: origem.destination,
      productGroupId: item.productGroupId ?? null,
    })
  }

  const minimos = await lerMinimos(cliente, corpo.supplierId)

  // **3. Faturamento mínimo.** Última das três, e a única cuja conta mora num
  // módulo puro: é a que tem aritmética de dinheiro e três caminhos (geral, por
  // grupo, e a combinação), e escrita dentro do handler só seria exercitável
  // subindo Postgres e falando HTTP.
  const faltas = faltasDeFaturamentoMinimo(
    linhas.map((l) => ({ totalCents: l.totalCents, productGroupId: l.productGroupId })),
    corpo.discountPercent,
    minimos,
  )
  if (faltas.length > 0) {
    const nomes = await nomesDosGrupos(
      cliente,
      faltas.map((f) => f.productGroupId).filter((id): id is string => id !== null),
    )
    throw conflito(
      `A ordem não atinge o faturamento mínimo do fornecedor: ${frasePorFaltar(
        faltas,
        (id) => nomes.get(id) ?? id,
      )}.`,
      TIPO.faturamentoMinimoNaoAtingido,
    )
  }

  // **O total usa a MESMA conta do validador do mínimo**, linha a linha — é o que
  // `comDesconto` existe para garantir. Somar e depois descontar dá um centavo
  // diferente em algumas ordens, e as duas contas conviveriam no mesmo sistema.
  //
  // O ACRÉSCIMO entra no total e NÃO entrou na conta do mínimo, e a assimetria é
  // deliberada: frete não é mercadoria, mas o fornecedor cobra por ele.
  const subtotalCents = linhas.reduce((soma, l) => soma + l.totalCents, 0)
  const comDescontoCents = linhas.reduce(
    (soma, l) => soma + comDesconto(l.totalCents, corpo.discountPercent),
    0,
  )

  return {
    linhas,
    subtotalCents,
    totalCents: comDescontoCents + corpo.surchargeCents,
    minimumBillingCents: minimos.geralCents,
  }
}

/**
 * `quantity × unitCostCents`, arredondado UMA vez.
 *
 * Em `bigint` e por milésimos, como todo o resto do projeto: a quantidade tem
 * três casas e o preço é inteiro, então o produto em `number` passaria do inteiro
 * seguro do JavaScript numa ordem grande e arredondaria em silêncio.
 */
function totalDaLinha(quantidade: number, unitarioCents: number): number {
  const milesimos = milesimosDaQuantidade(quantidade)
  if (milesimos === null) {
    throw pedidoInvalido(
      `A quantidade ${quantidade} tem casa além da terceira.`,
      TIPO.camposInvalidos,
    )
  }
  return Number(dividirArredondando(milesimos * BigInt(unitarioCents), 1000n))
}

/**
 * As linhas de pedido que a ordem quer levar, com o número da ordem que já as
 * levou — quando há.
 *
 * Uma consulta só para todos os pares: N consultas numa ordem de 40 linhas é
 * exatamente o que faz a tela de montar ordem parecer travada. O par viaja como
 * duas listas paralelas e é recomposto por `unnest`, que é como se liga uma
 * chave composta a um `IN` sem interpolar nada.
 */
async function lerOrigens(
  cliente: PoolClient,
  itens: readonly ItemDaOrdemNoCorpo[],
  ordemAtual: string | undefined,
): Promise<Map<string, LinhaDeOrigem>> {
  const pedidos = itens.map((i) => i.sourceRequestId)
  const linhas = itens.map((i) => i.sourceLineNumber)
  const { rows } = await cliente.query<LinhaDeOrigem>(
    `SELECT i.purchase_request_id, i.line_number, i.variant_id, i.description,
            i.finish, i.size, i.unit, i.quantity, i.destination, i.supplier_id,
            (SELECT o.number
               FROM purchase_order_items oi
               JOIN purchase_orders o
                     ON o.tenant_id = oi.tenant_id AND o.id = oi.purchase_order_id
              WHERE oi.source_request_id = i.purchase_request_id
                AND oi.source_line_number = i.line_number
                AND oi.released_at IS NULL
                -- A própria ordem não conta contra si mesma no PUT.
                AND ($3::uuid IS NULL OR oi.purchase_order_id <> $3::uuid)
              LIMIT 1) AS ja_em_ordem
       FROM purchase_request_items i
       JOIN unnest($1::uuid[], $2::int[]) AS pedido(id, linha)
              ON pedido.id = i.purchase_request_id AND pedido.linha = i.line_number`,
    [pedidos, linhas, ordemAtual ?? null],
  )
  return new Map(rows.map((r) => [`${r.purchase_request_id}#${r.line_number}`, r]))
}

/**
 * O que o cadastro do fornecedor diz sobre mínimos.
 *
 * `partners` e `partner_group_minimum` são da ORGANIZAÇÃO — sem `tenant_id`, sem
 * RLS. É de propósito: a negociação com o fornecedor é uma só para o grupo, e o
 * mínimo que ele exige não muda porque quem comprou foi outra empresa da casa.
 */
async function lerMinimos(cliente: PoolClient, fornecedor: string): Promise<MinimosDoFornecedor> {
  const { rows: geral } = await cliente.query<{ minimum_billing_cents: string | null }>(
    'SELECT minimum_billing_cents FROM partners WHERE id = $1',
    [fornecedor],
  )
  const { rows: grupos } = await cliente.query<{
    product_group_id: string
    minimum_billing_cents: string
  }>(
    'SELECT product_group_id, minimum_billing_cents FROM partner_group_minimum WHERE partner_id = $1',
    [fornecedor],
  )
  const bruto = geral[0]?.minimum_billing_cents ?? null
  return {
    geralCents: bruto === null ? null : Number(bruto),
    porGrupoCents: new Map(
      grupos.map((g) => [g.product_group_id, Number(g.minimum_billing_cents)]),
    ),
  }
}

async function nomesDosGrupos(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map()
  const { rows } = await cliente.query<{ id: string; name: string }>(
    'SELECT id, name FROM catalog_lookups WHERE id = ANY($1)',
    [ids],
  )
  return new Map(rows.map((r) => [r.id, r.name]))
}

/**
 * A EMPRESA COMPRADORA vigente do fornecedor, para a criação sugerir a certa.
 *
 * `valid_to IS NULL` é a linha vigente — o índice único parcial da `0037`
 * garante que há no máximo uma. `undefined` quando o fornecedor não tem nenhuma
 * declarada, e aí o corpo manda: `buyingTenantId` é `required` no contrato, e a
 * ausência de cadastro não pode virar recusa de comprar.
 */
export async function empresaCompradoraVigente(
  cliente: PoolClient,
  fornecedor: string,
): Promise<string | undefined> {
  const { rows } = await cliente.query<{ buying_tenant_id: string }>(
    `SELECT buying_tenant_id FROM partner_buying_company
      WHERE partner_id = $1 AND valid_to IS NULL`,
    [fornecedor],
  )
  return rows[0]?.buying_tenant_id
}

export async function gravarItensDaOrdem(
  cliente: PoolClient,
  empresa: string,
  ordemId: string,
  linhas: readonly LinhaResolvida[],
): Promise<void> {
  for (const l of linhas) {
    await cliente.query(
      `INSERT INTO purchase_order_items
         (tenant_id, purchase_order_id, line_number, source_request_id, source_line_number,
          variant_id, description, finish, size, unit, quantity,
          unit_cost_cents, total_cents, destination, product_group_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        empresa,
        ordemId,
        l.lineNumber,
        l.sourceRequestId,
        l.sourceLineNumber,
        l.variantId,
        l.description,
        l.finish,
        l.size,
        l.unit,
        l.quantity,
        l.unitCostCents,
        l.totalCents,
        l.destination,
        l.productGroupId,
      ],
    )
  }
}
