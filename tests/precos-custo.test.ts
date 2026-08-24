/**
 * A CASCATA DE CUSTO contra o legado — o teste de ouro do trilho G9 (issue #114).
 *
 * Sem container e sem HTTP, de propósito: a aritmética é uma função pura, e o
 * que ela precisa provar é que reproduz a `CalcularProduto` do Softlux ao
 * centavo. Subir Postgres para isso mediria a costura, não a conta.
 *
 * ## Os dois casos de ouro são REAIS, e estão copiados aqui
 *
 * A issue #114 registrou, em 22/08, que o teste de ouro não era executável
 * porque "não há fonte do legado nesta máquina". **Há.** O cadastro está
 * versionado no repo do front, em `docs/legado/config/` — `custo.csv` com os
 * **385 perfis** e `indice_preco.csv` com os **376 índices**. E o segundo é
 * melhor do que uma amostra: ele guarda ENTRADA e SAÍDA da mesma conta —
 * `Ipr_vl_Tabela` de um lado, `Ipr_vl_Custo`, `Ipr_vl_venda`, `Ipr_vl_Lucro` e
 * `Ipr_Lucro` do outro. São 376 casos que o próprio sistema conferiu, gravados
 * ao longo de onze anos de operação.
 *
 * Os números abaixo foram COPIADOS de lá, linha por linha. Copiados e não
 * lidos em tempo de teste: este repo não pode depender de arquivo do outro, e
 * fixture que se lê de fora vira teste que passa a medir o caminho do arquivo.
 *
 * A varredura completa (a que roda contra os 376) foi feita fora da suíte e o
 * resultado está na issue: **41 dos 41 perfis sem ramo de ICMS batem nos três
 * valores** — custo, lucro e margem. Os outros 335 têm ICMS ativo e estão fora
 * deste trilho por decisão registrada, não por falha.
 */

import { describe, expect, it } from 'vitest'
import { liquidoDeCompraCents } from '../src/modules/precos/calculo.ts'
import { calcularCusto, type PerfilDeCusto } from '../src/modules/precos/custo.ts'

/** Perfil zerado. Cada caso liga só o que o perfil real dele tem ligado. */
const VAZIO: PerfilDeCusto = {
  discount1Percent: 0,
  discount2Percent: 0,
  discount3Percent: 0,
  discount4Percent: 0,
  ipiPercent: 0,
  packagingPercent: 0,
  financialPercent: 0,
  freightPercent: 0,
  otherPercent: 0,
  simplesPercent: 0,
  cardPercent: 0,
  fixedCostPercent: 0,
  costDiscountPercent: 0,
  icmsCreditPercent: 0,
  pisCreditPercent: 0,
  cofinsCreditPercent: 0,
  freightInPurchase: false,
}

const SEM_COMISSAO = { internalCommissionPercent: 0, externalCommissionPercent: 0 }

describe('1. caso de ouro: `NEW LINE2`, um perfil real sem ICMS', () => {
  /**
   * Copiado de `indice_preco.csv` (fornecedor 210) e `custo.csv` (perfil
   * `NEW LINE2`). O produto é `PERFIL LINEAR DE EMBUTIR FIT15 AJUSTAVEL 1900`.
   *
   * O perfil tem UM campo ligado — `Cus_IPI = 9,75` — e nenhum ramo de ICMS
   * (`Cus_TributacaoICMS` vazio e `Cus_Icms` zerado). É por isso que ele serve
   * de ouro para ESTE trilho: o custo que o legado gravou é o custo inteiro, sem
   * a parte que a decisão do contador ainda não liberou.
   *
   * | campo             | legado      | centavos / escala |
   * |-------------------|-------------|-------------------|
   * | `Ipr_vl_Tabela`   | 140,4400    | 14 044            |
   * | `Ipr_vl_venda`    | 371,8100    | 37 181            |
   * | `Cus_IPI`         | 9,75%       | 97 500            |
   * | `Ipr_vl_Custo`    | **154,1300**| **15 413**        |
   * | `Ipr_vl_Lucro`    | **217,6800**| **21 768**        |
   * | `Ipr_Lucro`       | **58,5460%**| **585 460**       |
   */
  const NEW_LINE2: PerfilDeCusto = { ...VAZIO, ipiPercent: 97_500 }

  it('reproduz CUSTO, LUCRO e MARGEM ao centavo', () => {
    const r = calcularCusto(NEW_LINE2, {
      tablePriceCents: 14_044,
      netSaleCents: 37_181,
      ...SEM_COMISSAO,
    })

    expect(r.costCents).toBe(15_413)
    expect(r.profitCents).toBe(21_768)
    expect(r.profitPercent).toBe(585_460)
  })

  it('o LUCRO é venda líquida − custo − comissões, e a conta fecha por identidade', () => {
    const r = calcularCusto(NEW_LINE2, {
      tablePriceCents: 14_044,
      netSaleCents: 37_181,
      ...SEM_COMISSAO,
    })

    // O DoD do trilho, escrito como asserção: nada aqui é constante mágica — as
    // quatro parcelas saem da própria resposta.
    expect(r.profitCents).toBe(
      37_181 - r.costCents - r.internalCommissionCents - r.externalCommissionCents,
    )
  })

  it('a decomposição soma o custo — parcela some, o total denuncia', () => {
    const r = calcularCusto(NEW_LINE2, {
      tablePriceCents: 14_044,
      netSaleCents: 37_181,
      ...SEM_COMISSAO,
    })

    expect(r.netPurchaseCents).toBe(14_044)
    expect(r.ipiCents).toBe(1_369)
    // `purchaseCents` é o que se paga ao fornecedor; `costCents` é ele mais o
    // que incide sobre a venda. Aqui não há nada sobre a venda, então os dois
    // coincidem — e é justamente o caso em que confundi-los passaria despercebido.
    expect(r.purchaseCents).toBe(15_413)
    expect(r.costCents).toBe(15_413)
  })

  it('o custo sai marcado como SEM ICMS, sempre', () => {
    const r = calcularCusto(NEW_LINE2, {
      tablePriceCents: 14_044,
      netSaleCents: 37_181,
      ...SEM_COMISSAO,
    })
    expect(r.excludesIcms).toBe(true)
  })
})

describe('2. caso de ouro: `ITESTE`, o único índice real COM comissão', () => {
  /**
   * Copiado de `indice_preco.csv` (fornecedor 1, índice `ITESTE`) e `custo.csv`
   * (perfil `TESTE`). Produto `LINNY ARANDELA`.
   *
   * **É o único dos 376 índices com comissão preenchida** — `Ipr_vl_com_inter`
   * 4% e `Ipr_vl_com_exter` 10%. Os outros 375 têm as duas zeradas, o que é
   * achado de peneira e não acidente: a operação real nunca usou comissão por
   * índice de fornecedor. Sem este caso, a linha de comissão do DoD ficaria sem
   * dado real que a exercitasse.
   *
   * O preço vale por outra razão também: o perfil dele tem **Substituição
   * Tributária**, e por isso ele MEDE o tamanho do buraco que a decisão do
   * contador ainda tem de fechar.
   *
   * | campo               | legado       | centavos / escala |
   * |---------------------|--------------|-------------------|
   * | `Ipr_vl_Tabela`     | 252,0000     | 25 200            |
   * | `Ipr_vl_venda`      | 252,0000     | 25 200            |
   * | `Cus_desconto1`     | 65,51%       | 655 100           |
   * | `Cus_IPI`           | 10%          | 100 000           |
   * | `Cus_Simples`       | 8%           | 80 000            |
   * | `Ipr_vl_com_inter`  | 4%           | 40 000            |
   * | `Ipr_vl_com_exter`  | 10%          | 100 000           |
   * | `Ipr_vl_Custo`      | **129,4200** | **12 942**        |
   * | `Ipr_vl_Lucro`      | **87,3000**  | **8 730**         |
   * | `Ipr_Lucro`         | **34,6429%** | **346 429**       |
   */
  const TESTE: PerfilDeCusto = {
    ...VAZIO,
    discount1Percent: 655_100,
    ipiPercent: 100_000,
    simplesPercent: 80_000,
  }
  const ITEM = {
    tablePriceCents: 25_200,
    netSaleCents: 25_200,
    internalCommissionPercent: 40_000,
    externalCommissionPercent: 100_000,
  }

  it('as duas COMISSÕES batem com as do legado, ao centavo', () => {
    const r = calcularCusto(TESTE, ITEM)
    // 4% e 10% de R$ 252,00.
    expect(r.internalCommissionCents).toBe(1_008)
    expect(r.externalCommissionCents).toBe(2_520)
  })

  it('o LUCRO gravado no legado fecha com as comissões desta função', () => {
    const r = calcularCusto(TESTE, ITEM)
    // Com o CUSTO do legado (que inclui o ICMS-ST) e as comissões calculadas
    // aqui, a identidade do DoD fecha exatamente no lucro que o legado gravou.
    // É o que prova a linha `LUCRO = venda_liq − CUSTO − comissões` contra dado
    // real, sem que a metade fiscal precise existir.
    const custoDoLegado = 12_942
    expect(25_200 - custoDoLegado - r.internalCommissionCents - r.externalCommissionCents).toBe(
      8_730,
    )
  })

  it('MEDE o buraco do ICMS: a diferença para o custo do legado é o ST', () => {
    const r = calcularCusto(TESTE, ITEM)

    // A cascata sem imposto: 65,51% de desconto sobre 252,00 deixa 86,91; mais
    // 10% de IPI sobre esse líquido e 8% de Simples sobre a venda.
    expect(r.discount1Cents).toBe(16_509)
    expect(r.netPurchaseCents).toBe(8_691)
    expect(r.ipiCents).toBe(869)
    expect(r.simplesCents).toBe(2_016)
    expect(r.costCents).toBe(11_577)

    // O legado gravou 129,42. A diferença é o ICMS-ST — R$ 13,65, **10,5% do
    // custo**, e este perfil é um dos 317 em que ST está ligada. Não é margem de
    // erro: é a metade que a decisão do contador destrava, e o número diz quanto
    // ela vale.
    expect(12_942 - r.costCents).toBe(1_365)

    // Pela fórmula ST da proc o ICMS dá 13,663 — os dois centavos de diferença
    // são a ordem do arredondamento, e o dígito só se fixa quando o ramo fiscal
    // for implementado de verdade. Registrado para que a implementação futura
    // não trate isto como erro novo.
    expect(Math.abs(1_366 - (12_942 - r.costCents))).toBeLessThanOrEqual(1)
  })

  it('a MARGEM desta função é maior que a do legado, e tem de ser', () => {
    const r = calcularCusto(TESTE, ITEM)
    // 40,06% aqui contra 34,64% lá. Custo menor dá margem maior — é o sinal de
    // que o custo está incompleto, e é exatamente por isso que `excludesIcms`
    // existe: sem ele a tela mostraria 40% de margem para uma venda que dá 34%.
    expect(r.profitPercent).toBe(400_595)
    expect(r.profitPercent as number).toBeGreaterThan(346_429)
  })
})

describe('2b. as duas metades do G9 concordam no número que compartilham', () => {
  /**
   * A metade VENDA (`calculo.ts`, api#189) e a metade CUSTO (este módulo) fazem a
   * MESMA cascata, cada uma pelo seu lado — e o commit da api#189 diz por escrito
   * que "o `liquido` é o `netPurchaseCents` que `CostSimulationDto` publica: as
   * duas metades falam do mesmo número".
   *
   * **Isto aqui é essa frase virando asserção.** Duas implementações da mesma
   * conta não são um problema enquanto alguém compara as duas; viram um no dia em
   * que uma é corrigida e a outra não. Este caso é quem descobre esse dia.
   *
   * As implementações são deliberadamente DIFERENTES: a de lá usa fração exata
   * (`num/den` em `bigint`, sem arredondar no meio), a daqui usa micro-centavos.
   * Concordarem apesar disso é o que dá valor à comparação — se fossem a mesma
   * linha de código, o caso não mediria nada.
   */
  const CASOS: Array<{ nome: string; perfil: PerfilDeCusto; tabela: number }> = [
    { nome: 'NEW LINE2 (real, só IPI)', perfil: { ...VAZIO, ipiPercent: 97_500 }, tabela: 14_044 },
    {
      nome: 'ITESTE (real, desconto de 65,51%)',
      perfil: { ...VAZIO, discount1Percent: 655_100, ipiPercent: 100_000 },
      tabela: 25_200,
    },
    {
      nome: 'cascata dos quatro degraus',
      perfil: {
        ...VAZIO,
        discount1Percent: 100_000,
        discount2Percent: 100_000,
        discount3Percent: 100_000,
        discount4Percent: 100_000,
      },
      tabela: 100_000,
    },
    {
      nome: 'com os três créditos',
      perfil: {
        ...VAZIO,
        discount1Percent: 200_000,
        icmsCreditPercent: 120_000,
        pisCreditPercent: 16_500,
        cofinsCreditPercent: 76_000,
      },
      tabela: 33_333,
    },
  ]

  it.each(CASOS)('$nome', ({ perfil, tabela }) => {
    const daquiCents = calcularCusto(perfil, {
      tablePriceCents: tabela,
      netSaleCents: null,
      internalCommissionPercent: 0,
      externalCommissionPercent: 0,
    }).netPurchaseCents

    const deLaCents = liquidoDeCompraCents({
      tablePriceCents: tabela,
      // O índice não entra no líquido; `INDICE_NEUTRO` seria 1,0 e aqui é
      // irrelevante — a função só o usa em `precoDeVenda`.
      indexValue: 10_000,
      discount1Percent: perfil.discount1Percent,
      discount2Percent: perfil.discount2Percent,
      discount3Percent: perfil.discount3Percent,
      discount4Percent: perfil.discount4Percent,
      icmsCreditPercent: perfil.icmsCreditPercent,
      pisCreditPercent: perfil.pisCreditPercent,
      cofinsCreditPercent: perfil.cofinsCreditPercent,
    })

    expect(daquiCents).toBe(deLaCents)
  })

  it('e o CRÉDITO é somado, não cascateado — a linha que o dado real NÃO decide', () => {
    // `calculo.ts` registra "confiança MÉDIA na soma dos créditos" e diz que "é
    // exatamente esta a linha que o teste de ouro decide". **O teste de ouro NÃO
    // a decide**, e isso precisa ficar escrito: os três créditos têm ZERO linhas
    // preenchidas nos 385 perfis reais, então nenhum dos 41 casos de ouro os
    // exercita.
    //
    // Quem decide é a PROC, e ela é explícita: cada crédito é
    // `(@vl_com_desc * @Cus_CreditoX) / 100` — os três sobre a MESMA base — e a
    // subtração é `@vl_com_desc - (@vlCredIcms + @vlCredPIS + @vlCredCOFINS)`.
    // Somados, não cascateados. Confiança ALTA pela fonte; nenhuma pelo dado.
    const perfil: PerfilDeCusto = {
      ...VAZIO,
      icmsCreditPercent: 100_000,
      pisCreditPercent: 100_000,
      cofinsCreditPercent: 100_000,
    }
    const r = calcularCusto(perfil, {
      tablePriceCents: 10_000,
      netSaleCents: null,
      ...SEM_COMISSAO,
    })

    // Somados: 30% de 100,00 = 30,00, sobrando 70,00.
    // Cascateados dariam 0,9³ = 72,90 — dois reais e noventa de diferença.
    expect(r.netPurchaseCents).toBe(7_000)
  })
})

describe('3. a cascata é sequencial, e não somada', () => {
  it('20% e 10% em cascata é 28%, não 30%', () => {
    const perfil: PerfilDeCusto = { ...VAZIO, discount1Percent: 200_000, discount2Percent: 100_000 }
    const r = calcularCusto(perfil, {
      tablePriceCents: 10_000,
      netSaleCents: null,
      ...SEM_COMISSAO,
    })

    expect(r.discount1Cents).toBe(2_000)
    // 10% sobre o que SOBROU (80,00), não sobre a tabela.
    expect(r.discount2Cents).toBe(800)
    expect(r.grossNetCents).toBe(7_200)
  })

  it('os quatro degraus encadeiam, cada um sobre o resto do anterior', () => {
    const perfil: PerfilDeCusto = {
      ...VAZIO,
      discount1Percent: 100_000,
      discount2Percent: 100_000,
      discount3Percent: 100_000,
      discount4Percent: 100_000,
    }
    const r = calcularCusto(perfil, {
      tablePriceCents: 100_000,
      netSaleCents: null,
      ...SEM_COMISSAO,
    })

    // 10% quatro vezes em cascata: 0,9^4 = 65,61%, e não 60%.
    expect(r.grossNetCents).toBe(65_610)
  })
})

describe('4. as bases que ninguém adivinharia', () => {
  it('o FINANCEIRO incide sobre líquido + embalagem + IPI', () => {
    const perfil: PerfilDeCusto = {
      ...VAZIO,
      ipiPercent: 100_000,
      packagingPercent: 100_000,
      financialPercent: 100_000,
    }
    const r = calcularCusto(perfil, {
      tablePriceCents: 10_000,
      netSaleCents: null,
      ...SEM_COMISSAO,
    })

    expect(r.ipiCents).toBe(1_000)
    expect(r.packagingCents).toBe(1_000)
    // 10% de 120,00 — não de 100,00. Sobre o líquido puro daria 1.000.
    expect(r.financialCents).toBe(1_200)
  })

  it('o FRETE muda de valor conforme entra ou não na compra', () => {
    const base = { ...VAZIO, ipiPercent: 100_000, freightPercent: 100_000 }
    const item = { tablePriceCents: 10_000, netSaleCents: null, ...SEM_COMISSAO }

    const dentro = calcularCusto({ ...base, freightInPurchase: true }, item)
    const fora = calcularCusto({ ...base, freightInPurchase: false }, item)

    // Dentro: 10% do líquido puro, e SOMA na compra.
    expect(dentro.freightCents).toBe(1_000)
    expect(dentro.purchaseCents).toBe(12_000)
    // Fora: 10% de líquido + IPI, e a compra não o carrega. Os dois números são
    // diferentes — a flag não decide só onde somar.
    expect(fora.freightCents).toBe(1_100)
    expect(fora.purchaseCents).toBe(11_000)
    // O CUSTO carrega o frete nos dois modos, com o valor de cada um.
    expect(dentro.costCents).toBe(12_000)
    expect(fora.costCents).toBe(12_100)
  })

  it('os CRÉDITOS são abatidos UMA vez, e não mordem a base do IPI', () => {
    const perfil: PerfilDeCusto = {
      ...VAZIO,
      ipiPercent: 100_000,
      icmsCreditPercent: 100_000,
      pisCreditPercent: 10_000,
      cofinsCreditPercent: 40_000,
    }
    const r = calcularCusto(perfil, {
      tablePriceCents: 10_000,
      netSaleCents: null,
      ...SEM_COMISSAO,
    })

    expect(r.grossNetCents).toBe(10_000)
    expect(r.icmsCreditCents).toBe(1_000)
    expect(r.pisCreditCents).toBe(100)
    expect(r.cofinsCreditCents).toBe(400)
    // Abatidos uma vez: 100,00 − 15,00.
    expect(r.netPurchaseCents).toBe(8_500)
    // E o IPI saiu do líquido CHEIO. Subtração dupla deixaria isto em 850, e a
    // suspeita que a memória do projeto carregou por onze dias era exatamente
    // essa — refutada contra a proc: os dois blocos são ramos alternativos.
    expect(r.ipiCents).toBe(1_000)
    expect(r.costCents).toBe(9_500)
  })
})

describe('5. sem venda informada a conta fica pela metade, e diz isso', () => {
  const PERFIL: PerfilDeCusto = {
    ...VAZIO,
    ipiPercent: 100_000,
    simplesPercent: 80_000,
    cardPercent: 30_000,
    fixedCostPercent: 50_000,
    costDiscountPercent: 20_000,
  }

  it('lucro e margem saem `null`, e as quatro parcelas de venda saem zeradas', () => {
    const r = calcularCusto(PERFIL, {
      tablePriceCents: 10_000,
      netSaleCents: null,
      ...SEM_COMISSAO,
    })

    expect(r.profitCents).toBeNull()
    expect(r.profitPercent).toBeNull()
    expect(r.simplesCents).toBe(0)
    expect(r.cardCents).toBe(0)
    expect(r.fixedCostCents).toBe(0)
    expect(r.costDiscountCents).toBe(0)
    // O custo é só a compra — menor do que o real, e `profitCents: null` é o que
    // impede quem lê de tomá-lo por completo.
    expect(r.costCents).toBe(11_000)
  })

  it('venda ZERO não é venda ausente: o lucro sai negativo, não nulo', () => {
    const r = calcularCusto(PERFIL, { tablePriceCents: 10_000, netSaleCents: 0, ...SEM_COMISSAO })

    expect(r.profitCents).toBe(-11_000)
    // Margem sobre venda zero não existe — dividir por zero seria inventar.
    expect(r.profitPercent).toBeNull()
  })

  it('com venda, as quatro entram e o custo cresce', () => {
    const r = calcularCusto(PERFIL, {
      tablePriceCents: 10_000,
      netSaleCents: 20_000,
      ...SEM_COMISSAO,
    })

    expect(r.simplesCents).toBe(1_600)
    expect(r.cardCents).toBe(600)
    expect(r.fixedCostCents).toBe(1_000)
    expect(r.costDiscountCents).toBe(400)
    expect(r.costCents).toBe(14_600)
    expect(r.profitCents).toBe(5_400)
  })
})

describe('6. margem negativa é resultado legítimo', () => {
  it('vender pelo líquido de compra com qualquer despesa dá prejuízo — e ele aparece', () => {
    // Índice 1,0000 é o caso real de 16 dos 376: pela fórmula, vender pelo
    // líquido. Aqui o IPI sozinho já derruba a margem abaixo de zero.
    const r = calcularCusto(
      { ...VAZIO, ipiPercent: 100_000 },
      { tablePriceCents: 10_000, netSaleCents: 10_000, ...SEM_COMISSAO },
    )

    expect(r.costCents).toBe(11_000)
    expect(r.profitCents).toBe(-1_000)
    // −10%, com o sinal preservado. Truncar para zero esconderia exatamente o
    // caso que a pergunta comercial da issue #114 precisa que apareça.
    expect(r.profitPercent).toBe(-100_000)
  })
})
