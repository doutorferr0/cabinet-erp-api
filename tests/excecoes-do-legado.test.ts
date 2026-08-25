/**
 * AS SETE EXCEÇÕES DE `SisPermissaoEspecial`, E A DATA DE VALIDADE DE CADA "AINDA NÃO".
 *
 * A fase 1 das permissões especiais entregou DUAS das sete linhas do legado
 * (`venda:desconto-acima-do-teto` e `venda:alterar-valor`) e recusou as outras
 * cinco pelo mesmo motivo, escrito em `src/modules/orcamento/especiais.ts` e em
 * `src/core/auth/permissoes.ts`: **permissão sem caminho que a exija é fantasia
 * de catálogo**. Não há margem no contrato, não há coluna de limite de crédito,
 * não há rota de repreçamento nem de quitação.
 *
 * Aquilo estava certo no dia em que foi medido. O problema é o que acontece
 * DEPOIS, e ele já aconteceu uma vez neste repositório.
 *
 * ## O defeito que este arquivo existe para não repetir
 *
 * `permissoes.ts` afirmava, em prosa:
 *
 *   "o `contracts/openapi-v1.json` de hoje não declara margem NEM custo em
 *    schema nenhum — a única ocorrência de `cost` no arquivo inteiro está numa
 *    frase de descrição da obra"
 *
 * Isso era verdade quando foi escrito e **deixou de ser** sem que uma linha
 * daquele arquivo mudasse: o contrato passou a publicar
 * `PurchaseOrderItemDto.unitCostCents` e `PurchaseOrderItemWriteRequest.
 * unitCostCents`. A conclusão continua correta — custo de COMPRA não é margem de
 * VENDA, e um `venda:ver-margem` continuaria sem campo a esconder —, mas a
 * MEDIÇÃO que a sustentava virou falsa, e nada ficou vermelho.
 *
 * É o modo de falha mais caro deste repositório porque é silencioso: uma
 * afirmação de ausência não tem como avisar que envelheceu. O contrato é do
 * front e anda sozinho; o dia em que ele publicar `marginCents` numa resposta de
 * venda, a decisão "não dá para ter `venda:ver-margem`" precisa ser TOMADA de
 * novo, não herdada de um comentário de 2026-08.
 *
 * ## O que este arquivo faz
 *
 * Troca as cinco frases em prosa por cinco SONDAS contra o
 * `contracts/openapi-v1.json`. Enquanto a sonda não acha nada, o "ainda não"
 * daquela exceção continua verdadeiro e o teste passa. No dia em que o contrato
 * publicar o campo ou a rota, o teste fica **vermelho nomeando a exceção** e
 * pedindo a decisão — que é uma decisão de produto, e não de quem estiver
 * rebaseando naquele dia.
 *
 * Os dois sentidos, como em `tests/inventario-de-501.test.ts`:
 *
 * - **O caminho apareceu e a exceção continua `sem-caminho`** → vermelho: ou ela
 *   entra no catálogo, ou o motivo muda e passa a dizer outra coisa.
 * - **A exceção está `entregue` e a permissão sumiu do catálogo** → vermelho: o
 *   inventário não pode afirmar entrega que `PERMISSOES_FINAS` não confirma.
 *
 * ## A sonda é ESCOPADA, e é por isso que ela não repete o erro que descreve
 *
 * A afirmação velha varria o arquivo inteiro procurando `cost` — grosseira
 * demais nos dois sentidos: acusaria a frase de descrição da obra e, quando
 * compras chegou, acusou um custo que não tem nada com margem de venda. Aqui a
 * sonda de margem procura a propriedade em schemas cujo NOME começa com `Quote`
 * ou `Order`. Custo de compra fica de fora por construção, e margem numa
 * resposta de venda é achada no primeiro `sync:contract` que a trouxer.
 *
 * ## E a guarda é guardada
 *
 * "Zero ocorrências" é o resultado que uma varredura quebrada também devolve —
 * regex que parou de casar, `properties` aninhado que o percurso não alcança,
 * arquivo lido do lugar errado. Um caso próprio exige que sondas de CONTROLE
 * achem o que sabidamente existe (`discountPercent` e `groupDiscounts` nos
 * schemas de venda). Sem ele, este arquivo inteiro poderia ficar verde para
 * sempre pelo pior motivo: não estar medindo nada.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { PERMISSOES_FINAS, type Permissao } from '../src/core/auth/permissoes.ts'
import { DESCONTO_TOTAL, TETO_DE_DESCONTO } from '../src/modules/orcamento/calculo.ts'
import { overridesDaVenda } from '../src/modules/orcamento/especiais.ts'

const RAIZ = path.resolve(import.meta.dirname, '..')
const contrato = JSON.parse(readFileSync(path.join(RAIZ, 'contracts/openapi-v1.json'), 'utf8'))

/**
 * Onde procurar e o que procurar.
 *
 * `escopo` casa o NOME do schema; `campo`, o nome da propriedade. A separação é
 * o ponto: sem ela a sonda de margem acusaria o custo de compra, que é o erro
 * que o cabeçalho deste arquivo descreve.
 */
type SondaDeCampo = { readonly escopo: RegExp; readonly campo: RegExp }

/** Uma exceção do legado e o estado dela HOJE, com a sonda que datou esse estado. */
type Excecao = {
  /** A linha como o legado a nomeia, para quem for conferir na fonte. */
  readonly legado: string
  /**
   * `entregue` = já existe permissão fina servindo esta exceção.
   * `sem-caminho` = o contrato não publica o campo nem a rota que a exigiria.
   */
  readonly estado: 'entregue' | 'sem-caminho'
  /**
   * A permissão. Quando `entregue`, ela TEM de estar em `PERMISSOES_FINAS` — é
   * caso de teste. Quando `sem-caminho`, é apenas o nome PROPOSTO: nada aqui
   * entra no catálogo, e não pode entrar, porque `tests/permissoes.test.ts`
   * reprova permissão que nenhum caminho exige.
   */
  readonly permissao: string
  /** O que precisaria existir no contrato para a exceção deixar de ser fantasia. */
  readonly sonda: SondaDeCampo | { readonly caminho: RegExp }
  /** Por que ela está neste estado. Cobrado por caso próprio: vazio reprova. */
  readonly motivo: string
}

/**
 * As linhas de `SisPermissaoEspecial` (259 concessões na base do legado).
 *
 * **Eram SETE, e são OITO desde a fase B do G7** — e a diferença não é uma linha
 * nova do legado, é o escopo deste inventário abrindo. As sete primeiras são as
 * exceções da VENDA, mapeadas pelo trilho que as encontrou; a oitava é a nº 45,
 * do FINANCEIRO (`PERMITIR QUITAÇÃO COM VALOR A MENOS QUE O VALOR DO
 * VENCIMENTO`), e ela entrou aqui porque a guarda do fim deste bloco a exigiu:
 * fina no catálogo que este inventário desconhecesse reprova nomeando.
 *
 * Foi a guarda funcionando como desenhada — "toda regra furada tem origem; se a
 * origem não é `SisPermissaoEspecial`, diga qual é, aqui". Neste caso a origem
 * ERA, e o que faltava era a linha.
 *
 * Três entregues, cinco esperando caminho. A ordem é a do legado, com o
 * financeiro no fim por ter chegado depois.
 */
const EXCECOES: readonly Excecao[] = [
  {
    legado: 'mostrar margem de lucro por venda',
    estado: 'sem-caminho',
    permissao: 'venda:ver-margem',
    sonda: {
      escopo: /^(Quote|Order)/,
      campo: /^(margin|marginPercent|marginCents|costCents|unitCostCents)$/i,
    },
    motivo:
      'O contrato nao publica margem nem custo em resposta de VENDA. `unitCostCents` existe, mas em `PurchaseOrderItem*` — custo de COMPRA, que nao esconde campo nenhum da venda. Checkbox que nao apaga campo e pior que a ausencia dele: quem o desmarcasse acharia que fechou alguma coisa.',
  },
  {
    legado: 'alterar desconto acima do teto do cliente (Par_LimitDescCli)',
    estado: 'entregue',
    permissao: 'venda:desconto-acima-do-teto',
    sonda: { escopo: /^(Quote|Order)/, campo: /^discountPercent$/ },
    motivo:
      'Entregue na fase 1: `conferirEspeciais` recusa com 403 `urn:cabinet:erro:papel-insuficiente` e audita quem tem o poder. Coberta por `tests/permissoes-especiais.test.ts`.',
  },
  {
    legado: 'alterar o valor do produto na venda',
    estado: 'entregue',
    permissao: 'venda:alterar-valor',
    sonda: { escopo: /^(Quote|Order)/, campo: /^unitPriceCents$/ },
    motivo:
      'Entregue na fase 1: compara com `product_tenant.price_cents` da empresa e recusa com 403 quem nao tem o poder. Coberta por `tests/permissoes-especiais.test.ts`.',
  },
  {
    legado: 'alterar limites de compra do cliente',
    estado: 'sem-caminho',
    permissao: 'venda:alterar-limite',
    sonda: {
      escopo: /^Partner/,
      campo: /^(creditLimit|creditLimitCents|purchaseLimit|purchaseLimitCents)$/i,
    },
    motivo:
      'Nao existe limite de credito em `PartnerDto` nem em `partner_tenant`. O legado tinha (300.000 em `Paramentros`); aqui ainda nao ha o que limitar, e permissao para furar um teto inexistente nao tem o que recusar.',
  },
  {
    legado: 'atualizar orcamento (repreco pelos precos de hoje)',
    estado: 'sem-caminho',
    permissao: 'venda:reprecar',
    sonda: { caminho: /\/quotes\/\{[^}]+\}\/(reprice|repricing|refresh-prices|update-prices)/i },
    motivo:
      'Nao ha rota de represamento no contrato, e rota que nao esta no contrato nao existe. O caminho entra por PR no `cabinet-erp-web`; a permissao entra junto dele, nunca antes.',
  },
  {
    legado: 'alterar quantidade sugerida de compra',
    estado: 'sem-caminho',
    permissao: 'compras:alterar-sugestao',
    sonda: { escopo: /^Purchase/, campo: /^(suggestedQuantity|suggestedQty|suggestedAmount)$/i },
    motivo:
      'O contrato publica compras, mas nenhum schema traz quantidade SUGERIDA — sem o numero calculado pelo servidor nao existe sugestao a furar. Note que as operacoes de compra ainda respondem 501 (ver `PENDENTES` em `tests/inventario-de-501.test.ts`): o campo vem antes da permissao.',
  },
  {
    legado: 'quitar / alterar conta pelo modulo de venda',
    estado: 'sem-caminho',
    permissao: 'venda:quitar',
    sonda: { caminho: /\/(quotes|orders)\/\{[^}]+\}\/(settle|settlement|pay|payments|receive)/i },
    motivo:
      'Nao ha rota que quite titulo a partir do documento de venda. As migracoes de tesouraria e titulos (0065, 0070, 0071) criaram a fundacao, mas o atalho "quitar pela venda" e outro caminho, e ele nao esta publicado.',
  },
  {
    legado: 'permitir quitacao com valor a menos que o valor do vencimento (nº 45)',
    estado: 'entregue',
    permissao: 'financeiro:quitacao-a-menor',
    // A sonda aponta o CAMPO que a exceção fura, como as duas da venda: o valor
    // abatido na baixa. Enquanto ele existir no contrato, a exceção tem o que
    // recusar — e no dia em que sumir, este caso fica vermelho pedindo a
    // decisão em vez de deixar a permissão virar fantasia de catálogo.
    sonda: { escopo: /^Settlement/, campo: /^amountCents$/ },
    motivo:
      'Entregue na fase B do G7 (api#112): `exigirAlcadaParaQuitarAMenor` recusa com 403 `urn:cabinet:erro:papel-insuficiente` e audita como `override` quem tem o poder. E a PRIMEIRA fina que nao e de venda. Coberta por `tests/permissoes-especiais.test.ts`.',
  },
]

// --- a varredura -------------------------------------------------------------

/**
 * Todos os nomes de propriedade de um schema, descendo por `allOf`/`items`/
 * `properties` aninhados.
 *
 * Percorre a árvore inteira em vez de olhar só `.properties` do topo porque o
 * contrato aninha (`QuoteDetailDto.groupDiscounts.items.$ref`), e uma varredura
 * rasa devolveria zero pelo motivo errado — que é o defeito que este arquivo
 * inteiro combate.
 */
function propriedadesDe(no: unknown, vistos = new Set<unknown>()): string[] {
  if (no === null || typeof no !== 'object' || vistos.has(no)) return []
  vistos.add(no)
  const nomes: string[] = []
  const registro = no as Record<string, unknown>
  const props = registro.properties
  if (props !== null && typeof props === 'object') nomes.push(...Object.keys(props))
  for (const filho of Object.values(registro)) nomes.push(...propriedadesDe(filho, vistos))
  return nomes
}

/** Os `Schema.campo` que a sonda acha — a lista, não a contagem: o vermelho nomeia. */
function acharCampo({ escopo, campo }: SondaDeCampo): string[] {
  const schemas = (contrato.components?.schemas ?? {}) as Record<string, unknown>
  const achados: string[] = []
  for (const [nome, schema] of Object.entries(schemas)) {
    if (!escopo.test(nome)) continue
    for (const prop of propriedadesDe(schema)) {
      if (campo.test(prop)) achados.push(`${nome}.${prop}`)
    }
  }
  return achados
}

/** Os caminhos do contrato que a sonda acha. */
function acharCaminho(re: RegExp): string[] {
  return Object.keys((contrato.paths ?? {}) as Record<string, unknown>).filter((p) => re.test(p))
}

function sondar(excecao: Excecao): string[] {
  return 'caminho' in excecao.sonda
    ? acharCaminho(excecao.sonda.caminho)
    : acharCampo(excecao.sonda)
}

// --- 0. o inventário se sustenta ---------------------------------------------

describe('0. o inventário cobre as oito de `SisPermissaoEspecial`', () => {
  it('são oito linhas, e nenhuma permissão se repete', () => {
    // 7 -> 8 na fase B do G7: a nº 45 (`financeiro:quitacao-a-menor`) é a
    // primeira exceção do legado que não é de venda, e entrou porque a guarda
    // do bloco 1 a exigiu. Ver o cabeçalho de `EXCECOES`.
    expect(EXCECOES).toHaveLength(8)
    const nomes = EXCECOES.map((e) => e.permissao)
    expect(new Set(nomes).size).toBe(8)
  })

  it('toda exceção carrega motivo de verdade, e não enfeite', () => {
    for (const e of EXCECOES) {
      const motivo = e.motivo.trim()
      expect(motivo.length, `\`${e.permissao}\` sem motivo`).toBeGreaterThan(40)
      expect(
        /^(todo|wip|-|n\/a|tbd|\.+)$/i.test(motivo),
        `\`${e.permissao}\`: "${motivo}" não é motivo`,
      ).toBe(false)
    }
  })
})

// --- 1. as entregues são entregues de verdade ---------------------------------

describe('1. o que o inventário chama de `entregue`, o catálogo confirma', () => {
  const entregues = EXCECOES.filter((e) => e.estado === 'entregue')

  it('são as duas da fase 1 mais a do financeiro', () => {
    expect(entregues.map((e) => e.permissao).sort()).toEqual([
      'financeiro:quitacao-a-menor',
      'venda:alterar-valor',
      'venda:desconto-acima-do-teto',
    ])
  })

  for (const e of entregues) {
    it(`${e.permissao}: está em PERMISSOES_FINAS`, () => {
      expect(
        (PERMISSOES_FINAS as readonly string[]).includes(e.permissao),
        `O inventário afirma que \`${e.permissao}\` está entregue, e ela não está em ` +
          '`PERMISSOES_FINAS`. Ou a permissão saiu do catálogo e o inventário não soube, ou ' +
          'o estado aqui está errado. As duas coisas se consertam no mesmo commit.',
      ).toBe(true)
    })
  }

  it('`PERMISSOES_FINAS` não tem fina que o inventário desconheça', () => {
    const inventariadas = new Set(entregues.map((e) => e.permissao))
    const orfas = (PERMISSOES_FINAS as readonly Permissao[]).filter((p) => !inventariadas.has(p))
    expect(
      orfas,
      'Nasceu permissão FINA que este inventário não conhece: ' +
        `${orfas.join(', ')}. Toda fina fura uma regra de negócio, e toda regra furada tem ` +
        'origem — se a origem não é `SisPermissaoEspecial`, diga qual é, aqui.',
    ).toEqual([])
  })
})

// --- 2. o "ainda não" tem data de validade ------------------------------------

describe('2. a exceção sem caminho continua sem caminho — e a sonda sabe olhar', () => {
  const pendentes = EXCECOES.filter((e) => e.estado === 'sem-caminho')

  it('são cinco', () => {
    expect(pendentes).toHaveLength(5)
  })

  for (const e of pendentes) {
    it(`${e.permissao}: o contrato continua sem o que ela exigiria`, () => {
      const achados = sondar(e)
      expect(
        achados,
        `O contrato PASSOU A PUBLICAR o que \`${e.permissao}\` exigiria: ${achados.join(', ')}.\n\n` +
          `Exceção do legado: "${e.legado}".\n` +
          `O motivo registrado era: ${e.motivo}\n\n` +
          'Esse motivo acabou de expirar, e a decisão volta a ser de produto — não de quem ' +
          'estiver rebaseando hoje. Duas saídas, as duas no mesmo commit:\n' +
          '  (a) a exceção entra: permissão no catálogo de `src/core/auth/permissoes.ts`, ' +
          'conferência em `src/modules/orcamento/especiais.ts`, caso nos dois lados em ' +
          '`tests/permissoes-especiais.test.ts`, e o estado aqui vira `entregue`;\n' +
          '  (b) a exceção NÃO entra: o motivo acima é reescrito dizendo por que o campo ' +
          'apareceu e mesmo assim ela não se aplica.\n' +
          'O que não vale é apagar a sonda — foi exatamente assim que a afirmação sobre ' +
          '`cost` envelheceu calada.',
      ).toEqual([])
    })
  }

  it('a guarda sabe ACHAR — sondas de controle contra o que sabidamente existe', () => {
    // Sem este caso, "zero ocorrências" e "varredura quebrada" são o mesmo verde.
    expect(
      acharCampo({ escopo: /^(Quote|Order)/, campo: /^discountPercent$/ }).length,
    ).toBeGreaterThan(0)
    // `groupDiscounts` mora ANINHADO — prova que o percurso desce, e não só olha o topo.
    expect(
      acharCampo({ escopo: /^(Quote|Order)/, campo: /^groupDiscounts$/ }).length,
    ).toBeGreaterThan(0)
    expect(acharCaminho(/\/quotes\/\{[^}]+\}/).length).toBeGreaterThan(0)
  })

  it('a guarda sabe REPROVAR — uma sonda de mentira que acha é vermelha', () => {
    const mentira: Excecao = {
      legado: 'de mentira',
      estado: 'sem-caminho',
      permissao: 'venda:de-mentira',
      sonda: { escopo: /^(Quote|Order)/, campo: /^discountPercent$/ },
      motivo: 'existe só para provar que o caso acima reprova quando a sonda acha alguma coisa',
    }
    expect(sondar(mentira).length).toBeGreaterThan(0)
  })
})

// --- 3. a dívida do desconto por GRUPO ----------------------------------------

/**
 * O DESCONTO POR GRUPO — a dívida que a fase 1 declarou e que já andou METADE.
 *
 * `especiais.ts` escreveu, em 2026-08-22: "no dia em que `sync:contract` o
 * trouxer **e** o handler passar a gravar grupo, o teto tem de ser conferido
 * linha a linha em `groupDiscounts` também. Sem isso a exceção fica aberta pelo
 * caminho mais trafegado de todos: o desconto vai para o grupo, o documento não
 * declara nada acima de 10% no cabeçalho nem nas linhas, e a autorização nunca é
 * chamada."
 *
 * A primeira metade ACONTECEU: o contrato já publica `groupDiscounts` em
 * `QuoteWriteRequest` e `OrderWriteRequest`. A segunda, não — `conferir()` nos
 * dois módulos de venda ainda lança `naoImplementado('desconto por grupo')`, e é
 * esse 501 que hoje tampa o buraco. Não há furo aberto agora, e é justamente por
 * isso que este caso existe: o buraco está ARMADO, e quem desarmar o 501 não vai
 * estar lendo o comentário de `especiais.ts`.
 *
 * No legado esse é o modo MAIS USADO: `VendaDesconto` tem 300.337 linhas para
 * 37.707 vendas, ~8 grupos por documento. A exceção que a fase 1 entregou vale
 * pouco se o caminho de maior tráfego contornar a conferência.
 */
describe('3. o desconto por GRUPO: enquanto o 501 tampa, e no dia em que ele cair', () => {
  const fonte = (rel: string) => readFileSync(path.join(RAIZ, rel), 'utf8')
  const MODULOS = ['src/modules/orcamento/rotas.ts', 'src/modules/vendas/rotas.ts']
  const recusa = (texto: string) => /naoImplementado\(\s*'desconto por grupo'\s*\)/.test(texto)

  it('o contrato JÁ publica `groupDiscounts` na escrita — a primeira metade da dívida venceu', () => {
    expect(acharCampo({ escopo: /^(Quote|Order)Write/, campo: /^groupDiscounts$/ }).length).toBe(2)
  })

  it('e enquanto ele publica, os DOIS módulos recusam com 501 — o buraco está tampado', () => {
    for (const m of MODULOS) {
      expect(
        recusa(fonte(m)),
        `${m} deixou de recusar \`discountMode: 'group'\` com 501.\n\n` +
          'Se o desconto por grupo passou a GRAVAR, o teto de desconto tem de ser conferido ' +
          'em `groupDiscounts` linha a linha, em `overridesDaVenda` ' +
          '(`src/modules/orcamento/especiais.ts`) — senão `venda:desconto-acima-do-teto` fica ' +
          'aberta pelo caminho mais trafegado da operação: o desconto vai para o grupo, ' +
          'cabeçalho e linhas ficam em zero, e `conferirEspeciais` não tem o que recusar.\n\n' +
          'O caso seguinte deste arquivo exige essa conferência. Faça os dois no mesmo commit.',
      ).toBe(true)
    }
  })

  it('no dia em que o 501 cair, `overridesDaVenda` tem de achar o furo no grupo', () => {
    const tampado = MODULOS.every((m) => recusa(fonte(m)))
    if (tampado) {
      // Estado de hoje. O caso acima é quem falha se isto mudar; aqui só se
      // registra que a exigência abaixo está esperando, e não foi esquecida.
      expect(tampado).toBe(true)
      return
    }

    // O 501 caiu: a exigência entra em vigor sozinha, sem ninguém editar este arquivo.
    const acimaDoTeto = TETO_DE_DESCONTO + 1n
    expect(acimaDoTeto).toBeLessThanOrEqual(DESCONTO_TOTAL)
    const venda = {
      discountPercent: 0,
      itens: [],
      groupDiscounts: [{ productGroupId: 'grupo-de-teste', discountPercent: Number(acimaDoTeto) }],
    }
    const overrides = overridesDaVenda(venda as never, new Map())
    const doGrupo = overrides.filter((o) => o.permissao === 'venda:desconto-acima-do-teto')
    expect(
      doGrupo.length,
      'O desconto por grupo passou a gravar e `overridesDaVenda` não confere ' +
        '`groupDiscounts`. Um grupo com desconto acima do teto atravessa sem 403, e a exceção ' +
        '`venda:desconto-acima-do-teto` deixou de valer no modo mais usado da operação ' +
        '(300.337 linhas de `VendaDesconto` para 37.707 vendas no legado).',
    ).toBeGreaterThan(0)
    expect(doGrupo[0]?.campo).toMatch(/^groupDiscounts\.\d+\.discountPercent$/)
  })
})
