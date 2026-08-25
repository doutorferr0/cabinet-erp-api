/**
 * A CONFERÊNCIA — o dado do legado julgando o código do Cabinet, e não o inverso.
 *
 * `indice_preco.csv` é raro entre dumps: ele guarda a ENTRADA e a SAÍDA da mesma
 * conta. `Ipr_vl_Tabela` de um lado; `Ipr_vl_Custo`, `Ipr_vl_venda`, `Ipr_vl_Lucro`
 * e `Ipr_Lucro` do outro, gravados pela `CalcularProduto` do Softlux ao longo de
 * onze anos de operação. São 376 casos que o próprio sistema conferiu.
 *
 * Este arquivo passa os 376 pela `calcularCusto` deste repositório e compara.
 * **Ele não reimplementa a aritmética** — importa a de `src/modules/precos/`, que
 * é a mesma que a rota usa. Uma cópia aqui mediria a cópia: as duas concordariam
 * uma com a outra e nenhuma com o legado.
 *
 * ## Por que isto é um passo do ETL e não um caso de `tests/`
 *
 * `tests/precos-custo.test.ts` já tem dois casos de ouro, e ele os COPIOU para
 * dentro do arquivo de propósito — a suíte não pode depender de um CSV que mora em
 * outro repositório, senão ela passa a medir o caminho de um arquivo. A varredura
 * completa é o oposto: ela só existe se a fonte estiver ali, e o lugar certo dela é
 * o ETL, que já exige a fonte para qualquer coisa que faça.
 *
 * Os dois se cobrem: a suíte prende dois casos para sempre, sem fonte externa; a
 * varredura mede os 376 quando alguém roda o ETL, que é exatamente quando o mapa
 * de colunas está sendo decidido. **É esta varredura que prova o MAPA** — se
 * `Cus_CreditoPIS` fosse ligado ao campo errado, os dois casos da suíte
 * continuariam verdes e aqui 41 ficariam vermelhos.
 *
 * ## Os 41 de 376, e por que os outros 335 não são falha
 *
 * `calcularCusto` devolve `excludesIcms: true` sempre: os SETE caminhos de
 * `Cus_TributacaoICMS` dependem da decisão do contador. Perfil que ramifica ICMS
 * tem, no legado, um custo que inclui uma parcela que a conta daqui não calcula —
 * comparar os dois mediria a lacuna, não a aritmética.
 *
 * Medido em 2026-08-24: **41 dos 41 casos sem ramo de ICMS reproduzem custo, lucro
 * e margem**. Os 335 restantes estão fora por decisão registrada.
 *
 * ## As duas linhas em que a margem "não bate", e o que elas são de verdade
 *
 * `Ipr_Lucro` é a margem, com quatro casas. Em 2 dos 41 o legado gravou o valor
 * arredondado a DUAS casas (`70,5900` onde a conta dá `70,5882`; `62,1300` onde dá
 * `62,1265`) — e nas outras 39 gravou as quatro. É precisão de gravação do legado,
 * não divergência de conta: o custo e o lucro em REAIS dessas mesmas duas linhas
 * batem ao centavo.
 *
 * A conferência conta as duas coisas separadas e nomeia as linhas, em vez de
 * escolher uma tolerância e chamar tudo de verde. Tolerância que some dentro de um
 * número agregado é como uma divergência de verdade passa despercebida depois.
 *
 * ## A VENDA tem DOIS ramos no legado, e este repositório implementou o raro
 *
 * `CalcularProduto` (repo do front, `docs/legado/schema/bdprincipal-rotinas.sql`,
 * linhas 3800-3806), copiada aqui palavra por palavra:
 *
 * ```sql
 * if @Ipr_Indice > 0
 * BEGIN
 *  if  @Cus_cambio > 0
 *  set @vlvenda = round((@vl_com_desc * @Ipr_Indice),2)
 *  else set @vlvenda = round((@Pre_Tabela * @Ipr_Indice),2)
 *  end
 *  else set @vlvenda = 0
 * ```
 *
 * `@vl_com_desc` é o líquido (cascata + créditos); `@Pre_Tabela` é o preço de
 * lista cru. **`precoDeVenda` em `src/modules/precos/calculo.ts` implementa o
 * primeiro ramo**, e o primeiro ramo é o de CÂMBIO — importação. `Cus_Cambio` está
 * VAZIO nos 385 perfis do cadastro real: o ramo implementado nunca roda.
 *
 * O dado diz o mesmo, sozinho. Em 354 dos 376 índices o perfil não tem cascata nem
 * crédito, e ali líquido = tabela: os dois ramos dão o mesmo número e não separam
 * nada. Nas 22 linhas em que o perfil TEM cascata, `Ipr_vl_venda` segue o ramo da
 * TABELA em 22 de 22 — nenhuma segue o do líquido, e a diferença não é sutil:
 * `ITESTE` vendeu a R$ 252,00, e o ramo do líquido daria R$ 86,91.
 *
 * Por isso esta conferência mede **os dois ramos, sempre**, e não só o que o código
 * de hoje faz. Uma conferência que só exercita o caminho implementado concorda com
 * ele por construção.
 *
 * **O conserto não cabe nesta issue** e não é de uma linha: o ramo certo depende de
 * `Cus_cambio`, que não tem coluna em `cost_profiles`, e mudar `precoDeVenda` muda
 * o preço que a rota publica. Zona desta issue é `scripts/etl/**`. O que fica aqui
 * é a MEDIÇÃO, rodando a cada execução do ETL — para o número não envelhecer calado.
 */

import { precoDeVenda } from '../../src/modules/precos/calculo.ts'
import { calcularCusto, type PerfilDeCusto } from '../../src/modules/precos/custo.ts'
import type { FonteDePrecos } from './legado-precos.ts'
import {
  centavos,
  type PerfilTraduzido,
  quatroCasas,
  type RelatorioDePrecos,
  temRamoDeIcms,
} from './mapa-precos.ts'

/**
 * O perfil traduzido, no formato que a conta lê.
 *
 * A ponte é feita pelos nomes de COLUNA do banco, que é o que `percentuais`
 * carrega: assim, uma coluna renomeada na migração quebra aqui em vez de virar um
 * zero silencioso. `?? 0` é o `DEFAULT 0` da tabela, escrito uma vez.
 */
export function perfilParaCalculo(perfil: PerfilTraduzido): PerfilDeCusto {
  const p = (coluna: string): number => perfil.percentuais.get(coluna) ?? 0
  return {
    discount1Percent: p('discount1_percent'),
    discount2Percent: p('discount2_percent'),
    discount3Percent: p('discount3_percent'),
    discount4Percent: p('discount4_percent'),
    ipiPercent: p('ipi_percent'),
    packagingPercent: p('packaging_percent'),
    financialPercent: p('financial_percent'),
    freightPercent: p('freight_percent'),
    otherPercent: p('other_percent'),
    simplesPercent: p('simples_percent'),
    cardPercent: p('card_percent'),
    fixedCostPercent: p('fixed_cost_percent'),
    costDiscountPercent: p('cost_discount_percent'),
    icmsCreditPercent: p('icms_credit_percent'),
    pisCreditPercent: p('pis_credit_percent'),
    cofinsCreditPercent: p('cofins_credit_percent'),
    freightInPurchase: perfil.freteNaCompra,
  }
}

export type Divergencia = {
  fornecedor: string
  descricao: string
  campo: 'custo' | 'lucro' | 'margem' | 'venda'
  esperado: number
  obtido: number
}

export type Conferencia = {
  /** Linhas com os cinco valores legíveis e perfil resolvido. */
  comparaveis: number
  /** Destas, as que não ramificam ICMS — os casos de ouro. */
  ouro: number
  custoAoCentavo: number
  lucroAoCentavo: number
  margemExata: number
  /** Margem que só bate quando se aceita o arredondamento a 2 casas do legado. */
  margemA2Casas: number
  /** As linhas do parágrafo acima, nomeadas. */
  margemArredondadaPeloLegado: Divergencia[]
  /** Divergências de verdade — as que precisam de explicação. */
  divergencias: Divergencia[]
  /** Fora do escopo: ramificam ICMS. Contadas, e quantas batem assim mesmo. */
  comRamoDeIcms: number
  comRamoQueBatem: number
  /** Linhas com índice e tabela legíveis — o denominador dos dois ramos. */
  vendaComparaveis: number
  /** O ramo que `precoDeVenda` implementa: `round(líquido × índice)`. */
  vendaPorLiquido: number
  vendaPorLiquidoAteUmCentavo: number
  /** O ramo que a proc usa quando `Cus_cambio = 0`, que é sempre: tabela × índice. */
  vendaPorTabela: number
  vendaPorTabelaAteUmCentavo: number
  /** Linhas em que o perfil tem cascata ou crédito — as únicas que separam os ramos. */
  vendaComCascata: number
  vendaComCascataPorLiquido: number
  vendaComCascataPorTabela: number
  /** As maiores divergências do ramo implementado hoje, nomeadas. */
  vendaDivergente: Divergencia[]
}

/** O legado gravou a margem com duas casas nesta linha? */
function arredondadaA2Casas(esperado: number, obtido: number): boolean {
  return esperado % 100 === 0 && Math.round(obtido / 100) * 100 === esperado
}

/**
 * A varredura. Roda sobre TODOS os índices lidos, inclusive os que a carga deixa
 * de fora por `uq_price_indexes_supplier`: a restrição é sobre o que cabe no
 * banco, e não tem nada a ver com a conta estar certa. Medir só os 132 que entram
 * jogaria fora dois terços da evidência.
 */
export function conferirContraOLegado(
  fonte: FonteDePrecos,
  relatorio: RelatorioDePrecos,
): Conferencia {
  const porCodigo = new Map<string, PerfilTraduzido>()
  for (const p of relatorio.perfis) {
    // Código repetido não entra no índice de busca: `traduzirPrecos` já rejeitou
    // os índices que apontariam para ele, e escolher um aqui contradiria aquilo.
    if (porCodigo.has(p.codigoLegado)) porCodigo.delete(p.codigoLegado)
    else porCodigo.set(p.codigoLegado, p)
  }

  const r: Conferencia = {
    comparaveis: 0,
    ouro: 0,
    custoAoCentavo: 0,
    lucroAoCentavo: 0,
    margemExata: 0,
    margemA2Casas: 0,
    margemArredondadaPeloLegado: [],
    divergencias: [],
    comRamoDeIcms: 0,
    comRamoQueBatem: 0,
    vendaComparaveis: 0,
    vendaPorLiquido: 0,
    vendaPorLiquidoAteUmCentavo: 0,
    vendaPorTabela: 0,
    vendaPorTabelaAteUmCentavo: 0,
    vendaComCascata: 0,
    vendaComCascataPorLiquido: 0,
    vendaComCascataPorTabela: 0,
    vendaDivergente: [],
  }

  for (const linha of fonte.indices) {
    const perfil = porCodigo.get((linha.Ipr_custo ?? '').trim())
    if (!perfil) continue

    const tabela = centavos(linha.Ipr_vl_Tabela ?? '')
    const venda = centavos(linha.Ipr_vl_venda ?? '')
    const custoEsperado = centavos(linha.Ipr_vl_Custo ?? '')
    const lucroEsperado = centavos(linha.Ipr_vl_Lucro ?? '')
    const margemEsperada = quatroCasas(linha.Ipr_Lucro ?? '')
    const interna = quatroCasas(linha.Ipr_vl_com_inter ?? '')
    const externa = quatroCasas(linha.Ipr_vl_com_exter ?? '')
    const indice = quatroCasas(linha.Ipr_Indice ?? '')

    const ilegivel = [tabela, venda, custoEsperado].some(
      (v) => v === null || v === 'forma-desconhecida',
    )
    if (ilegivel) continue

    const fornecedor = (linha.for_codigo ?? '').trim()
    const descricao = (linha.Ipr_descricao ?? '').trim()
    const p = perfilParaCalculo(perfil)

    // --- a metade VENDA: os DOIS ramos da proc, medidos lado a lado ---
    //
    // O ramo da tabela é o mesmo `precoDeVenda` com a cascata e os créditos
    // ZERADOS: reaproveita o arredondamento meio-para-cima do repositório em vez
    // de escrever um segundo, que discordaria no centavo do meio e faria a
    // comparação medir a diferença entre os dois arredondamentos.
    if (typeof indice === 'number' && indice > 0 && typeof tabela === 'number') {
      r.vendaComparaveis++
      const fatores = {
        tablePriceCents: tabela,
        indexValue: indice,
        discount1Percent: p.discount1Percent,
        discount2Percent: p.discount2Percent,
        discount3Percent: p.discount3Percent,
        discount4Percent: p.discount4Percent,
        icmsCreditPercent: p.icmsCreditPercent,
        pisCreditPercent: p.pisCreditPercent,
        cofinsCreditPercent: p.cofinsCreditPercent,
      }
      const porLiquido = precoDeVenda(fatores)
      const porTabela = precoDeVenda({
        ...fatores,
        discount1Percent: 0,
        discount2Percent: 0,
        discount3Percent: 0,
        discount4Percent: 0,
        icmsCreditPercent: 0,
        pisCreditPercent: 0,
        cofinsCreditPercent: 0,
      })
      // `Ipr_vl_Tabela` é uma foto arredondada a 2 casas de um preço que o legado
      // guarda com 4 (`Preco_Produto.Pre_Tabela`), e a foto envelhece: a linha
      // registra a ÚLTIMA simulação, e o preço de lista andou depois. Por isso o
      // "até um centavo" é contado à parte — ele é ruído de foto, não de conta.
      if (porLiquido === venda) r.vendaPorLiquido++
      else if (Math.abs(porLiquido - (venda as number)) <= 1) r.vendaPorLiquidoAteUmCentavo++
      if (porTabela === venda) r.vendaPorTabela++
      else if (Math.abs(porTabela - (venda as number)) <= 1) r.vendaPorTabelaAteUmCentavo++

      // As linhas em que os dois ramos DIFEREM são as únicas que decidem. Sem
      // cascata nem crédito o líquido é a tabela, e os dois ramos concordam por
      // construção — contá-las como acerto do ramo implementado seria contar 354
      // empates como vitória.
      if (porLiquido !== porTabela) {
        r.vendaComCascata++
        if (porLiquido === venda) r.vendaComCascataPorLiquido++
        if (porTabela === venda) r.vendaComCascataPorTabela++
        r.vendaDivergente.push({
          fornecedor,
          descricao,
          campo: 'venda',
          esperado: venda as number,
          obtido: porLiquido,
        })
      }
    }

    // --- a metade CUSTO: só onde o ICMS não ramifica ---
    const resultado = calcularCusto(p, {
      tablePriceCents: tabela as number,
      netSaleCents: venda as number,
      internalCommissionPercent: typeof interna === 'number' ? interna : 0,
      externalCommissionPercent: typeof externa === 'number' ? externa : 0,
    })
    const bateCusto = resultado.costCents === custoEsperado
    const bateLucro = typeof lucroEsperado !== 'number' || resultado.profitCents === lucroEsperado
    const bateMargem =
      typeof margemEsperada !== 'number' || resultado.profitPercent === margemEsperada

    if (temRamoDeIcms(perfil)) {
      r.comRamoDeIcms++
      if (bateCusto && bateLucro && bateMargem) r.comRamoQueBatem++
      continue
    }

    r.comparaveis++
    r.ouro++
    if (bateCusto) r.custoAoCentavo++
    else {
      r.divergencias.push({
        fornecedor,
        descricao,
        campo: 'custo',
        esperado: custoEsperado as number,
        obtido: resultado.costCents,
      })
    }
    if (bateLucro) r.lucroAoCentavo++
    else {
      r.divergencias.push({
        fornecedor,
        descricao,
        campo: 'lucro',
        esperado: lucroEsperado as number,
        obtido: resultado.profitCents ?? 0,
      })
    }
    if (bateMargem) {
      r.margemExata++
      r.margemA2Casas++
    } else if (
      typeof margemEsperada === 'number' &&
      resultado.profitPercent !== null &&
      arredondadaA2Casas(margemEsperada, resultado.profitPercent)
    ) {
      r.margemA2Casas++
      r.margemArredondadaPeloLegado.push({
        fornecedor,
        descricao,
        campo: 'margem',
        esperado: margemEsperada,
        obtido: resultado.profitPercent,
      })
    } else {
      r.divergencias.push({
        fornecedor,
        descricao,
        campo: 'margem',
        esperado: typeof margemEsperada === 'number' ? margemEsperada : 0,
        obtido: resultado.profitPercent ?? 0,
      })
    }
  }

  return r
}
