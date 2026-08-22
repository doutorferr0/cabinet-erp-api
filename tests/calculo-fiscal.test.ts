/**
 * O imposto do item, sem banco e sem HTTP.
 *
 * Mesma divisão de `tests/calculo-do-orcamento.test.ts`: aqui a conta está certa
 * em todo canto do domínio dela; `tests/fiscal.test.ts` prova que a regra CERTA
 * é encontrada no banco, sob RLS.
 *
 * ## O que esta bateria NÃO é — e isto é o mais importante do arquivo
 *
 * **Ela não é o teste de ouro do contador.** Ela prova que, DADA uma regra, a
 * aritmética fecha: escala de 4 casas, arredondamento meio-para-cima, ST
 * abatendo o próprio, magnitude que estoura `2^53`. Ela não prova — e não tem
 * como provar — que a regra escolhida para uma operação real é a regra certa:
 * CST, MVA, redução de base, DIFAL e creditamento são decisão fiscal, e a
 * pergunta #5 do hub ("há contador para validar CBS/IBS?") segue em aberto.
 *
 * As alíquotas usadas abaixo são REDONDAS de propósito (18%, 12%, 40% de MVA) e
 * não vieram de tabela nenhuma. As únicas com procedência são as do período de
 * teste de 2026 — **CBS 0,9% e IBS 0,1%**, dado público registrado em
 * `topicos/conformidade-fiscal-br.md` —, e mesmo essas entram como ordem de
 * grandeza, não como regra aplicável.
 *
 * Enquanto o contador não entrar, a issue #113 fica ABERTA. Uma bateria verde
 * aqui não a fecha.
 *
 * ## O que foi escolhido para medir, e por quê
 *
 * Cada caso abaixo existe para matar uma mutação plausível deste módulo:
 *
 *   arredondamento vira truncamento     → a metade exata, em duas magnitudes
 *   redução de base vira redução de alíquota → base reduzida com alíquota cheia
 *   ST esquece de abater o próprio      → o caso da MVA
 *   ST negativa vira crédito            → alíquota interna menor que a própria
 *   nulo deixa de ser zero              → regra que só fala da Reforma
 *   ICMS entra no aproximado            → o total que vai para a tela
 *   soma recalcula sobre a base         → duas linhas que fecham por linha
 */

import { describe, expect, it } from 'vitest'
import {
  calcularImpostosDoItem,
  PERCENTUAL_TOTAL,
  type RegraFiscal,
  somarImpostos,
} from '../src/modules/fiscal/calculo.ts'

/** 1% na escala da casa, para os casos abaixo se lerem em percentual. */
const PONTO = 10_000

const NADA: RegraFiscal = {}

describe('calcularImpostosDoItem', () => {
  it('aplica a alíquota sobre a base do item', () => {
    // R$ 100,00 a 18% = R$ 18,00. O caso mais simples que existe, e ele fixa a
    // ESCALA: se alguém trocar 1_000_000 por 100 na constante, este caso morre.
    const imposto = calcularImpostosDoItem(10_000n, { icmsRate: 18 * PONTO })

    expect(imposto.icmsBaseCents).toBe(10_000n)
    expect(imposto.icmsCents).toBe(1_800n)
  })

  it('arredonda meio-para-cima, e não trunca', () => {
    // R$ 0,05 a 10% = 0,5 centavo. Meio-para-cima dá 1; truncar daria 0.
    // Um centavo por linha é exatamente o erro que ninguém reproduz e que faz o
    // rodapé do PDF discordar da grade.
    expect(calcularImpostosDoItem(5n, { icmsRate: 10 * PONTO }).icmsCents).toBe(1n)
  })

  it('mantém a precisão quando o produto intermediário passa de 2^53', () => {
    // R$ 1.000.000.000,25 a 18%. O produto (base × escala) passa de 9,0e15 —
    // acima do inteiro seguro do double — enquanto o RESULTADO ainda é pequeno.
    // Em `Number`, a fração se perderia antes da divisão e o valor sairia certo
    // por acaso ou errado sem sinal. A fração termina em `,5` de propósito: mede
    // a magnitude e o arredondamento no mesmo caso.
    const imposto = calcularImpostosDoItem(100_000_000_025n, { icmsRate: 18 * PONTO })

    expect(imposto.icmsCents).toBe(18_000_000_005n)
  })

  it('reduz a BASE, e não a alíquota', () => {
    // R$ 100,00 com 30% de redução de base, a 18%: a base cai para R$ 70,00 e o
    // imposto é R$ 12,60. Quem confundir os dois conceitos e aplicar 30% sobre a
    // alíquota chegaria a 12,6% sobre R$ 100,00 — o MESMO número, e é por isso
    // que este caso confere a BASE também. Os dois só coincidem quando não há ST
    // no meio, e aí a diferença aparece na base da substituição.
    const imposto = calcularImpostosDoItem(10_000n, {
      icmsRate: 18 * PONTO,
      icmsBaseReduction: 30 * PONTO,
    })

    expect(imposto.icmsBaseCents).toBe(7_000n)
    expect(imposto.icmsCents).toBe(1_260n)
  })

  it('a ST acresce a MVA e abate o ICMS próprio', () => {
    // R$ 100,00, ICMS 18% = R$ 18,00. MVA de 40% leva a base a R$ 140,00 e o
    // imposto da substituição a R$ 25,20; o devido é a diferença, R$ 7,20.
    // Sem o abatimento, sairia R$ 25,20 — cobrando o trecho inicial duas vezes.
    const imposto = calcularImpostosDoItem(10_000n, {
      icmsRate: 18 * PONTO,
      icmsStMva: 40 * PONTO,
      icmsStRate: 18 * PONTO,
    })

    expect(imposto.icmsStBaseCents).toBe(14_000n)
    expect(imposto.icmsStCents).toBe(720n)
  })

  it('ST que daria negativo é zero, não crédito', () => {
    // Alíquota interna (10%) menor que a da operação própria (18%): a conta dá
    // negativo. ST negativa não vira crédito na nota — vira zero. Deixar passar
    // faria o total de impostos DIMINUIR ao acrescentar um tributo.
    const imposto = calcularImpostosDoItem(10_000n, {
      icmsRate: 18 * PONTO,
      icmsStMva: 10 * PONTO,
      icmsStRate: 10 * PONTO,
    })

    expect(imposto.icmsStCents).toBe(0n)
  })

  it('trata alíquota nula como zero, sem quebrar', () => {
    // Regra que só fala da Reforma é regra legítima — é o que sobra no fim da
    // transição. E o oposto (só o regime legado) é o que existe hoje.
    const soReforma = calcularImpostosDoItem(10_000n, { ibsRate: 1 * PONTO })

    expect(soReforma.icmsCents).toBe(0n)
    expect(soReforma.icmsStCents).toBe(0n)
    expect(soReforma.ipiCents).toBe(0n)
    expect(soReforma.ibsCents).toBe(100n)

    // E a regra VAZIA não é erro: é o produto sem nada declarado ainda.
    expect(calcularImpostosDoItem(10_000n, NADA).aproximadoCents).toBe(0n)
  })

  it('calcula IBS e CBS nas taxas-teste de 2026', () => {
    // CBS 0,9% e IBS 0,1% sobre R$ 1.000,00 — as únicas alíquotas deste arquivo
    // com procedência (`topicos/conformidade-fiscal-br.md`), e ainda assim aqui
    // como ordem de grandeza, não como regra aplicável.
    const imposto = calcularImpostosDoItem(100_000n, {
      cbsRate: 9_000,
      ibsRate: 1_000,
    })

    expect(imposto.cbsCents).toBe(900n)
    expect(imposto.ibsCents).toBe(100n)
  })

  it('o valor aproximado soma o que ACRESCE, e deixa o ICMS próprio de fora', () => {
    // O campo da Lei 12.741/2012 que o documento mostra ao cliente. ICMS é
    // imposto por dentro — já está no preço —, então somá-lo cobraria duas
    // vezes na tela. ST, IPI, IBS e CBS acrescem e entram.
    const imposto = calcularImpostosDoItem(10_000n, {
      icmsRate: 18 * PONTO,
      icmsStMva: 40 * PONTO,
      icmsStRate: 18 * PONTO,
      ipiRate: 5 * PONTO,
      ibsRate: 1_000,
      cbsRate: 9_000,
    })

    // ST 720 + IPI 500 + IBS 10 + CBS 90 = 1320. O ICMS de 1800 fica fora.
    expect(imposto.icmsCents).toBe(1_800n)
    expect(imposto.aproximadoCents).toBe(1_320n)
  })

  it('100% de alíquota é a escala inteira', () => {
    // Fixa a constante pelo outro extremo: `PERCENTUAL_TOTAL` é 100%, não 10.000%
    // nem 1%. É o caso que mata a troca da escala por uma "parecida".
    const imposto = calcularImpostosDoItem(10_000n, { icmsRate: Number(PERCENTUAL_TOTAL) })

    expect(imposto.icmsCents).toBe(10_000n)
  })
})

describe('somarImpostos', () => {
  it('soma os valores JÁ ARREDONDADOS de cada linha', () => {
    // Duas linhas de R$ 0,05 a 10%: cada uma arredonda para 1 centavo, e o total
    // é 2. Quem recalculasse sobre a soma das bases (R$ 0,10 a 10% = 1 centavo)
    // chegaria a 1 — e o rodapé discordaria da grade, que é o que o cliente vê
    // impresso. A linha manda.
    const linha = calcularImpostosDoItem(5n, { icmsRate: 10 * PONTO })
    const total = somarImpostos([linha, linha])

    expect(linha.icmsCents).toBe(1n)
    expect(total.icmsCents).toBe(2n)
    expect(total.icmsBaseCents).toBe(10n)
  })

  it('documento sem item nenhum soma zero, e não quebra', () => {
    const vazio = somarImpostos([])

    expect(vazio.icmsCents).toBe(0n)
    expect(vazio.aproximadoCents).toBe(0n)
  })
})
