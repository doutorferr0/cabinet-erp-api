/**
 * O dinheiro do orçamento — e as três regras que o binário do Softlux guardava.
 *
 * Isolado das rotas de propósito: é a única parte deste módulo que é aritmética
 * pura, e é a parte em que errar custa dinheiro de verdade. O handler decide
 * códigos HTTP; aqui só entra número.
 *
 * ## As escalas, que são TRÊS e não se misturam
 *
 *   dinheiro    centavos, inteiro. Float em dinheiro é veto do projeto.
 *   quantidade  `numeric(18,3)` — até 3 casas, como o contrato declara.
 *   desconto    inteiro com QUATRO casas implícitas: `10000` = 1%, `1000000` = 100%.
 *
 * A conta anda em `BigInt`, e não em `Number`, porque o produto intermediário
 * (quantidade em milésimos × preço em centavos × escala do desconto) passa de
 * 2^53 muito antes de o VALOR passar: 2 milhões de unidades a mil reais já
 * estouraria a precisão do double no meio do caminho, com o resultado final ainda
 * pequeno. O erro apareceria como centavo faltando em orçamento grande — o tipo
 * de defeito que ninguém reproduz.
 *
 * ## As regras do legado (extraídas do binário, 2026-08-11)
 *
 * 1. **Validade curta:** `par_val_orc` = 5 dias. Aqui é `VALIDADE_PADRAO_DIAS`.
 * 2. **Teto de desconto ao cliente:** `Par_LimitDescCli` = 10%. Aqui é
 *    `TETO_DE_DESCONTO`, na escala do contrato.
 * 3. **Numeração** NÃO está neste arquivo, e é o ponto: o legado fazia
 *    `MAX(Ven_CodigoPre)+1` realimentando `SisSeqTabela`, e dois operadores
 *    simultâneos pegavam o mesmo número. Quem numera aqui é a sequência do banco,
 *    no `DEFAULT` da coluna — não há função para chamar errado.
 */

/** 100% na escala de desconto do contrato (4 casas implícitas). */
export const DESCONTO_TOTAL = 1_000_000n

/**
 * Teto de desconto ao cliente: **10%**, que é `Par_LimitDescCli` do legado.
 *
 * Mora aqui, e não num `CHECK` da migração, porque é parâmetro de NEGÓCIO: o dia
 * em que uma empresa do grupo puder dar 15%, quem muda é configuração, não
 * schema. O banco recusa só o absurdo (negativo, acima de 100%).
 */
export const TETO_DE_DESCONTO = 100_000n

/** `par_val_orc` do legado: orçamento vale 5 dias a partir da emissão. */
export const VALIDADE_PADRAO_DIAS = 5

export type ModoDeDesconto = 'product' | 'general'

export type ItemParaCalculo = {
  /** Quantidade em MILÉSIMOS, já validada — ver `milesimosDaQuantidade`. */
  quantidadeMilesimos: bigint
  precoUnitarioCents: bigint
  descontoDoItem: bigint
}

export type TotaisDoOrcamento = {
  /** Um por item, na ordem em que entraram. */
  itensCents: bigint[]
  totalCents: bigint
}

/**
 * Quantidade do JSON (`number`, até 3 casas) para milésimos inteiros.
 *
 * Devolve `null` quando o valor tem casa além da terceira, e o chamador
 * transforma isso em 400. Aparar em silêncio faria `0,0005` virar `0,001` e o
 * item sair com o dobro do que foi digitado — sem nenhum sinal.
 */
export function milesimosDaQuantidade(quantidade: number): bigint | null {
  if (!Number.isFinite(quantidade)) return null
  const escalado = quantidade * 1000
  if (Math.abs(escalado - Math.round(escalado)) > 1e-6) return null
  return BigInt(Math.round(escalado))
}

/**
 * Os totais do documento, na regra do modo de desconto.
 *
 * **`product`** — cada linha desconta a sua, e o total é a soma das linhas. É o
 * `Ven_TipoDesc = 'P'` do legado.
 *
 * **`general`** — a linha vale o bruto e o desconto incide UMA vez, sobre a soma.
 * Descontar nos dois lugares seria desconto composto: 10% de item mais 10% de
 * documento dá 19%, não 20%, e ninguém consegue explicar o número ao cliente. Por
 * isso o handler recusa desconto de item no modo geral em vez de ignorá-lo.
 *
 * O arredondamento é meio-para-cima, POR LINHA no modo `product` e uma vez só no
 * modo `general` — a linha é o que o cliente vê no PDF, então é ela que tem de
 * fechar com a soma, e não o contrário.
 */
export function calcularTotais(
  itens: readonly ItemParaCalculo[],
  modo: ModoDeDesconto,
  descontoGeral: bigint,
): TotaisDoOrcamento {
  const brutos = itens.map((item) => item.quantidadeMilesimos * item.precoUnitarioCents)

  if (modo === 'product') {
    const itensCents = itens.map((item, i) =>
      dividirArredondando(
        (brutos[i] as bigint) * (DESCONTO_TOTAL - item.descontoDoItem),
        1000n * DESCONTO_TOTAL,
      ),
    )
    return { itensCents, totalCents: itensCents.reduce((a, b) => a + b, 0n) }
  }

  const itensCents = brutos.map((bruto) => dividirArredondando(bruto, 1000n))
  const soma = itensCents.reduce((a, b) => a + b, 0n)
  return {
    itensCents,
    totalCents: dividirArredondando(soma * (DESCONTO_TOTAL - descontoGeral), DESCONTO_TOTAL),
  }
}

/**
 * Divisão inteira arredondando meio-para-cima. Só entra valor não-negativo — os
 * `CHECK` da migração e a validação do handler garantem isso antes.
 *
 * **Exportada porque o desconto da COMPRA usa a mesma conta.** Duas fórmulas
 * para o mesmo desconto é como o total gravado e o total validado divergem em um
 * centavo, e ninguém descobre até alguém reclamar — vale entre documentos, não
 * só dentro de um.
 */
export function dividirArredondando(numerador: bigint, denominador: bigint): bigint {
  return (numerador + denominador / 2n) / denominador
}

/**
 * `issued_at + 5 dias`, em `YYYY-MM-DD`.
 *
 * Data pura, e por isso `Date.UTC`: somar dia em horário local erraria por um na
 * madrugada do fuso, e validade de orçamento não tem hora. O contrato declara
 * `format: date`, que é dia sem hora dos dois lados.
 */
export function validadePadrao(emissao: string, dias = VALIDADE_PADRAO_DIAS): string {
  const [ano, mes, dia] = emissao.split('-').map(Number)
  const base = Date.UTC(ano as number, (mes as number) - 1, dia as number)
  return new Date(base + dias * 86_400_000).toISOString().slice(0, 10)
}
