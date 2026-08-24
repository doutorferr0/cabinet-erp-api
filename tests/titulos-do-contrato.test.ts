/**
 * O TÍTULO DO ERRO É DO TIPO, E O TEXTO É O DO CONTRATO.
 *
 * A RFC 9457 §3.1.2 diz que `title` é o rótulo do TIPO — não varia de uma
 * ocorrência para outra. O contrato leva isso a sério e escreve **um título
 * canônico por URN**, numa tabela dentro da descrição de `ProblemType`, em
 * PT-BR: a tela imprime o `title` como veio, sem camada de tradução.
 *
 * `src/core/http/problema.ts` guarda esses textos em `TITULO_POR_TIPO`, e isso
 * é uma **segunda cópia da tabela**. Cópia envelhece calada — é o defeito que a
 * #58 documentou no `CLAUDE.md` deste repo (o piso da prova negativa
 * sobreviveu a cinco migrações valendo outro número). O jeito de uma cópia não
 * envelhecer é alguém conferir, e é isto aqui.
 *
 * **A lista não é escrita neste arquivo: ela é DESCOBERTA no
 * `contracts/openapi-v1.json`** — o mesmo padrão da `papeis.test.ts` (varre o
 * contrato e exige linha na matriz) e da `cobertura-do-contrato.test.ts` (varre
 * e exige handler). Guarda que afirma uma lista escolhida à mão só pega a
 * mudança que ela antecipou; guarda que descobre pega URN nova no dia em que o
 * `sync:contract` a trouxer.
 *
 * A regra é uma função sobre DADOS (`divergenciasDeTitulo`), e é por isso que os
 * modos de reprovar são exercíveis aqui com tabelas de mentira. Guarda que só
 * roda contra o repositório de verdade passa a vida verde e ninguém sabe se ela
 * ainda mede alguma coisa.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  TIPO,
  TITULO_GENERICO_POR_STATUS,
  TITULO_POR_TIPO,
  tituloDe,
} from '../src/core/http/problema.ts'

const CONTRATO = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')

/**
 * A URN que o CONTRATO declara e o servidor não emite — de propósito: quem a
 * sintetiza é o cliente, quando a resposta não é da API (o `index.html` da SPA
 * chegando com 200 porque o proxy do dev não está no ar). Está aqui nomeada para
 * a ausência ser DECISÃO: sem o caso, ela volta como buraco na próxima leitura.
 */
const SO_DO_CLIENTE = 'urn:cabinet:erro:resposta-nao-json'

/**
 * URNs que o contrato já declara e nenhum caminho do servidor emite AINDA.
 *
 * Diferente de `SO_DO_CLIENTE`, que é decisão permanente: estas são DÍVIDA, e a
 * diferença tem de ficar visível — por isso lista própria, e não uma segunda
 * entrada naquela constante.
 *
 * **As três do ciclo do documento SAÍRAM daqui neste commit** (`transicao-invalida`,
 * `demonstracao-em-aberto`, `orcamento-ja-revisado`): elas eram dívida enquanto o
 * contrato ia à frente do servidor, e agora o servidor as emite — `estado.ts` e os
 * handlers de conclusão, devolução e revisão. É assim que esta lista encolhe, e o
 * caso do espelho abaixo é quem cobra que ela encolha.
 *
 * As quatro que ficam são do bloco de COMPRAS (G2, web#316), herdado pelo mesmo
 * `sync:contract` — as catorze operações estão em `AINDA_SEM_HANDLER` e respondem
 * 501.
 *
 * **Elas NÃO entram em `TIPO`/`TITULO_POR_TIPO` de propósito.** Declarar o título
 * de um erro que nenhum handler lança faria esta guarda ficar verde sem que nada
 * fosse emitido — a tabela passaria a descrever intenção, não comportamento, e é
 * exatamente isso que ela existe para impedir.
 */
const AINDA_NAO_EMITIDAS: readonly string[] = [
  // COMPRAS (G2), herdadas do `sync:contract` desta PR: a `web#316` publicou a
  // família e a `main` ficou vermelha em `check:contract` até alguém sincronizar.
  // As quatro recusam operações de compra — fornecedor que não bate, item que já
  // está numa ordem, ordem já enviada, faturamento mínimo do fornecedor — e não
  // há o que recusar enquanto não há compra: as catorze operações respondem 501.
  'urn:cabinet:erro:fornecedor-divergente',
  'urn:cabinet:erro:item-ja-em-ordem',
  'urn:cabinet:erro:ordem-ja-enviada',
  'urn:cabinet:erro:faturamento-minimo-nao-atingido',
  // COMISSÕES (G8), herdadas do `sync:contract` da web#337. As cinco recusam
  // gestos de participação e fechamento — refechar período, origem já paga em
  // outro fechamento, mexer em participação já apurada, trocar o profissional
  // principal pela grade em vez da transferência, e relançar Reserva Técnica no
  // mesmo par (pedido, profissional). Não há o que recusar enquanto não há
  // handler: as treze operações respondem 501, e o próprio `fechamento.ts` diz
  // que "quem traduz para Problem Details é o handler, no dia em que o contrato
  // publicar a rota".
  'urn:cabinet:erro:periodo-ja-fechado',
  'urn:cabinet:erro:origem-ja-paga',
  'urn:cabinet:erro:participante-ja-apurado',
  'urn:cabinet:erro:profissional-exige-transferencia',
  'urn:cabinet:erro:reserva-ja-lancada',
  // SEPARAÇÃO E ENTREGA (G4), do mesmo `sync`. As seis recusam gestos de
  // liberação, separação e romaneio; a `0062` criou `deliveries` e
  // `order_fulfillments`, e os dez handlers ainda não existem.
  'urn:cabinet:erro:liberacao-acima-do-vendido',
  'urn:cabinet:erro:separacao-sem-liberacao',
  'urn:cabinet:erro:entrega-fechada',
  'urn:cabinet:erro:entrega-vazia',
  'urn:cabinet:erro:entrega-de-outro-pedido',
  'urn:cabinet:erro:entrega-sem-separacao',
]

type Tabela = {
  /** URN → título canônico, tirado da coluna `title`. */
  titulos: Map<string, string>
  /** `about:blank` não tem um título: tem a frase de cada status. */
  genericos: Map<number, string>
}

/** O vocabulário como o contrato o publica: o `enum` e a tabela da descrição. */
function vocabularioDoContrato(especificacao: string): { urns: string[]; tabela: Tabela } {
  const spec = JSON.parse(especificacao) as {
    components: { schemas: { ProblemType: { description: string; enum: string[] } } }
  }
  const { description, enum: urns } = spec.components.schemas.ProblemType
  return { urns, tabela: lerTabela(description) }
}

/**
 * A tabela é markdown dentro da descrição. Só as linhas de DADO interessam — a
 * de cabeçalho e a de separação caem fora pelo formato da primeira célula.
 */
function lerTabela(descricao: string): Tabela {
  const titulos = new Map<string, string>()
  const genericos = new Map<number, string>()

  for (const linha of descricao.split('\n')) {
    if (!linha.startsWith('|')) continue
    const celulas = linha
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim())
    if (celulas.length < 3) continue
    const tipo = semCrases(celulas[0] ?? '')
    if (tipo === '`type`' || tipo.startsWith('---')) continue

    if (tipo === 'about:blank') {
      // A célula descreve seis frases de uma vez: `Não autenticado` (401) · …
      for (const [, frase, status] of (celulas[2] ?? '').matchAll(/`([^`]+)` \((\d{3})\)/g)) {
        genericos.set(Number(status), frase ?? '')
      }
      continue
    }
    titulos.set(tipo, semCrases(celulas[2] ?? ''))
  }
  return { titulos, genericos }
}

function semCrases(celula: string): string {
  return celula.replace(/^`|`$/g, '')
}

/**
 * A REGRA. Cada divergência sai NOMEANDO a URN e os dois textos — quem lê a
 * falha não precisa abrir o contrato para saber o que mexer.
 */
function divergenciasDeTitulo(mapa: Record<string, string>, tabela: Tabela): string[] {
  return Object.entries(mapa)
    .map(([urn, titulo]) => {
      const doContrato = tabela.titulos.get(urn)
      if (doContrato === undefined) return `${urn}: não tem linha na tabela do contrato`
      if (doContrato !== titulo) {
        return `${urn}: o servidor manda "${titulo}", o contrato escreve "${doContrato}"`
      }
      return null
    })
    .filter((d): d is string => d !== null)
    .sort()
}

/** URN publicada no `enum` e sem linha na tabela — vocabulário sem significado. */
function urnsSemLinha(urns: readonly string[], tabela: Tabela): string[] {
  return urns.filter((urn) => urn !== 'about:blank' && !tabela.titulos.has(urn)).sort()
}

const { urns, tabela } = vocabularioDoContrato(readFileSync(CONTRATO, 'utf8'))
const DO_SERVIDOR: string[] = Object.values(TIPO).filter((t) => t !== TIPO.generico)

describe('1. o contrato, como ele está no disco', () => {
  it('a tabela foi lida — e tem uma linha por URN do enum', () => {
    // Piso de leitura: sem ele, uma expressão que parasse de casar leria zero
    // linha e o arquivo inteiro sairia verde percorrendo lista vazia.
    expect(tabela.titulos.size).toBeGreaterThanOrEqual(20)
    expect(urns.length).toBeGreaterThanOrEqual(20)
    expect(urnsSemLinha(urns, tabela)).toEqual([])
  })

  it('a linha do `about:blank` dá a frase dos seis status', () => {
    expect(Object.fromEntries(tabela.genericos)).toEqual(TITULO_GENERICO_POR_STATUS)
  })
})

describe('2. o que o servidor manda × o que o contrato escreve', () => {
  it('todo tipo emitido tem o título canônico, texto a texto', () => {
    expect(divergenciasDeTitulo(TITULO_POR_TIPO, tabela)).toEqual([])
  })

  it('o servidor emite todo o vocabulário, menos o que é do CLIENTE', () => {
    const naoEmitidas = urns.filter((u) => u !== 'about:blank' && !DO_SERVIDOR.includes(u))
    expect(naoEmitidas.sort()).toEqual([...AINDA_NAO_EMITIDAS, SO_DO_CLIENTE].sort())
  })

  it('a lista de dívida não guarda URN já emitida nem URN que sumiu do contrato', () => {
    // Os dois jeitos de `AINDA_NAO_EMITIDAS` virar cobertura de mentira: o
    // servidor passou a emitir e ninguém tirou a linha (e aí a URN deixou de ser
    // conferida contra a tabela de títulos), ou o contrato removeu a URN e a
    // entrada ficou órfã, afrouxando a igualdade do caso acima para sempre.
    const jaEmitidas = AINDA_NAO_EMITIDAS.filter((u) => DO_SERVIDOR.includes(u))
    expect(
      jaEmitidas,
      'URN em AINDA_NAO_EMITIDAS que o servidor JÁ emite — remova a linha',
    ).toEqual([])
    const orfas = AINDA_NAO_EMITIDAS.filter((u) => !urns.includes(u))
    expect(orfas, 'URN em AINDA_NAO_EMITIDAS que sumiu do contrato').toEqual([])
  })
})

describe('3. `tituloDe` — do tipo primeiro, do status só no `about:blank`', () => {
  it('a URN manda, e o status não interfere', () => {
    expect(tituloDe(TIPO.pedidoJaConvertido, 409)).toBe('Pedido já gerado')
    expect(tituloDe(TIPO.semSessao, 401)).toBe('Sem sessão')
  })

  it('`about:blank` cai na frase do status', () => {
    expect(tituloDe(TIPO.generico, 401)).toBe('Não autenticado')
    expect(tituloDe(TIPO.generico, 409)).toBe('Conflito')
  })

  it('status fora da tabela cai no balde da FAIXA, não num `Error` sem frase', () => {
    // 415 é alcançável de verdade — `content-type: application/xml` numa rota do
    // contrato (medido em `tests/http.test.ts`). A tabela não o cobre.
    expect(tituloDe(TIPO.generico, 415)).toBe('Requisição inválida')
    expect(tituloDe(TIPO.generico, 503)).toBe('Erro interno')
  })
})

describe('4. a guarda sabe ficar vermelha', () => {
  it('acusa título trocado, nomeando a URN e os dois textos', () => {
    const mentira = { ...TITULO_POR_TIPO, [TIPO.pedidoJaConvertido]: 'Conflito' }

    expect(divergenciasDeTitulo(mentira, tabela)).toEqual([
      'urn:cabinet:erro:pedido-ja-convertido: o servidor manda "Conflito", o contrato escreve "Pedido já gerado"',
    ])
  })

  it('acusa URN que o servidor emite e o contrato não conhece', () => {
    const inventada = {
      ...TITULO_POR_TIPO,
      'urn:cabinet:erro:credenciais-invalidas': 'Credencial inválida',
    }

    expect(divergenciasDeTitulo(inventada, tabela)).toEqual([
      'urn:cabinet:erro:credenciais-invalidas: não tem linha na tabela do contrato',
    ])
  })

  it('acusa URN do enum que ficou sem linha na tabela', () => {
    const semLinha: Tabela = { titulos: new Map(tabela.titulos), genericos: tabela.genericos }
    semLinha.titulos.delete(TIPO.semEmpresaAtiva)

    expect(urnsSemLinha(urns, semLinha)).toEqual([TIPO.semEmpresaAtiva])
  })
})
