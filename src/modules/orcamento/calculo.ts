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

export type ModoDeDesconto = 'product' | 'general' | 'group'

export type ItemParaCalculo = {
  /** Quantidade em MILÉSIMOS, já validada — ver `milesimosDaQuantidade`. */
  quantidadeMilesimos: bigint
  precoUnitarioCents: bigint
  descontoDoItem: bigint
  /**
   * O grupo de produto da linha, e por que ele é ID e não nome: é por ele que a
   * linha entra numa linha de `groupDiscounts`. `product_group` existe ao lado,
   * congelado, mas nome nunca foi chave — dois grupos homônimos mandariam o
   * desconto para o grupo errado sem nada acusar. `null` na linha sem grupo, que
   * então não recebe desconto de grupo nenhum.
   */
  productGroupId?: string | null
}

/** Uma linha de `groupDiscounts` na ENTRADA: o que o operador decide, e só. */
export type DescontoDeGrupo = {
  productGroupId: string
  descontoDoGrupo: bigint
}

/** Uma linha de `groupDiscounts` na SAÍDA, com o que o servidor calculou. */
export type TotalDoGrupo = {
  productGroupId: string
  subtotalCents: bigint
  discountCents: bigint
  totalCents: bigint
  /** Soma das quantidades das linhas do grupo, em MILÉSIMOS. */
  quantidadeMilesimos: bigint
}

export type TotaisDoOrcamento = {
  /** Um por item, na ordem em que entraram. */
  itensCents: bigint[]
  totalCents: bigint
  /**
   * Um por linha de `groupDiscounts`, na ordem em que entraram. **Vazio fora do
   * modo `group`**, e vazio é diferente de ausente: ausente e vazio leem igual
   * na tela e diferente na conta.
   */
  grupos: TotalDoGrupo[]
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
 * **`group`** — o terceiro valor de `Ven_TipoDesc`, e o mais usado da operação
 * real (`VendaDesconto`: 300.337 linhas para 37.707 vendas). A linha vale o
 * bruto e cada GRUPO desconta a sua, uma vez, sobre a soma das linhas dele. Ver
 * `porGrupo`.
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
  descontosDeGrupo: readonly DescontoDeGrupo[] = [],
): TotaisDoOrcamento {
  const brutos = itens.map((item) => item.quantidadeMilesimos * item.precoUnitarioCents)

  if (modo === 'product') {
    const itensCents = itens.map((item, i) =>
      dividirArredondando(
        (brutos[i] as bigint) * (DESCONTO_TOTAL - item.descontoDoItem),
        1000n * DESCONTO_TOTAL,
      ),
    )
    return { itensCents, totalCents: itensCents.reduce((a, b) => a + b, 0n), grupos: [] }
  }

  const itensCents = brutos.map((bruto) => dividirArredondando(bruto, 1000n))

  if (modo === 'group') return porGrupo(itens, itensCents, descontosDeGrupo)

  const soma = itensCents.reduce((a, b) => a + b, 0n)
  return {
    itensCents,
    totalCents: dividirArredondando(soma * (DESCONTO_TOTAL - descontoGeral), DESCONTO_TOTAL),
    grupos: [],
  }
}

/**
 * O modo `group`: a linha vale o BRUTO e cada grupo desconta a sua, uma vez, sobre
 * a soma das linhas daquele grupo.
 *
 * **A linha carrega o bruto, como no modo `general`, e não o rateio do desconto do
 * grupo.** A alternativa — espalhar o desconto do grupo por dentro das linhas —
 * é o que o legado obrigava a fazer quem quisesse guardar só três modos, e é
 * onde a informação se perde: dividido entre as linhas, o desconto deixa de ter
 * dono, e "quanto foi para o grupo Iluminação" volta a ser conta de trás para a
 * frente, com o centavo do arredondamento sobrando em algum lugar. Aqui o
 * desconto do grupo é CARIMBO próprio (`discountCents` da linha de grupo), e a
 * grade continua mostrando o que cada item custa antes de desconto — que é a
 * mesma leitura que o operador já tem no modo geral.
 *
 * **Grupo declarado sem nenhuma linha é ZERO gravado, não recusa.** É o operador
 * que abriu a janela de desconto por grupo antes de digitar os itens, ou que
 * apagou o último item do grupo e deixou a linha; recusar transformaria uma
 * gravação parcial em erro, e o `PUT` que substitui o documento inteiro reenvia
 * a lista toda de qualquer jeito. Zero é a conta HONESTA: nada foi descontado
 * porque não havia sobre o que descontar.
 *
 * **Linha cujo grupo não está em `groupDiscounts` entra no total pelo bruto.**
 * Não recebe desconto de ninguém, e é o caso do item sem grupo (`null`) — que o
 * contrato prevê em `productGroupId`.
 */
function porGrupo(
  itens: readonly ItemParaCalculo[],
  itensCents: readonly bigint[],
  descontosDeGrupo: readonly DescontoDeGrupo[],
): TotaisDoOrcamento {
  const grupos = descontosDeGrupo.map((desconto) => {
    let subtotalCents = 0n
    let quantidadeMilesimos = 0n
    itens.forEach((item, i) => {
      if (item.productGroupId !== desconto.productGroupId) return
      subtotalCents += itensCents[i] as bigint
      quantidadeMilesimos += item.quantidadeMilesimos
    })
    const totalCents = dividirArredondando(
      subtotalCents * (DESCONTO_TOTAL - desconto.descontoDoGrupo),
      DESCONTO_TOTAL,
    )
    return {
      productGroupId: desconto.productGroupId,
      subtotalCents,
      // Por subtração, e não por uma segunda multiplicação: o `CHECK` da `0091`
      // exige que as três colunas fechem, e duas contas independentes sobre um
      // percentual de 4 casas divergem em um centavo em parte dos casos.
      discountCents: subtotalCents - totalCents,
      totalCents,
      quantidadeMilesimos,
    }
  })

  const comGrupo = new Set(grupos.map((g) => g.productGroupId))
  const soltas = itens.reduce(
    (soma, item, i) =>
      item.productGroupId && comGrupo.has(item.productGroupId)
        ? soma
        : soma + (itensCents[i] as bigint),
    0n,
  )

  return {
    itensCents: [...itensCents],
    totalCents: grupos.reduce((soma, g) => soma + g.totalCents, soltas),
    grupos,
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
