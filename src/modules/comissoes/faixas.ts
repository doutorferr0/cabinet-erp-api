/**
 * A faixa de participação — o motor que a issue #118 mediu e que decide dinheiro.
 *
 * Isolado das consultas de propósito, pelo mesmo motivo de
 * `src/modules/orcamento/calculo.ts`: é a única parte do módulo que é aritmética
 * pura, e é onde errar custa dinheiro de verdade. Aqui não entra `pg`, não entra
 * `FastifyRequest` e não entra nada assíncrono.
 *
 * ## O que uma faixa É, e por que não é um percentual
 *
 * No legado, o percentual da participação por grupo de produto vem sempre em
 * TRIO — percentual · desconto · operador — nas quatro camadas medidas:
 *
 *   `ParametrosRTGrupoProdutos`   padrão da empresa            7 linhas
 *   `IndicacaoGrupProd`           perfil do profissional   7.569 linhas
 *   `VendaIndicacaoGrupProd`      congelado no documento 232.415 linhas
 *   `Reserva_tecnica_GrupoProd`   congelado no lançamento 12.108 linhas
 *
 * 232.415 linhas dão 6,7 por (documento × profissional). Não são "12 grupos": são
 * VÁRIAS FAIXAS por grupo, uma por condição de desconto. A PK das três inclui o
 * próprio percentual, o que só faz sentido se houver mais de uma linha por grupo.
 *
 * **O `operador` compara contra o DESCONTO da venda** (issue #118, §5.1):
 * `sql-por-tela.sql:169` puxa `VendaIndicacaoGrupProd.*` junto com
 * `Venda.Ven_DescontoPorc` na mesma consulta, e o irmão explícito
 * `ComissaoPremiacaoCond.ComPreCond_SimbDesc char(2)` é literalmente um "símbolo"
 * de dois caracteres ao lado de `ComPreCond_Desconto`. Leitura: **quanto mais
 * desconto o vendedor dá, menor a participação do profissional.**
 *
 * Confiança MÉDIA, e está dito na issue: a leitura vem da FORMA (PK, join, coluna
 * irmã), não do dado. O caso real conferido pelo user é o item do DoD que a fecha.
 * Por isso o operador é DADO, não regra em código: se o caso real disser outra
 * coisa, muda linha de tabela — não este arquivo.
 *
 * ## As escalas, que são as mesmas do orçamento
 *
 *   dinheiro    centavos, inteiro
 *   percentual  inteiro com QUATRO casas implícitas: `10000` = 1%, `1000000` = 100%
 *
 * A conta anda em `BigInt` porque o produto intermediário (base em centavos ×
 * percentual em 10⁴) passa de 2^53 muito antes de o VALOR passar — o mesmo
 * raciocínio de `calcularTotais`, e o mesmo modo de falha se ignorado: centavo
 * faltando em documento grande, que ninguém reproduz.
 */

/** 100% na escala de percentual do contrato (4 casas implícitas). */
export const PERCENTUAL_TOTAL = 1_000_000n

/** O vocabulário fechado de `ComPreCond_SimbDesc`, e o `CHECK` da `0044`. */
export const OPERADORES = ['>=', '<=', '>', '<', '='] as const

export type Operador = (typeof OPERADORES)[number]

export type Faixa = {
  /** Grupo de produto, TEXTO — é como ele vive em `order_items.product_group`. */
  productGroup: string
  operador: Operador
  /** O desconto contra o qual `operador` compara, na escala de 4 casas. */
  descontoDaFaixa: number
  /** O que a faixa paga quando casa, na escala de 4 casas. */
  percentual: number
}

export function ehOperador(valor: string): valor is Operador {
  return (OPERADORES as readonly string[]).includes(valor)
}

/**
 * A faixa casa com este desconto?
 *
 * Os dois lados são inteiros da MESMA escala (`order_items.discount_percent` e
 * `commission_tiers.discount_percent`), então a comparação é direta e não há
 * conversão no meio — que é onde o arredondamento entraria sem ninguém pedir.
 */
export function faixaCasa(faixa: Faixa, descontoDaVenda: number): boolean {
  switch (faixa.operador) {
    case '>=':
      return descontoDaVenda >= faixa.descontoDaFaixa
    case '<=':
      return descontoDaVenda <= faixa.descontoDaFaixa
    case '>':
      return descontoDaVenda > faixa.descontoDaFaixa
    case '<':
      return descontoDaVenda < faixa.descontoDaFaixa
    case '=':
      return descontoDaVenda === faixa.descontoDaFaixa
  }
}

/**
 * O percentual que vale para um item: a faixa do grupo dele, ou o geral.
 *
 * **O desempate é a faixa MAIS RESTRITIVA que casa, e a regra é explícita porque
 * o legado não tinha nenhuma.** Lá, duas linhas do mesmo grupo com condições que
 * casam ao mesmo tempo (`<= 10%` e `<= 20%`, com a venda a 5%) deixavam o
 * resultado por conta da ordem em que o banco devolvesse — e a PK incluir o
 * percentual permitia até duas linhas com a MESMA condição e valores diferentes.
 * Aqui:
 *
 *   1. só faixas do grupo do item;
 *   2. entre as que casam, a de MENOR distância até o desconto da venda —
 *      "a faixa desenhada para este desconto", e não a que sobrou;
 *   3. empate na distância (por exemplo `>= 10` e `<= 10` com a venda em 10),
 *      o MENOR percentual. Empate paga o menor: a casa não paga a mais por
 *      cadastro ambíguo, e o cadastro ambíguo aparece no relatório em vez de
 *      escolher sozinho.
 *
 * Sem faixa que case, vale `percentualGeral` — o `Porcentagem` de
 * `VendaIndicacao`. Grupo sem faixa NÃO é participação zero: seria o modo de
 * falha silencioso mais caro possível, o profissional deixando de receber por
 * causa de um grupo novo no catálogo.
 */
export function percentualDoItem(
  faixas: readonly Faixa[],
  productGroup: string | null,
  descontoDaVenda: number,
  percentualGeral: number,
): number {
  if (productGroup === null) return percentualGeral

  const candidatas = faixas.filter(
    (faixa) => faixa.productGroup === productGroup && faixaCasa(faixa, descontoDaVenda),
  )
  if (candidatas.length === 0) return percentualGeral

  let escolhida = candidatas[0] as Faixa
  for (const faixa of candidatas.slice(1)) {
    const distancia = Math.abs(faixa.descontoDaFaixa - descontoDaVenda)
    const melhor = Math.abs(escolhida.descontoDaFaixa - descontoDaVenda)
    if (distancia < melhor || (distancia === melhor && faixa.percentual < escolhida.percentual)) {
      escolhida = faixa
    }
  }
  return escolhida.percentual
}

/**
 * Quanto uma base paga a um percentual, em centavos.
 *
 * **Arredondamento meio-para-cima, por LINHA**, igual ao do orçamento — e pelo
 * mesmo motivo prático: é a linha que o relatório mostra, então é ela que tem de
 * fechar com a soma. Truncar divergiria do `Math.round` do front em um centavo
 * por linha, sem erro nenhum: a tela mostrando um número e o banco outro (a
 * família de defeito da web#295/#297, já paga uma vez neste projeto).
 */
export function valorDaParticipacao(baseCents: bigint, percentual: number): bigint {
  if (baseCents < 0n) throw new RangeError('base negativa não tem leitura em participação')
  const numerador = baseCents * BigInt(percentual)
  return (numerador + PERCENTUAL_TOTAL / 2n) / PERCENTUAL_TOTAL
}

export type ItemApurado = {
  /** Grupo congelado na linha do documento. Nulo = sem grupo, vale o geral. */
  productGroup: string | null
  /** O que a linha valeu, em centavos — `order_items.total_cents`. */
  totalCents: bigint
}

export type ApuracaoDeParticipante = {
  baseCents: bigint
  valorCents: bigint
  /**
   * O percentual EFETIVO sobre a base, na escala de 4 casas — o que o relatório
   * mostra quando os itens caíram em faixas diferentes. É derivado, e derivado
   * arredondado: quem confere a conta usa `baseCents` e `valorCents`.
   */
  percentualEfetivo: number
}

/**
 * A participação de UMA pessoa num documento, item a item.
 *
 * **Item a item, e não sobre o total do documento** — é a consequência direta de
 * o percentual ser por grupo. Aplicar um percentual médio sobre o total daria
 * outro número sempre que o documento misturasse grupos, que é o caso comum
 * (6,7 faixas por documento × profissional no legado).
 *
 * A soma é dos VALORES POR LINHA, cada um arredondado. É a mesma escolha de
 * `calcularTotais` no modo `product`: a linha fecha com a soma, e não o contrário.
 */
export function apurarParticipante(
  itens: readonly ItemApurado[],
  faixas: readonly Faixa[],
  descontoDaVenda: number,
  percentualGeral: number,
): ApuracaoDeParticipante {
  let baseCents = 0n
  let valorCents = 0n

  for (const item of itens) {
    const percentual = percentualDoItem(faixas, item.productGroup, descontoDaVenda, percentualGeral)
    baseCents += item.totalCents
    valorCents += valorDaParticipacao(item.totalCents, percentual)
  }

  const percentualEfetivo =
    baseCents === 0n
      ? percentualGeral
      : Number((valorCents * PERCENTUAL_TOTAL + baseCents / 2n) / baseCents)

  return { baseCents, valorCents, percentualEfetivo }
}
