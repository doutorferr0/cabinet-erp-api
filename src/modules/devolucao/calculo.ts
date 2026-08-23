/**
 * O dinheiro da devolução — três naturezas, deságio por grupo, e o crédito que
 * tem de fechar com o documento.
 *
 * Isolado das escritas pelo mesmo motivo de `orcamento/calculo.ts`: é aritmética
 * pura, e é a parte em que errar custa dinheiro de verdade. Aqui só entra
 * número.
 *
 * ## O que este arquivo NÃO reimplementa
 *
 * A escala (centavos · milésimos · quatro casas de percentual), o arredondamento
 * meio-para-cima e a soma das linhas vêm de `orcamento/calculo.ts`, importados.
 * Devolução com uma segunda régua de arredondamento seria a mesma peça valendo
 * um centavo diferente na ida e na volta — e o operador que confere os dois
 * papéis é a pessoa que descobre isso, não o teste.
 *
 * ## As TRÊS naturezas, que são a forma do legado
 *
 * `Devolucao` guarda subtotal, acréscimo, desconto e total TRÊS vezes: geral,
 * produto (`…Prod`) e serviço (`…Serv`). Serviço devolvido não é item de outro
 * tipo na mesma grade: é uma metade própria do documento, com rodapé próprio.
 * A conta é, nesta ordem:
 *
 *   1. linha a linha, com o desconto DA linha (`product`) — a linha é o que o
 *      cliente vê, então é ela que fecha com a soma;
 *   2. por natureza: acréscimo e desconto do rodapé sobre o subtotal dela;
 *   3. no geral: o subtotal é a soma das duas naturezas, e sobre ele incide o
 *      acréscimo/desconto geral e, por último, o DESÁGIO.
 *
 * ## Por que o deságio é o último, e por que ele é por GRUPO
 *
 * `DevolucaoDesagio` tem 3.874 linhas para 3.810 documentos: o deságio real não
 * é um percentual no rodapé, é uma linha POR GRUPO DE PRODUTO — a loja aceita a
 * volta do luminário com 10% de deságio e a do fio com nenhum. Ele entra depois
 * do rodapé porque é o abatimento da VOLTA, não do preço: o cliente devolveu
 * mil reais em peça e a loja credita novecentos.
 *
 * ## O crédito é RATEIO, e essa é a divergência declarada
 *
 * `DevPro_ValorCredito` é por item no legado, e o legado não diz como chega
 * nele. Aqui o crédito de cada linha é o TOTAL DO DOCUMENTO rateado pelas
 * linhas, por maior resto. Duas consequências, e as duas são o motivo da
 * escolha:
 *
 *   - **a soma dos créditos é EXATAMENTE o total do documento**, sempre, e isso
 *     é testável numa linha. Crédito calculado por linha "do jeito que parece
 *     certo" fecha com o documento em quase todo caso, e erra um centavo
 *     naquele em que o rodapé teve acréscimo — que é o caso que ninguém tenta;
 *   - o rateio não precisa saber se o deságio veio por grupo ou em valor
 *     fechado. Uma regra, não duas.
 */

import { calcularTotais, DESCONTO_TOTAL, type ItemParaCalculo } from '../orcamento/calculo.ts'

/** O acréscimo e o desconto de UMA natureza, na escala de quatro casas. */
export type RodapeDaNatureza = {
  readonly acrescimoPercent: bigint
  readonly descontoPercent: bigint
}

export const RODAPE_ZERADO: RodapeDaNatureza = {
  acrescimoPercent: 0n,
  descontoPercent: 0n,
}

/**
 * O deságio, nas duas formas que o legado aceita.
 *
 * `porGrupo` é a forma medida e a que a tela usa; `valorCents` é o campo
 * `Dev_ValorDesagio` do cabeçalho, para o acerto fechado que não se explica por
 * grupo. **Não há terceira forma, e não há as duas ao mesmo tempo** — o par
 * `rebate_cents`/`rebate_mode` da `0063` guarda o resultado, e o `CHECK` de lá
 * recusa valor sem modo.
 */
export type DesagioDaDevolucao =
  | { readonly modo: 'percent'; readonly porGrupo: ReadonlyMap<string, bigint> }
  | { readonly modo: 'amount'; readonly valorCents: bigint }

/** Uma linha entrando na conta. O grupo só importa para o deságio. */
export type LinhaParaCalculo = ItemParaCalculo & {
  readonly grupo: string | null
}

export type TotaisDaNatureza = {
  readonly subtotalCents: bigint
  readonly acrescimoCents: bigint
  readonly descontoCents: bigint
  readonly totalCents: bigint
}

export type DesagioDeGrupo = {
  readonly grupo: string
  readonly percent: bigint
  readonly baseCents: bigint
  readonly valorCents: bigint
}

export type TotaisDaDevolucao = {
  readonly linhasDeProdutoCents: readonly bigint[]
  readonly linhasDeServicoCents: readonly bigint[]
  readonly produto: TotaisDaNatureza
  readonly servico: TotaisDaNatureza
  readonly geral: TotaisDaNatureza
  readonly desagioCents: bigint
  readonly desagiosPorGrupo: readonly DesagioDeGrupo[]
  /** O crédito de cada linha de produto, na ordem em que entraram. */
  readonly creditosDeProdutoCents: readonly bigint[]
  readonly creditosDeServicoCents: readonly bigint[]
}

export type PedidoDeCalculo = {
  readonly produtos: readonly LinhaParaCalculo[]
  readonly servicos: readonly LinhaParaCalculo[]
  readonly rodapeDeProduto: RodapeDaNatureza
  readonly rodapeDeServico: RodapeDaNatureza
  readonly rodapeGeral: RodapeDaNatureza
  readonly desagio: DesagioDaDevolucao | null
}

/**
 * Os totais do documento inteiro.
 *
 * **Pode devolver `geral.totalCents` NEGATIVO**, e de propósito: deságio em
 * valor fechado maior que o documento é entrada do operador, não invariante de
 * aritmética. Quem recusa é `registrarDevolucao`, com 409 e frase — o `CHECK`
 * da `0063` recusaria também, mas com uma mensagem que ninguém sabe ler.
 */
export function calcularDevolucao(pedido: PedidoDeCalculo): TotaisDaDevolucao {
  const linhasDeProdutoCents = calcularTotais(pedido.produtos, 'product', 0n).itensCents
  const linhasDeServicoCents = calcularTotais(pedido.servicos, 'product', 0n).itensCents

  const produto = aplicarRodape(soma(linhasDeProdutoCents), pedido.rodapeDeProduto)
  const servico = aplicarRodape(soma(linhasDeServicoCents), pedido.rodapeDeServico)

  const subtotalGeral = produto.totalCents + servico.totalCents
  const geralAntesDoDesagio = aplicarRodape(subtotalGeral, pedido.rodapeGeral)

  const desagiosPorGrupo = desagiarPorGrupo(pedido.produtos, linhasDeProdutoCents, pedido.desagio)
  const desagioCents =
    pedido.desagio === null
      ? 0n
      : pedido.desagio.modo === 'amount'
        ? pedido.desagio.valorCents
        : soma(desagiosPorGrupo.map((d) => d.valorCents))

  const geral: TotaisDaNatureza = {
    ...geralAntesDoDesagio,
    totalCents: geralAntesDoDesagio.totalCents - desagioCents,
  }

  // O crédito sai do total FINAL, rateado por todas as linhas das duas
  // naturezas de uma vez: fatiar produto e serviço em dois rateios faria cada
  // um fechar consigo mesmo e a soma dos dois errar o documento por um centavo.
  const pesos = [...linhasDeProdutoCents, ...linhasDeServicoCents]
  const creditos = ratearPorMaiorResto(maiorQueZero(geral.totalCents), pesos)

  return {
    linhasDeProdutoCents,
    linhasDeServicoCents,
    produto,
    servico,
    geral,
    desagioCents,
    desagiosPorGrupo,
    creditosDeProdutoCents: creditos.slice(0, linhasDeProdutoCents.length),
    creditosDeServicoCents: creditos.slice(linhasDeProdutoCents.length),
  }
}

/**
 * Acréscimo e desconto do rodapé sobre um subtotal.
 *
 * Os dois incidem sobre o SUBTOTAL, não em cascata: 10% de acréscimo e 10% de
 * desconto devolvem o subtotal, que é o que o operador espera ao digitar os dois
 * e o que o legado faz (`Dev_Acrescimo` e `Dev_Desconto` são colunas irmãs, não
 * encadeadas).
 */
function aplicarRodape(subtotalCents: bigint, rodape: RodapeDaNatureza): TotaisDaNatureza {
  const acrescimoCents = percentualDe(subtotalCents, rodape.acrescimoPercent)
  const descontoCents = percentualDe(subtotalCents, rodape.descontoPercent)
  return {
    subtotalCents,
    acrescimoCents,
    descontoCents,
    totalCents: subtotalCents + acrescimoCents - descontoCents,
  }
}

/**
 * O deságio de cada grupo, e a BASE dele — que é a soma das linhas daquele
 * grupo, calculada aqui e nunca recebida do cliente. Base vinda de fora é o
 * cliente dizendo sobre quanto quer o abatimento.
 *
 * Linha sem grupo não entra em deságio nenhum: no legado o deságio pende de
 * `GrupoProduto_Codigo`, e linha digitada à mão não tem grupo.
 */
function desagiarPorGrupo(
  produtos: readonly LinhaParaCalculo[],
  linhasCents: readonly bigint[],
  desagio: DesagioDaDevolucao | null,
): DesagioDeGrupo[] {
  if (desagio === null || desagio.modo !== 'percent') return []

  const bases = new Map<string, bigint>()
  produtos.forEach((linha, i) => {
    if (linha.grupo === null) return
    bases.set(linha.grupo, (bases.get(linha.grupo) ?? 0n) + (linhasCents[i] as bigint))
  })

  const saida: DesagioDeGrupo[] = []
  for (const [grupo, percent] of desagio.porGrupo) {
    const baseCents = bases.get(grupo) ?? 0n
    saida.push({ grupo, percent, baseCents, valorCents: percentualDe(baseCents, percent) })
  }
  return saida
}

/**
 * Rateio de um total inteiro por pesos inteiros, **por maior resto**.
 *
 * A soma da saída é EXATAMENTE o total — é essa a razão de existir. Dividir e
 * arredondar cada parcela por conta própria erra o total por até uma unidade por
 * linha, e o erro só aparece na conferência do cliente.
 *
 * Empate no resto vai para a linha de MENOR índice: alguma regra tem de decidir,
 * e a que depende da ordem de entrada é a única que dá o mesmo resultado toda
 * vez que a conta for refeita.
 */
export function ratearPorMaiorResto(total: bigint, pesos: readonly bigint[]): bigint[] {
  const somaDosPesos = soma(pesos)
  if (somaDosPesos <= 0n) return pesos.map(() => 0n)

  const parcelas = pesos.map((peso) => (total * peso) / somaDosPesos)
  const restos = pesos.map((peso, i) => ({ i, resto: (total * peso) % somaDosPesos }))
  restos.sort((a, b) => (b.resto === a.resto ? a.i - b.i : b.resto > a.resto ? 1 : -1))

  let sobra = total - soma(parcelas)
  for (const { i } of restos) {
    if (sobra <= 0n) break
    parcelas[i] = (parcelas[i] as bigint) + 1n
    sobra -= 1n
  }
  return parcelas
}

/** `valor * percent`, na escala de quatro casas, arredondando meio-para-cima. */
function percentualDe(valorCents: bigint, percent: bigint): bigint {
  if (percent === 0n) return 0n
  return (valorCents * percent + DESCONTO_TOTAL / 2n) / DESCONTO_TOTAL
}

function soma(valores: readonly bigint[]): bigint {
  return valores.reduce((a, b) => a + b, 0n)
}

function maiorQueZero(valor: bigint): bigint {
  return valor > 0n ? valor : 0n
}
