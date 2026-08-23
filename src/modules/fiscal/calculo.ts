/**
 * O imposto do item — aritmética pura, e **nenhuma alíquota**.
 *
 * Isolado das rotas pelo mesmo motivo de `src/modules/orcamento/calculo.ts`: é a
 * parte em que errar custa dinheiro. Mas há um segundo motivo, próprio daqui, e
 * ele decide o desenho inteiro deste arquivo.
 *
 * ## A linha entre o que este arquivo pode decidir e o que ele não pode
 *
 * Cálculo fiscal se parte em duas perguntas, e só UMA delas é de programação:
 *
 *   1. **Que regra vale para esta operação?** (CST, alíquota, se há ST, qual a
 *      MVA, se a base reduz, se credita) — é pergunta de CONTADOR. A resposta
 *      muda por UF, por regime, por NCM e por ano da transição da Reforma.
 *   2. **Dada a regra, quanto dá?** — é aritmética, e é o que mora aqui.
 *
 * Este arquivo responde só a (2). **Não existe uma alíquota escrita nele**, nem
 * como constante, nem como DEFAULT, nem como caso especial escondido num `if`.
 * Tudo o que ele sabe chega como argumento, vindo de uma linha de `tax_rules`.
 *
 * A razão é medida: `Cus_TributacaoICMS` do legado ramifica o cálculo de ICMS em
 * SETE caminhos, com ST em **317 de 385** perfis de custo, e a pergunta #5 do hub
 * ("há contador para validar CBS/IBS?") segue em aberto. Alíquota codificada aqui
 * seria um palpite com aparência de regra — e a bateria passaria, porque a
 * bateria também teria sido escrita pelo mesmo palpite.
 *
 * ## O que ficou DE FORA de propósito, e tem de entrar com o contador
 *
 * - **Composição entre tributos.** IPI na base do ICMS (que depende de o
 *   destinatário ser contribuinte), ICMS "por dentro" da própria base,
 *   PIS/COFINS fora da base do ICMS. Cada uma dessas é uma decisão fiscal com
 *   exceção por regime, e nenhuma está implementada: aqui cada tributo incide
 *   sobre a base do ITEM, com a sua própria redução.
 * - **DIFAL** (partilha entre origem e destino em operação interestadual a
 *   consumidor final). A `Venda` do legado carrega `ValorDIFAL`, então ele
 *   existe na operação real — só não tem regra validada para calcular.
 * - **Creditamento de IBS/CBS.** A não-cumulatividade plena é o coração da
 *   Reforma e é apuração, não cálculo de item.
 * - **Precedência de regra.** Não há: `tax_rules` resolve por chave EXATA e o
 *   índice único garante uma linha vigente por combinação.
 *
 * Está tudo na issue #113, que fica ABERTA até os casos do contador entrarem.
 *
 * ## As escalas, que são DUAS e não se misturam
 *
 *   dinheiro    centavos, inteiro. Float em dinheiro é veto do projeto.
 *   percentual  inteiro com QUATRO casas implícitas: `10000` = 1%, `1000000` = 100%.
 *
 * É a mesma escala de `quotes.discount_percent` (migração 0007) e da
 * probabilidade do CRM (0010) — e não uma terceira. A conta anda em `BigInt`
 * porque o produto intermediário (centavos × escala percentual × escala de MVA)
 * passa de 2^53 muito antes de o VALOR passar; o erro apareceria como centavo
 * faltando em documento grande, que é o defeito que ninguém reproduz.
 */

/** 100% na escala de percentual da casa (4 casas implícitas). */
export const PERCENTUAL_TOTAL = 1_000_000n

/**
 * As alíquotas de uma linha de `tax_rules`, já lidas do banco.
 *
 * Todo campo é opcional porque toda coluna correspondente é nula: uma regra que
 * só fala de IBS/CBS é regra legítima (é o que sobra no fim da transição), e uma
 * que só fala do regime legado também (é o que existe hoje). `undefined` e `0`
 * são a MESMA coisa para a conta — mas não para o banco, e é por isso que a
 * migração distingue os dois: nulo é "esta regra não fala disso", zero é "esta
 * regra diz que é isento". A conta não precisa da diferença; o relatório precisa.
 */
export type RegraFiscal = {
  icmsRate?: number | null
  icmsBaseReduction?: number | null
  icmsStMva?: number | null
  icmsStRate?: number | null
  ipiRate?: number | null
  pisRate?: number | null
  cofinsRate?: number | null
  ibsRate?: number | null
  ibsBaseReduction?: number | null
  cbsRate?: number | null
  cbsBaseReduction?: number | null
}

/**
 * O que sai da conta, tributo a tributo, em centavos.
 *
 * As BASES saem junto com os valores, e não são detalhe de depuração: a NF-e
 * transporta base e valor em campos separados, e a `Venda` do legado guarda
 * `ICMSBase` e `ICMSSTBase` ao lado de `ICMSSTValor`. Quem recalcular a partir
 * do valor não chega na base quando há redução — a divisão não desfaz o
 * arredondamento.
 */
export type ImpostosDoItem = {
  icmsBaseCents: bigint
  icmsCents: bigint
  icmsStBaseCents: bigint
  icmsStCents: bigint
  ipiCents: bigint
  pisCents: bigint
  cofinsCents: bigint
  ibsBaseCents: bigint
  ibsCents: bigint
  cbsBaseCents: bigint
  cbsCents: bigint
  /**
   * A soma do que ONERA o item — o "valor aproximado dos tributos" da Lei
   * 12.741/2012, que é o campo que o documento de venda mostra ao cliente.
   *
   * **ICMS próprio NÃO entra**, e esta é a única escolha deste arquivo que é
   * fiscal e não aritmética: ICMS é imposto por dentro, já embutido no preço que
   * o cliente paga, então somá-lo ao total cobraria duas vezes na tela. ST, IPI
   * e os dois da Reforma entram porque acrescem. Está marcado aqui porque é
   * exatamente o tipo de decisão que o contador tem de confirmar — e se ele
   * disser o contrário, muda esta linha, não a estrutura.
   */
  aproximadoCents: bigint
}

/**
 * Os impostos de um item, dada a base e a regra.
 *
 * `baseCents` é o valor da linha JÁ com desconto aplicado — quem calcula isso é
 * `src/modules/orcamento/calculo.ts`, e é de lá que o número vem. Repetir o
 * desconto aqui seria descontar duas vezes.
 *
 * O arredondamento é meio-para-cima e acontece UMA vez por tributo, sobre a base
 * inteira da linha. Não há rateio entre parcelas: a linha é a menor unidade que
 * a nota transporta.
 */
export function calcularImpostosDoItem(baseCents: bigint, regra: RegraFiscal): ImpostosDoItem {
  const icmsBaseCents = comReducao(baseCents, regra.icmsBaseReduction)
  const icmsCents = aplicar(icmsBaseCents, regra.icmsRate)

  // ST: a base presumida é a base do ICMS acrescida da MVA (margem de valor
  // agregado), e o valor devido é o imposto sobre ela MENOS o ICMS próprio, que
  // já foi recolhido. Sem o abatimento, a ST cobraria o trecho inicial duas
  // vezes. O `maiorQueZero` existe porque a subtração pode dar negativo quando a
  // alíquota interna é menor que a da operação própria — e ST negativa não é
  // crédito, é zero.
  const icmsStBaseCents = acrescida(icmsBaseCents, regra.icmsStMva)
  const icmsStCents = maiorQueZero(aplicar(icmsStBaseCents, regra.icmsStRate) - icmsCents)

  const ibsBaseCents = comReducao(baseCents, regra.ibsBaseReduction)
  const cbsBaseCents = comReducao(baseCents, regra.cbsBaseReduction)

  const ipiCents = aplicar(baseCents, regra.ipiRate)
  const ibsCents = aplicar(ibsBaseCents, regra.ibsRate)
  const cbsCents = aplicar(cbsBaseCents, regra.cbsRate)

  return {
    icmsBaseCents,
    icmsCents,
    icmsStBaseCents,
    icmsStCents,
    ipiCents,
    pisCents: aplicar(baseCents, regra.pisRate),
    cofinsCents: aplicar(baseCents, regra.cofinsRate),
    ibsBaseCents,
    ibsCents,
    cbsBaseCents,
    cbsCents,
    aproximadoCents: icmsStCents + ipiCents + ibsCents + cbsCents,
  }
}

/**
 * Os totais do documento: a soma coluna a coluna dos itens.
 *
 * Somar os valores JÁ ARREDONDADOS de cada item, e não recalcular sobre a soma
 * das bases, é deliberado e é a mesma decisão do modo `product` do desconto: a
 * linha é o que o cliente vê impresso, então é ela que tem de fechar com o
 * total. Recalcular por cima faria o rodapé discordar da grade em um centavo,
 * de vez em quando, sem ninguém saber explicar qual dos dois está certo.
 */
export function somarImpostos(itens: readonly ImpostosDoItem[]): ImpostosDoItem {
  return itens.reduce(somarDois, {
    icmsBaseCents: 0n,
    icmsCents: 0n,
    icmsStBaseCents: 0n,
    icmsStCents: 0n,
    ipiCents: 0n,
    pisCents: 0n,
    cofinsCents: 0n,
    ibsBaseCents: 0n,
    ibsCents: 0n,
    cbsBaseCents: 0n,
    cbsCents: 0n,
    aproximadoCents: 0n,
  })
}

function somarDois(a: ImpostosDoItem, b: ImpostosDoItem): ImpostosDoItem {
  return {
    icmsBaseCents: a.icmsBaseCents + b.icmsBaseCents,
    icmsCents: a.icmsCents + b.icmsCents,
    icmsStBaseCents: a.icmsStBaseCents + b.icmsStBaseCents,
    icmsStCents: a.icmsStCents + b.icmsStCents,
    ipiCents: a.ipiCents + b.ipiCents,
    pisCents: a.pisCents + b.pisCents,
    cofinsCents: a.cofinsCents + b.cofinsCents,
    ibsBaseCents: a.ibsBaseCents + b.ibsBaseCents,
    ibsCents: a.ibsCents + b.ibsCents,
    cbsBaseCents: a.cbsBaseCents + b.cbsBaseCents,
    cbsCents: a.cbsCents + b.cbsCents,
    aproximadoCents: a.aproximadoCents + b.aproximadoCents,
  }
}

/** `base × alíquota`, na escala de 4 casas, arredondando meio-para-cima. */
function aplicar(baseCents: bigint, percentual: number | null | undefined): bigint {
  const escala = escalaDe(percentual)
  if (escala === 0n) return 0n
  return dividirArredondando(baseCents * escala, PERCENTUAL_TOTAL)
}

/** Base menos a redução percentual. Redução nula ou zero devolve a base intacta. */
function comReducao(baseCents: bigint, reducao: number | null | undefined): bigint {
  const escala = escalaDe(reducao)
  if (escala === 0n) return baseCents
  return dividirArredondando(baseCents * (PERCENTUAL_TOTAL - escala), PERCENTUAL_TOTAL)
}

/** Base acrescida da margem presumida. MVA nula ou zero devolve a base intacta. */
function acrescida(baseCents: bigint, mva: number | null | undefined): bigint {
  const escala = escalaDe(mva)
  if (escala === 0n) return baseCents
  return dividirArredondando(baseCents * (PERCENTUAL_TOTAL + escala), PERCENTUAL_TOTAL)
}

/**
 * Percentual do banco para `BigInt`.
 *
 * Nulo vira zero — "esta regra não fala deste tributo" e "esta regra diz zero"
 * dão o mesmo número. O driver `pg` devolve `integer` como `number`, e o
 * `Math.trunc` protege do caso em que a coluna mudar de tipo um dia: `BigInt`
 * de um `number` fracionário lança, e lançar dentro do cálculo derrubaria o
 * pedido inteiro por uma casa decimal que a migração já proíbe.
 */
function escalaDe(percentual: number | null | undefined): bigint {
  if (percentual === null || percentual === undefined) return 0n
  if (!Number.isFinite(percentual)) return 0n
  return BigInt(Math.trunc(percentual))
}

function maiorQueZero(valor: bigint): bigint {
  return valor > 0n ? valor : 0n
}

/**
 * Divisão inteira arredondando meio-para-cima. Só entra valor não-negativo — os
 * `CHECK` da migração `0073` garantem alíquota entre 0 e o teto, e a base do
 * item vem de um total que já é não-negativo por construção.
 */
function dividirArredondando(numerador: bigint, denominador: bigint): bigint {
  return (numerador + denominador / 2n) / denominador
}
