/**
 * O TEMPLATE do moodboard, medido sem banco e sem Chromium.
 *
 * A bateria de ponta a ponta (`impressao.test.ts`) prova que sai PDF; ela não
 * consegue provar o que está DENTRO do papel — o PDF guarda o texto em streams
 * comprimidos, e extrair isso pediria dependência nova para medir o que a
 * comparação lado a lado mede melhor (é a decisão registrada lá).
 *
 * O que se prova aqui é o HTML antes do render: a composição que a espec pede
 * (capa, índice, seção por ambiente com âncora, lista consolidada), o eixo de
 * valor unitário, e as duas regras que não podem quebrar em silêncio — **nada
 * busca a rede** e **texto de usuário é escapado**, porque este HTML roda num
 * Chromium do servidor, onde uma descrição com `<script>` tem mais alcance que
 * num browser de visitante.
 */

import { describe, expect, it } from 'vitest'
import {
  EIXOS_PADRAO,
  MARGEM_MOODBOARD,
  montarMoodboard,
  rodapeMoodboard,
} from '../src/core/impressao/moodboard.ts'
import {
  agruparPorAmbiente,
  type DadosDoImpresso,
  type Item,
  montarOrcamento,
} from '../src/core/impressao/orcamento.ts'

const TIMBRE: DadosDoImpresso['timbre'] = {
  legal_name: 'VERTZ ILUMINAÇÃO LTDA',
  name: 'Vertz',
  cnpj: '07002210000168',
  state_registration: '244.123.456.789',
  address_street: 'Rua Antonio Lapa',
  address_number: '328 D',
  address_complement: null,
  address_district: 'Cambuí',
  address_city: 'Campinas',
  address_state: 'SP',
  address_zip_code: '13025-240',
  phone: '(19) 3251-0501',
  email: 'vertz@vertziluminacao.com.br',
}

const CLIENTE: DadosDoImpresso['cliente'] = {
  legal_name: 'Cliente Exemplo',
  trade_name: null,
  document: '12345678901',
  state_registration: null,
  email: null,
  mobile_phone: null,
  business_phone: null,
  address_street: 'Rua das Palmeiras',
  address_number: '100',
  address_complement: null,
  address_district: 'Centro',
  address_city: 'Campinas',
  address_state: 'SP',
  address_zip_code: '13010-000',
}

function item(parcial: Partial<Item> & { lineNumber: number; totalCents: number }): Item {
  return {
    environmentCode: '01',
    description: 'Peça',
    finish: null,
    unit: 'PC',
    quantity: 1,
    unitPriceCents: parcial.totalCents,
    supplierCode: null,
    variantId: null,
    ...parcial,
  }
}

function dados(parcial: Partial<DadosDoImpresso['documento']> = {}): DadosDoImpresso {
  return {
    titulo: 'PROPOSTA DE PROJETO Nº',
    clausulas: [{ line_number: 1, text: 'Garantia de 12 meses.' }],
    timbre: TIMBRE,
    cliente: CLIENTE,
    emitidoEm: '26/08/2026 10:00',
    documento: {
      number: 22958,
      series: 'A',
      projectName: 'Residência Cambuí',
      issuedAt: '2026-07-19',
      expiresAt: '2026-07-31',
      salespersonName: 'Weslley R. dos Santos',
      professionalName: 'Arq. Exemplo',
      totalCents: 100_000,
      environments: [
        { code: '01', name: 'Estar', order: 1 },
        { code: '03', name: 'Cozinha', order: 2 },
      ],
      items: [
        item({
          lineNumber: 1,
          description: 'Spot embutir',
          totalCents: 46_053,
          supplierCode: '1811',
        }),
        item({
          lineNumber: 2,
          description: 'Perfil sobrepor',
          totalCents: 42_527,
          unit: 'MT',
          quantity: 4.9,
        }),
        item({ lineNumber: 3, environmentCode: '03', description: 'Fita LED', totalCents: 11_420 }),
      ],
      ...parcial,
    },
  }
}

/** Quantas vezes o padrão aparece — conta de verdade, não `includes`. */
function vezes(html: string, padrao: RegExp): number {
  return html.match(padrao)?.length ?? 0
}

describe('1. a composição que a espec pede', () => {
  const html = montarMoodboard(dados())

  it('a capa abre com a OBRA e traz o cliente, o número e o investimento', () => {
    expect(html).toContain('Residência Cambuí')
    expect(html).toContain('Cliente Exemplo')
    expect(html).toContain('PROPOSTA DE PROJETO Nº 0022958')
    expect(html).toContain('R$ 1.000,00')
    // O título é dado (`print_settings`), não texto do template.
    expect(html).toContain('PROPOSTA DE PROJETO Nº')
  })

  it('sem obra, a manchete é o cliente — não fica em branco', () => {
    const semObra = montarMoodboard(dados({ projectName: null }))
    expect(semObra).toMatch(/<h1>Cliente Exemplo<\/h1>/)
  })

  it('há índice, uma seção por ambiente e a lista consolidada', () => {
    expect(html).toContain('Ambientes do projeto')
    expect(vezes(html, /class="ambiente wrap"/g)).toBe(2)
    expect(html).toContain('Lista de compras')
    expect(html).toContain('Condições comerciais')
  })

  it('a numeração do ambiente é a MESMA do impresso padrão', () => {
    // O `01) Estar`, `03) Cozinha` do padrão e o `01`/`03` daqui saem da mesma
    // função. Se um dia divergirem, quem confere o papel ao lado da tela não tem
    // como saber qual está certo.
    const padrao = montarOrcamento(dados())
    expect(padrao).toContain('01) Estar')
    expect(padrao).toContain('03) Cozinha')
    expect(html).toContain('<span class="amb-num">01</span>')
    expect(html).toContain('<span class="amb-num">03</span>')
  })

  it('a soma do ambiente é a soma dos itens dele', () => {
    // Estar: 460,53 + 425,27 = 885,80
    expect(html).toContain('R$ 885,80')
  })
})

describe('2. a âncora — o item de maior valor em destaque', () => {
  it('o cartão da peça mais cara é o `heroi`, e é um só por ambiente', () => {
    const html = montarMoodboard(dados())
    expect(vezes(html, /class="card heroi"/g)).toBe(1)
    // O `heroi` do Estar é o spot (460,53), não o perfil (425,27).
    const trecho = html.slice(html.indexOf('class="card heroi"'))
    expect(trecho.slice(0, 600)).toContain('Spot embutir')
  })

  it('ambiente com UM item não ganha âncora — não há o que destacar', () => {
    const html = montarMoodboard(
      dados({
        environments: [{ code: '01', name: 'Estar', order: 1 }],
        items: [item({ lineNumber: 1, totalCents: 1_000 })],
      }),
    )
    expect(vezes(html, /class="card heroi"/g)).toBe(0)
  })
})

describe('3. o eixo com/sem valor unitário (ADR-014 §2)', () => {
  it('com o eixo ligado, a lista tem a coluna `Vl. Unit.`', () => {
    expect(montarMoodboard(dados(), EIXOS_PADRAO)).toContain('Vl. Unit.')
  })

  it('desligado, a coluna some e o valor do item FICA', () => {
    const html = montarMoodboard(dados(), { comValorUnitario: false })
    expect(html).not.toContain('Vl. Unit.')
    expect(html).toContain('Vl. Item')
    // A faixa do ambiente cobre uma coluna a menos, senão a tabela desalinha.
    expect(html).toContain('colspan="3"')
  })
})

describe('4. o que o documento não pode inventar', () => {
  it('desconto só aparece quando o total difere da soma dos itens', () => {
    const igual = montarMoodboard(dados({ totalCents: 100_000 }))
    expect(igual).not.toContain('Desconto')

    const comDesconto = montarMoodboard(dados({ totalCents: 90_000 }))
    expect(comDesconto).toContain('Desconto')
    expect(comDesconto).toContain('R$ 100,00')
  })

  it('item sem ambiente cai em seção própria, e não some do papel', () => {
    const html = montarMoodboard(
      dados({
        environments: [{ code: '01', name: 'Estar', order: 1 }],
        items: [
          item({ lineNumber: 1, totalCents: 1_000 }),
          item({ lineNumber: 2, environmentCode: null, description: 'Órfão', totalCents: 500 }),
        ],
      }),
    )
    expect(html).toContain('SEM AMBIENTE')
    expect(html).toContain('Órfão')
  })

  it('descrição com HTML é escapada — o Chromium do servidor não executa nada', () => {
    const html = montarMoodboard(
      dados({
        items: [item({ lineNumber: 1, description: '<script>alert(1)</script>', totalCents: 100 })],
      }),
    )
    expect(html).not.toContain('<script>alert')
    expect(html).toContain('&lt;script&gt;')
  })

  it('o documento é AUTO-CONTIDO: nada de rede, nada de `<img>`', () => {
    // A regra do motor (ADR-014 §4-B): Chromium buscando URL vira SSRF. O
    // mockup carrega três fontes de CDN; aqui elas viram pilha de família.
    const html = montarMoodboard(dados())
    expect(html).not.toMatch(/https?:\/\//)
    expect(html).not.toContain('@import')
    expect(html).not.toContain('<img')
    expect(html).toContain("'Courier Prime'")
  })
})

describe('5. a faixa de rodapé de página', () => {
  it('leva o timbre, o número e os contadores que o Chromium injeta', () => {
    const faixa = rodapeMoodboard(dados())
    expect(faixa).toContain('VERTZ ILUMINAÇÃO LTDA')
    // O `Nº` vem do título, que é dado — o template não escreve um segundo.
    expect(faixa).toContain('PROPOSTA DE PROJETO Nº 0022958')
    expect(faixa).not.toContain('Nº Nº')
    expect(faixa).toContain('class="pageNumber"')
    expect(faixa).toContain('class="totalPages"')
  })

  it('a margem é a do `@page` do mockup — 16/13/18mm', () => {
    expect(MARGEM_MOODBOARD).toEqual({
      topo: '16mm',
      base: '18mm',
      esquerda: '13mm',
      direita: '13mm',
    })
  })
})

describe('6. o agrupamento é um só para os dois templates', () => {
  it('`agruparPorAmbiente` devolve só bloco COM item, na ordem do documento', () => {
    const blocos = agruparPorAmbiente(
      dados({
        environments: [
          { code: '03', name: 'Cozinha', order: 2 },
          { code: '01', name: 'Estar', order: 1 },
          { code: '09', name: 'Vazio', order: 3 },
        ],
      }),
    )
    expect(blocos.map((b) => b.nome)).toEqual(['Estar', 'Cozinha'])
    expect(blocos.map((b) => b.numero)).toEqual(['01', '03'])
  })
})
