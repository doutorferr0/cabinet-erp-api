/**
 * A CASCATA DE CUSTO do fornecedor — a metade de compra da formação de preço.
 *
 * Função pura, sem banco e sem HTTP: recebe o perfil e um item, devolve a
 * decomposição. É o coração do trilho G9 (issue #114, metade CUSTO), e o motivo
 * de ele morar num arquivo sem `import` de infraestrutura é que ele precisa ser
 * exercitável contra dado REAL do legado sem subir container nenhum.
 *
 * ## De onde a aritmética veio, literalmente
 *
 * `CalcularProduto`, a stored procedure do Softlux — no repo do front, em
 * `docs/legado/schema/bdprincipal-rotinas.sql:3541`. Não foi deduzida da
 * documentação nem reconstruída de memória: cada linha daqui tem a linha de lá.
 * Isso importa porque a conta tem quatro decisões que ninguém adivinharia:
 *
 *   1. o 2º desconto incide sobre o que SOBROU do 1º, e assim por diante — 20% e
 *      10% em cascata é 28%, não 30%;
 *   2. o encargo financeiro incide sobre **líquido + embalagem + IPI**, não sobre
 *      o líquido;
 *   3. o frete tem DUAS bases, e a flag que escolhe também decide se ele soma no
 *      valor de compra — não é a mesma conta em dois lugares;
 *   4. Simples, cartão, custo fixo e desconto de custo incidem sobre a **venda
 *      líquida**, não sobre a compra. É o que torna o custo de um item
 *      indissociável do preço por que ele sai.
 *
 * ## A conta é em MICRO-CENTAVOS, e não em float
 *
 * O legado calcula em `float` e arredonda ao gravar. Reproduzir isso com `number`
 * seria fiel e proibido: float em dinheiro é veto do projeto, e a proibição não
 * tem exceção "só no meio da conta" — é no meio da conta que o erro nasce.
 *
 * Aqui a base interna é `bigint` em micro-centavos (1 centavo = 1.000.000), e a
 * saída arredonda para centavo inteiro. A divisão trunca, então cada uma das ~15
 * operações erra no máximo um micro-centavo — sete ordens de grandeza abaixo do
 * arredondamento final. Medido: os valores batem com os do legado nos 376 casos
 * reais (ver `tests/precos-custo.test.ts`).
 *
 * ## O que esta função NÃO calcula
 *
 * **ICMS.** Os sete caminhos de `Cus_TributacaoICMS` estão fora do trilho — ST
 * domina 317 dos 385 perfis reais, e qual deles reproduzir é decisão de contador,
 * pendente (issue #114, pergunta 5; trilho fiscal, issue #113). `excludesIcms` é
 * `true` na saída para que a tela DIGA isso, em vez de deixar quem lê somar um
 * custo incompleto sem saber.
 *
 * **A VENDA.** `netSaleCents` é ENTRADA. O preço de venda nasce do índice do
 * fornecedor (`Ipr_Indice`), que é o outro trilho do G9; recalculá-lo aqui daria
 * duas autoridades sobre o mesmo número. Quando o índice chegar, ele chama esta
 * função com a venda que calculou — nada aqui muda.
 */

/**
 * 100% na escala do contrato — **importado, não redeclarado**.
 *
 * A metade VENDA (`calculo.ts`, api#189) é a dona da constante: as duas metades
 * multiplicam os MESMOS percentuais do mesmo perfil, e duas cópias do número que
 * define a escala é a forma mais silenciosa de as duas discordarem.
 */
export { PERCENTUAL_TOTAL } from './calculo.ts'

import { PERCENTUAL_TOTAL } from './calculo.ts'

/** Um centavo, em micro-centavos. A escala interna da conta. */
const MICRO = 1_000_000n

/** Os treze percentuais e a flag — as colunas de `cost_profiles` que a conta lê. */
export type PerfilDeCusto = {
  discount1Percent: number
  discount2Percent: number
  discount3Percent: number
  discount4Percent: number
  ipiPercent: number
  packagingPercent: number
  financialPercent: number
  freightPercent: number
  otherPercent: number
  simplesPercent: number
  cardPercent: number
  fixedCostPercent: number
  costDiscountPercent: number
  icmsCreditPercent: number
  pisCreditPercent: number
  cofinsCreditPercent: number
  freightInPurchase: boolean
}

/** O ITEM: quanto ele custa na tabela do fornecedor e por quanto sai. */
export type ItemParaCustear = {
  /** `Preco_Produto.Pre_Tabela` em centavos — a entrada da cascata. */
  tablePriceCents: number
  /**
   * A venda LÍQUIDA em centavos, ou `null`.
   *
   * `null` não é zero: com zero, as quatro parcelas que incidem sobre a venda
   * valeriam zero e o custo sairia menor do que é, sem ninguém avisar. Com
   * `null`, `profitCents` sai `null` e quem lê sabe que a conta está pela metade.
   */
  netSaleCents: number | null
  internalCommissionPercent: number
  externalCommissionPercent: number
}

export type CustoDoItem = {
  tablePriceCents: number
  discount1Cents: number
  discount2Cents: number
  discount3Cents: number
  discount4Cents: number
  grossNetCents: number
  icmsCreditCents: number
  pisCreditCents: number
  cofinsCreditCents: number
  netPurchaseCents: number
  ipiCents: number
  packagingCents: number
  financialCents: number
  freightCents: number
  otherCents: number
  simplesCents: number
  cardCents: number
  fixedCostCents: number
  costDiscountCents: number
  purchaseCents: number
  costCents: number
  internalCommissionCents: number
  externalCommissionCents: number
  profitCents: number | null
  profitPercent: number | null
  excludesIcms: true
}

/**
 * `base × percentual`, em micro-centavos.
 *
 * O percentual chega escalado por 10.000 e é percentual, então o divisor é
 * 1.000.000 — as 4 casas mais as 2 do "por cento". Zero e negativo devolvem
 * zero, como os `if @Cus_X > 0` da proc: lá o `else` zera a variável, e um
 * percentual negativo viraria acréscimo disfarçado de desconto.
 */
function parcela(base: bigint, percentual: number): bigint {
  if (percentual <= 0) return 0n
  return (base * BigInt(percentual)) / BigInt(PERCENTUAL_TOTAL)
}

/** Micro-centavos para centavo inteiro, meio para cima — como o `round(x, 2)` do T-SQL. */
function emCentavos(micro: bigint): number {
  const negativo = micro < 0n
  const absoluto = negativo ? -micro : micro
  const arredondado = (absoluto + MICRO / 2n) / MICRO
  return Number(negativo ? -arredondado : arredondado)
}

/**
 * Lucro sobre venda, na escala de percentual do contrato (`10000` = 1%).
 *
 * Arredonda meio para cima, e o sinal é preservado: margem NEGATIVA é resultado
 * legítimo — 16 dos 376 índices reais estão em 1,0000, o que pela fórmula é
 * vender pelo líquido de compra, e ali qualquer despesa já derruba a margem
 * abaixo de zero. Truncar para zero esconderia exatamente o caso que precisa
 * aparecer.
 */
function margem(lucroCents: number, vendaCents: number): number {
  // `PERCENTUAL_TOTAL` já É 100% na escala: a fração vezes ele dá o percentual
  // escalado direto, sem um `* 100` que sobraria de multiplicar duas vezes.
  const escalado = BigInt(lucroCents) * BigInt(PERCENTUAL_TOTAL)
  const venda = BigInt(vendaCents)
  const negativo = escalado < 0n
  const absoluto = negativo ? -escalado : escalado
  const arredondado = (absoluto + venda / 2n) / venda
  return Number(negativo ? -arredondado : arredondado)
}

/**
 * A cascata inteira. Ver o cabeçalho para de onde cada passo veio.
 *
 * A ORDEM das linhas é a da proc, e ela não é rearranjável: os créditos são
 * calculados sobre o líquido **antes** de serem abatidos dele, e IPI, embalagem e
 * financeiro incidem sobre esse mesmo líquido cheio. Abater primeiro daria um
 * IPI menor, e o número sairia plausível — que é o pior modo de errar.
 */
export function calcularCusto(perfil: PerfilDeCusto, item: ItemParaCustear): CustoDoItem {
  const tabela = BigInt(item.tablePriceCents) * MICRO

  // --- a cascata: cada degrau sobre o RESTO do anterior ---
  const desconto1 = parcela(tabela, perfil.discount1Percent)
  const desconto2 = parcela(tabela - desconto1, perfil.discount2Percent)
  const desconto3 = parcela(tabela - desconto1 - desconto2, perfil.discount3Percent)
  const desconto4 = parcela(tabela - desconto1 - desconto2 - desconto3, perfil.discount4Percent)
  const liquidoCheio = tabela - desconto1 - desconto2 - desconto3 - desconto4

  // --- os créditos, sobre o líquido CHEIO, abatidos UMA vez ---
  //
  // A `CalcularProduto` tem dois blocos que fazem esta subtração, e eles são os
  // ramos alternativos do `if @Cus_FreteemCompra` — um `if`, um `else`. A
  // suspeita de subtração dupla que a memória do projeto carregou por onze dias
  // está refutada contra a fonte.
  const creditoIcms = parcela(liquidoCheio, perfil.icmsCreditPercent)
  const creditoPis = parcela(liquidoCheio, perfil.pisCreditPercent)
  const creditoCofins = parcela(liquidoCheio, perfil.cofinsCreditPercent)

  // --- o que o fornecedor acrescenta, sobre o líquido CHEIO ---
  const ipi = parcela(liquidoCheio, perfil.ipiPercent)
  const embalagem = parcela(liquidoCheio, perfil.packagingPercent)
  const financeiro = parcela(liquidoCheio + embalagem + ipi, perfil.financialPercent)

  const liquido = liquidoCheio - creditoIcms - creditoPis - creditoCofins

  // --- o frete e as suas DUAS bases ---
  //
  // Ligado: incide sobre o líquido cheio (antes dos créditos, que é onde a proc
  // o calcula) e SOMA no valor de compra. Desligado: incide sobre líquido (já
  // sem créditos) + embalagem + IPI + financeiro, e fica FORA da compra. Os dois
  // números são diferentes; a flag não é só sobre onde somar.
  const frete = perfil.freightInPurchase
    ? parcela(liquidoCheio, perfil.freightPercent)
    : parcela(liquido + embalagem + ipi + financeiro, perfil.freightPercent)
  const compra = perfil.freightInPurchase
    ? liquido + embalagem + ipi + financeiro + frete
    : liquido + embalagem + ipi + financeiro

  const outros = parcela(liquido + embalagem + ipi + financeiro, perfil.otherPercent)

  // --- o que só existe porque a VENDA existe ---
  //
  // Sem venda informada as quatro valem zero, e `profitCents` sai `null` para
  // dizer que o custo está pela metade. Zerar em silêncio faria a tela mostrar um
  // custo menor do que o real com a mesma cara de um custo completo.
  const venda = item.netSaleCents === null ? null : BigInt(item.netSaleCents) * MICRO
  const base = venda ?? 0n
  const simples = parcela(base, perfil.simplesPercent)
  const cartao = parcela(base, perfil.cardPercent)
  const custoFixo = parcela(base, perfil.fixedCostPercent)
  const descontoCusto = parcela(base, perfil.costDiscountPercent)

  const custo =
    liquido +
    embalagem +
    ipi +
    financeiro +
    frete +
    outros +
    simples +
    cartao +
    custoFixo +
    descontoCusto

  const comissaoInterna = parcela(base, item.internalCommissionPercent)
  const comissaoExterna = parcela(base, item.externalCommissionPercent)

  // O LUCRO sai dos valores JÁ ARREDONDADOS, e isso é medição, não estética: nos
  // 376 índices reais o lucro gravado bate em 357 quando o custo é arredondado
  // antes da subtração, e em 179 quando não é. A conta do legado é em centavos.
  const custoCents = emCentavos(custo)
  const comissaoInternaCents = emCentavos(comissaoInterna)
  const comissaoExternaCents = emCentavos(comissaoExterna)
  const vendaCents = item.netSaleCents
  const lucroCents =
    vendaCents === null
      ? null
      : vendaCents - custoCents - comissaoInternaCents - comissaoExternaCents

  return {
    tablePriceCents: item.tablePriceCents,
    discount1Cents: emCentavos(desconto1),
    discount2Cents: emCentavos(desconto2),
    discount3Cents: emCentavos(desconto3),
    discount4Cents: emCentavos(desconto4),
    grossNetCents: emCentavos(liquidoCheio),
    icmsCreditCents: emCentavos(creditoIcms),
    pisCreditCents: emCentavos(creditoPis),
    cofinsCreditCents: emCentavos(creditoCofins),
    netPurchaseCents: emCentavos(liquido),
    ipiCents: emCentavos(ipi),
    packagingCents: emCentavos(embalagem),
    financialCents: emCentavos(financeiro),
    freightCents: emCentavos(frete),
    otherCents: emCentavos(outros),
    simplesCents: emCentavos(simples),
    cardCents: emCentavos(cartao),
    fixedCostCents: emCentavos(custoFixo),
    costDiscountCents: emCentavos(descontoCusto),
    purchaseCents: emCentavos(compra),
    costCents: custoCents,
    internalCommissionCents: comissaoInternaCents,
    externalCommissionCents: comissaoExternaCents,
    profitCents: lucroCents,
    // A MARGEM na escala do contrato — lucro sobre a venda, 4 casas implícitas.
    // É a divisão que o legado faz (`@vllucro_vl / @venda_com_desc * 100`), com
    // a escala aplicada ANTES da divisão: dividir primeiro perderia justamente as
    // quatro casas que a escala existe para carregar.
    profitPercent:
      lucroCents === null || vendaCents === null || vendaCents === 0
        ? null
        : margem(lucroCents, vendaCents),
    excludesIcms: true,
  }
}
