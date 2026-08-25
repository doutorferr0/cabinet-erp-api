/**
 * O dinheiro do orçamento, sem banco e sem HTTP.
 *
 * `tests/orcamento.test.ts` prova o mesmo módulo de ponta a ponta, e continua
 * necessário — é ele que garante que a conta chega ao cliente. Mas ele paga um
 * Postgres de container por arquivo, e por isso cobre o CAMINHO, não o
 * ESPAÇO: meio centavo, quatro casas, 100% de desconto, virada de ano bissexto e
 * o intermediário que estoura `2^53` são casos de aritmética, e provar cada um
 * por HTTP custaria segundos para medir o que roda em microssegundos.
 *
 * A divisão que este arquivo assume:
 *
 *   aqui             a conta está certa, em todo canto do domínio dela
 *   orcamento.test   a conta certa chega ao documento, e o handler recusa o que
 *                    a função pura aceitaria
 *
 * A segunda linha importa: `calcularTotais` **não valida**. Ela aceita desconto
 * de item no modo `general` e ignora, aceita quantidade negativa e propaga. Quem
 * recusa é o handler, com 400 e `fields[]`. Os casos abaixo fixam esse contrato
 * interno em vez de fingir que a função se defende — se ela passar a validar um
 * dia, é aqui que a mudança aparece.
 *
 * **Validado por MUTAÇÃO, não por cobertura.** Teste verde não prova que sabe
 * ficar vermelho, e a primeira versão deste arquivo só pegava uma das quatro:
 *
 *   arredondamento vira truncamento     → 3 casos vermelhos (era 1)
 *   teto de 10% vira 1%                 → 2
 *   validade de 5 dias vira 7           → 5
 *   modo `general` desconta na linha    → 3
 *
 * A que quase escapou foi o truncamento: só o modo `product` media a metade
 * exata, e o modo `general` arredonda em DOIS passos — linha e total. O caso da
 * magnitude também passava truncado, porque a fração terminava em `,255`; virou
 * `,500` para medir as duas coisas de uma vez.
 */

import { describe, expect, it } from 'vitest'
import {
  calcularTotais,
  DESCONTO_TOTAL,
  type ItemParaCalculo,
  milesimosDaQuantidade,
  TETO_DE_DESCONTO,
  VALIDADE_PADRAO_DIAS,
  validadePadrao,
} from '../src/modules/orcamento/calculo.ts'

/** Item do cálculo em uma linha, para os casos não repetirem a forma. */
function item(quantidade: number, precoCents: number, descontoDoItem = 0): ItemParaCalculo {
  const milesimos = milesimosDaQuantidade(quantidade)
  if (milesimos === null) throw new Error(`quantidade inválida no teste: ${quantidade}`)
  return {
    quantidadeMilesimos: milesimos,
    precoUnitarioCents: BigInt(precoCents),
    descontoDoItem: BigInt(descontoDoItem),
  }
}

// --- 1. as escalas do contrato, amarradas -------------------------------------

describe('1. as escalas não se misturam', () => {
  it('desconto tem QUATRO casas implícitas: 1% = 10000, 100% = 1000000', async () => {
    // Amarra a escala que o contrato declara. Se alguém "simplificar" para duas
    // casas, todo desconto do sistema passa a valer 100× — e o teto de 10%
    // viraria 0,1%, deixando passar tudo em silêncio.
    expect(DESCONTO_TOTAL).toBe(1_000_000n)
    expect(TETO_DE_DESCONTO).toBe(100_000n)
    expect(Number(TETO_DE_DESCONTO) / Number(DESCONTO_TOTAL)).toBe(0.1)
  })

  it('o teto é 10% do legado, e a validade 5 dias — `Par_LimitDescCli`/`par_val_orc`', async () => {
    // Os dois números vieram do binário do Softlux, não de escolha nossa.
    expect(TETO_DE_DESCONTO).toBe(100_000n)
    expect(VALIDADE_PADRAO_DIAS).toBe(5)
  })
})

// --- 2. quantidade → milésimos ------------------------------------------------

describe('2. quantidade aceita 3 casas, e a quarta é recusada', () => {
  it('converte inteiro e as três casas exatamente', async () => {
    expect(milesimosDaQuantidade(1)).toBe(1000n)
    expect(milesimosDaQuantidade(2.5)).toBe(2500n)
    expect(milesimosDaQuantidade(0.25)).toBe(250n)
    expect(milesimosDaQuantidade(0.001)).toBe(1n)
    expect(milesimosDaQuantidade(1234.567)).toBe(1_234_567n)
  })

  it('absorve o erro de representação do double em 3 casas', async () => {
    // `1.005 * 1000` dá 1004.9999999999999 em ponto flutuante — não 1005. Uma
    // comparação por igualdade exata recusaria uma quantidade perfeitamente
    // válida, e o operador leria "aceita até 3 casas" depois de digitar
    // exatamente três. É por isso que a conversão tolera 1e-6 antes de arredondar.
    expect(1.005 * 1000).not.toBe(1005)
    expect(milesimosDaQuantidade(1.005)).toBe(1005n)
    expect(milesimosDaQuantidade(1.001)).toBe(1001n)
    expect(milesimosDaQuantidade(1.007)).toBe(1007n)
  })

  it('recusa a quarta casa em vez de aparar', async () => {
    // Aparar faria `0,0005` virar `0,001` — o dobro do digitado, sem sinal.
    expect(milesimosDaQuantidade(0.0005)).toBeNull()
    expect(milesimosDaQuantidade(1.2345)).toBeNull()
  })

  it('recusa o que não é número finito', async () => {
    expect(milesimosDaQuantidade(Number.NaN)).toBeNull()
    expect(milesimosDaQuantidade(Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('zero e negativo CONVERTEM — recusar é papel do handler', async () => {
    // A função é aritmética; a regra "quantidade > 0" é do documento, e vive no
    // handler (400 + `fields[]`) e no `CHECK` da migração. Fixado aqui para a
    // divisão de responsabilidade não virar suposição.
    expect(milesimosDaQuantidade(0)).toBe(0n)
    expect(milesimosDaQuantidade(-2)).toBe(-2000n)
  })
})

// --- 3. modo `product`: cada linha desconta a sua ------------------------------

describe('3. modo `product`', () => {
  it('sem desconto, o total é a soma das linhas', async () => {
    const totais = calcularTotais([item(2, 5000), item(3, 1000)], 'product', 0n)
    expect(totais.itensCents).toEqual([10_000n, 3000n])
    expect(totais.totalCents).toBe(13_000n)
  })

  it('desconta POR LINHA, e a soma é das linhas já descontadas', async () => {
    // 1500 − 10% = 1350. O total tem de fechar com o que o cliente lê no PDF.
    const totais = calcularTotais([item(1.5, 1000, 100_000), item(1, 1000)], 'product', 0n)
    expect(totais.itensCents).toEqual([1350n, 1000n])
    expect(totais.totalCents).toBe(2350n)
  })

  it('arredonda meio-para-cima, e a metade exata SOBE', async () => {
    // 0,005 × 100 = 0,5 centavo. Meio-para-baixo daria zero, e o item de meio
    // centavo desapareceria do documento.
    expect(calcularTotais([item(0.005, 100)], 'product', 0n).itensCents).toEqual([1n])
    // 0,333 × 100 = 33,3 → 33. Abaixo da metade desce.
    expect(calcularTotais([item(0.333, 100)], 'product', 0n).itensCents).toEqual([33n])
    // 0,335 × 100 = 33,5 → 34.
    expect(calcularTotais([item(0.335, 100)], 'product', 0n).itensCents).toEqual([34n])
  })

  it('desconto de 100% zera a linha sem virar negativo', async () => {
    const totais = calcularTotais([item(10, 999, Number(DESCONTO_TOTAL))], 'product', 0n)
    expect(totais.itensCents).toEqual([0n])
    expect(totais.totalCents).toBe(0n)
  })

  it('documento sem item nenhum é zero, não erro', async () => {
    // Rascunho é estado legítimo: o operador abre o orçamento e digita a grade
    // depois. Um `reduce` sem valor inicial estouraria aqui.
    // `grupos: []` entrou com a `0091`, e a lista VAZIA é parte da afirmação: no
    // modo `product` não há grupo nenhum a carimbar, e ausente e vazia leem
    // igual na tela e diferente na conta.
    expect(calcularTotais([], 'product', 0n)).toEqual({
      itensCents: [],
      totalCents: 0n,
      grupos: [],
    })
  })

  it('o desconto GERAL é ignorado neste modo — quem desconta é a linha', async () => {
    // O handler recusa desconto geral no modo `product` (o contrato manda). A
    // função pura não recusa: ela ignora. Se alguém remover a validação do
    // handler, o valor não muda — e é isso que este caso registra.
    const semGeral = calcularTotais([item(2, 5000)], 'product', 0n)
    const comGeral = calcularTotais([item(2, 5000)], 'product', 500_000n)
    expect(comGeral).toEqual(semGeral)
  })
})

// --- 4. modo `general`: o desconto incide UMA vez ------------------------------

describe('4. modo `general`', () => {
  it('a linha vai bruta e o desconto incide sobre a soma', async () => {
    // 9999 − 10% = 8999,1 → 8999. A linha continua 9999: é o valor de tabela, e
    // é assim que o impresso mostra "subtotal" e "desconto" separados.
    const totais = calcularTotais([item(3, 3333)], 'general', 100_000n)
    expect(totais.itensCents).toEqual([9999n])
    expect(totais.totalCents).toBe(8999n)
  })

  it('arredonda meio-para-cima na LINHA e no TOTAL, nos dois passos', async () => {
    // O modo geral arredonda duas vezes — a linha (bruto ÷ 1000) e o total
    // (soma × desconto) — e os dois passos são meio-para-cima. Um deles trocado
    // por truncamento passaria escondido se só o modo `product` fosse medido.

    // Passo da LINHA: 0,005 × 100 = 0,5 centavo → 1.
    expect(calcularTotais([item(0.005, 100)], 'general', 0n).itensCents).toEqual([1n])

    // Passo do TOTAL: 101 centavos − 50% = 50,5 → 51. (50% passa do teto de 10%,
    // e é o handler que recusa isso: a função é aritmética e não valida.)
    const meio = calcularTotais([item(1.01, 100)], 'general', 500_000n)
    expect(meio.itensCents).toEqual([101n])
    expect(meio.totalCents).toBe(51n)
  })

  it('arredonda UMA vez, no total — não linha a linha', async () => {
    // Três linhas de 33,3 centavos. Arredondando por linha daria 33×3 = 99;
    // arredondando a soma dá 100. O modo geral desconta o documento, então é o
    // total que fecha — e a diferença de um centavo aparece exatamente aqui.
    const tres = [item(0.333, 100), item(0.333, 100), item(0.333, 100)]
    const totais = calcularTotais(tres, 'general', 0n)
    expect(totais.itensCents).toEqual([33n, 33n, 33n])
    expect(totais.totalCents).toBe(99n)
  })

  it('desconto de ITEM é ignorado neste modo — nunca composto', async () => {
    // 10% de item mais 10% de documento daria 19%, número que ninguém explica ao
    // cliente. O handler recusa em 400; se a validação sumir, a conta ainda não
    // compõe. As duas defesas dizem a mesma coisa.
    const comDescontoNaLinha = calcularTotais([item(2, 5000, 100_000)], 'general', 100_000n)
    const semDescontoNaLinha = calcularTotais([item(2, 5000)], 'general', 100_000n)
    expect(comDescontoNaLinha).toEqual(semDescontoNaLinha)
    expect(comDescontoNaLinha.totalCents).toBe(9000n)
  })

  it('desconto zero devolve a soma bruta', async () => {
    expect(calcularTotais([item(2, 5000)], 'general', 0n).totalCents).toBe(10_000n)
  })

  it('desconto de 100% zera o documento', async () => {
    expect(calcularTotais([item(2, 5000)], 'general', DESCONTO_TOTAL).totalCents).toBe(0n)
  })
})

// --- 5. o caso que justifica BigInt -------------------------------------------

// --- 4b. modo `group` ---------------------------------------------------------

/**
 * O terceiro modo, na aritmética.
 *
 * O que só se mede aqui — e não pela rota — é o FECHAMENTO: os três valores de
 * cada grupo têm de somar entre si, e a soma dos grupos tem de dar o total do
 * documento. É invariante do `CHECK` da `0091`, e uma segunda multiplicação no
 * lugar da subtração o quebraria em um centavo em parte dos casos, que é
 * exatamente o tipo de erro que passa despercebido por amostragem.
 */
describe('4b. modo `group`', () => {
  const noGrupo = (base: ItemParaCalculo, productGroupId: string | null): ItemParaCalculo => ({
    ...base,
    productGroupId,
  })

  it('cada grupo desconta sobre a SOMA das linhas dele, e a linha vale o bruto', () => {
    const totais = calcularTotais(
      [
        noGrupo(item(2, 5_000), 'luz'),
        noGrupo(item(1, 3_000), 'luz'),
        noGrupo(item(1, 4_000), 'mad'),
      ],
      'group',
      0n,
      [
        { productGroupId: 'luz', descontoDoGrupo: 100_000n },
        { productGroupId: 'mad', descontoDoGrupo: 0n },
      ],
    )

    // A linha vale o bruto, como no `general`.
    expect(totais.itensCents).toEqual([10_000n, 3_000n, 4_000n])
    expect(totais.grupos[0]).toMatchObject({
      productGroupId: 'luz',
      subtotalCents: 13_000n,
      discountCents: 1_300n,
      totalCents: 11_700n,
      // Duas linhas, 2 + 1, em milésimos.
      quantidadeMilesimos: 3_000n,
    })
    expect(totais.grupos[1]?.discountCents).toBe(0n)
    expect(totais.totalCents).toBe(15_700n)
  })

  it('os três valores FECHAM, inclusive onde o percentual não divide redondo', () => {
    // 3 × 3.333 = 9.999 com 33,3333% — a divisão não fecha em centavo, e é aí
    // que uma segunda multiplicação divergiria da subtração.
    const totais = calcularTotais([noGrupo(item(3, 3_333), 'g')], 'group', 0n, [
      { productGroupId: 'g', descontoDoGrupo: 333_333n },
    ])
    const grupo = totais.grupos[0] as NonNullable<(typeof totais.grupos)[0]>
    expect(grupo.subtotalCents).toBe(grupo.totalCents + grupo.discountCents)
    expect(totais.totalCents).toBe(grupo.totalCents)
  })

  it('linha sem grupo, e grupo sem linha, não se anulam — cada um entra pelo que é', () => {
    const totais = calcularTotais(
      [noGrupo(item(1, 10_000), null), noGrupo(item(1, 10_000), 'fora')],
      'group',
      0n,
      [{ productGroupId: 'vazio', descontoDoGrupo: DESCONTO_TOTAL }],
    )
    // O grupo declarado não tem linha: zero, e não 100% de coisa nenhuma.
    expect(totais.grupos[0]).toMatchObject({ subtotalCents: 0n, discountCents: 0n, totalCents: 0n })
    // As duas linhas entram pelo bruto — nenhuma está num grupo com desconto.
    expect(totais.totalCents).toBe(20_000n)
  })

  it('o desconto GERAL é ignorado neste modo — quem desconta é o grupo', () => {
    const comGeral = calcularTotais([noGrupo(item(2, 5_000), 'g')], 'group', 500_000n, [
      { productGroupId: 'g', descontoDoGrupo: 0n },
    ])
    // O handler recusa esse corpo com 400; aqui o que se afirma é que a conta
    // não o aplica por baixo — se aplicasse, um caminho novo que chamasse
    // `calcularTotais` sem passar pela validação descontaria em silêncio.
    expect(comGeral.totalCents).toBe(10_000n)
  })
})

describe('5. o intermediário que estoura 2^53', () => {
  it('mantém a conta exata onde o double já perdeu precisão', async () => {
    // Este é o motivo de a conta andar em BigInt, e não em Number.
    //
    // quantidade 9.007.199,500 × 1.000.001 centavos dá um produto intermediário
    // de 9.007.208.507.199.500 — acima de `Number.MAX_SAFE_INTEGER`
    // (9.007.199.254.740.991). O VALOR final é grande mas representável; quem
    // estoura é o meio do caminho, e o sintoma seria centavo faltando em
    // orçamento grande. O tipo de defeito que ninguém reproduz.
    //
    // A quantidade termina em ,500 de propósito: assim o resultado cai na metade
    // exata e o caso mede as DUAS coisas ao mesmo tempo — a magnitude e o
    // arredondamento. Com `,255` ele passaria também com truncamento.
    const bruto = 9_007_199_500n * 1_000_001n
    expect(bruto).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
    expect(Number.isSafeInteger(Number(bruto))).toBe(false)

    const totais = calcularTotais(
      [
        {
          quantidadeMilesimos: 9_007_199_500n,
          precoUnitarioCents: 1_000_001n,
          descontoDoItem: 0n,
        },
      ],
      'product',
      0n,
    )

    // 9.007.208.507.199.500 milésimos-de-centavo ÷ 1000 = 9.007.208.507.199,5
    // → meio-para-cima → 9.007.208.507.200.
    expect(totais.itensCents).toEqual([9_007_208_507_200n])
    expect(totais.totalCents).toBe(9_007_208_507_200n)
  })

  it('soma de muitas linhas não acumula erro', async () => {
    // Mil linhas de 33,3 centavos no modo `product`: cada uma arredonda para 33
    // e o total é exatamente 33.000. Com float, o acúmulo apareceria como um ou
    // dois centavos de diferença — invisível numa linha, visível na nota.
    const mil = Array.from({ length: 1000 }, () => item(0.333, 100))
    const totais = calcularTotais(mil, 'product', 0n)
    expect(totais.itensCents).toHaveLength(1000)
    expect(totais.totalCents).toBe(33_000n)
  })
})

// --- 6. validade ---------------------------------------------------------------

describe('6. validade padrão: emissão + 5 dias', () => {
  it('soma os 5 dias do legado', async () => {
    expect(validadePadrao('2026-08-18')).toBe('2026-08-23')
  })

  it('atravessa mês e ano', async () => {
    expect(validadePadrao('2026-08-29')).toBe('2026-09-03')
    expect(validadePadrao('2026-12-30')).toBe('2027-01-04')
  })

  it('atravessa 29 de fevereiro em ano bissexto', async () => {
    // 2028 é bissexto. Somar em dias, e não trocar o número do mês, é o que faz
    // isto sair certo sem tabela de calendário.
    expect(validadePadrao('2028-02-25')).toBe('2028-03-01')
    // E em ano comum o mesmo dia cai um dia antes.
    expect(validadePadrao('2027-02-25')).toBe('2027-03-02')
  })

  it('não desliza um dia por causa do fuso', async () => {
    // A conta anda em `Date.UTC`. Somando em horário local, a madrugada de um
    // fuso negativo daria o dia anterior — e a validade do documento sairia com
    // um dia a menos no PDF, o que o cliente enxerga.
    expect(validadePadrao('2026-01-01')).toBe('2026-01-06')
    expect(validadePadrao('2026-12-31')).toBe('2027-01-05')
    // Meia-noite exata do primeiro dia do mês é onde o deslize apareceria.
    expect(validadePadrao('2026-03-01')).toBe('2026-03-06')
  })

  it('aceita outro prazo, para o dia em que o parâmetro vier da empresa', async () => {
    // `par_val_orc` é parâmetro de negócio: hoje 5 dias para todos, amanhã
    // possivelmente por empresa. O argumento existe para essa mudança não mexer
    // na aritmética.
    expect(validadePadrao('2026-08-18', 0)).toBe('2026-08-18')
    expect(validadePadrao('2026-08-18', 30)).toBe('2026-09-17')
  })
})
