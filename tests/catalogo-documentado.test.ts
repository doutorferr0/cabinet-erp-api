/**
 * `docs/catalogo-de-permissoes.md` × o catálogo de verdade.
 *
 * A fase 4 da issue #84 declara esse arquivo como a LISTA de onde cada issue de
 * módulo tira o NOME da permissão que vai criar — para que `compras:editar` não
 * nasça como `compras:gerenciar` numa PR e `pedidos:comprar` na seguinte. Um
 * documento com esse papel só serve enquanto estiver certo, e nada o media:
 *
 *   entre 24 e 25/08 o catálogo foi de 14 para 21 ações e o arquivo não mudou
 *   uma linha. Continuou dizendo que `precos:gerenciar` e `compras:editar`
 *   faltavam — as duas já com três famílias cada na matriz —, que
 *   `orcamento:imprimir` estava fora do catálogo, e que `/api/services` esperava
 *   `servicos:editar`, que nunca nasceu porque serviço entrou sob
 *   `produtos:editar`. Nada ficou vermelho.
 *
 * Este arquivo é o vermelho que faltava. Ele não julga o TEXTO — julga as três
 * tabelas que carregam afirmação conferível:
 *
 *   §1   o número de ações do catálogo;
 *   §3   a ponte legado × catálogo, cujo `estado` afirma o que existe hoje;
 *   §3a  as ações PREVISTAS, que por definição ainda não existem;
 *   §3b  cada ação e o conjunto EXATO de famílias que a exigem.
 *
 * ## Por que por igualdade, e não por presença
 *
 * `tests/procedencia.test.ts` já pagou esta lição: guarda que só exige "a linha
 * está lá" fica verde para sempre no dia em que a expressão deixa de casar, e
 * ninguém nota. Aqui cada tabela é lida, e a leitura vazia é FALHA declarada —
 * cabeçalho que não é encontrado reprova antes de qualquer asserção sobre o
 * conteúdo. A `describe` final exercita os cinco modos de reprovar contra
 * documentos de mentira, pelo mesmo motivo.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { PERMISSOES, PERMISSOES_DE_ACAO, PERMISSOES_FINAS } from '../src/core/auth/permissoes.ts'
import { MATRIZ } from '../src/core/http/classificacao.ts'

const CAMINHO_DO_DOC = path.resolve(import.meta.dirname, '..', 'docs', 'catalogo-de-permissoes.md')

const DOC = readFileSync(CAMINHO_DO_DOC, 'utf8')

/** Toda `modulo:acao` entre crases, na ordem em que aparecem. */
const CHAVE = /`([a-z]+:[a-z]+(?:-[a-z]+)*)`/g

/** Todo `/api/...` entre crases — a família de caminho, como a matriz a escreve. */
const FAMILIA = /`(\/[^`]+)`/g

/** O que a coluna `onde a borda a exige` da §3b diz quando não há família. */
const SEM_CAMINHO = 'não é por caminho'

type Linha = readonly string[]

/**
 * As células de uma tabela markdown, achada pelo texto EXATO do cabeçalho.
 *
 * Devolver `null` quando o cabeçalho não existe é metade da guarda: o chamador
 * é obrigado a tratar, e o caso de teste que trata reprova com o nome da tabela.
 * Um `[]` silencioso aqui deixaria toda asserção abaixo passar por vacuidade.
 */
function tabela(doc: string, cabecalho: string): Linha[] | null {
  const linhas = doc.split('\n')
  const inicio = linhas.findIndex((linha) => linha.trim() === cabecalho)
  if (inicio === -1) return null
  const corpo: Linha[] = []
  // +2 pula o cabeçalho e a linha de alinhamento (`|---|---|`).
  for (let i = inicio + 2; i < linhas.length; i++) {
    const linha = (linhas[i] ?? '').trim()
    if (!linha.startsWith('|')) break
    corpo.push(
      linha
        .slice(1, linha.endsWith('|') ? -1 : undefined)
        .split('|')
        .map((celula) => celula.trim()),
    )
  }
  return corpo
}

function chaves(texto: string): string[] {
  return [...texto.matchAll(CHAVE)].map((achado) => achado[1] ?? '').filter(Boolean)
}

function familias(texto: string): string[] {
  return [...texto.matchAll(FAMILIA)].map((achado) => achado[1] ?? '').filter(Boolean)
}

/**
 * A célula de índice `i`, ou vazio. Célula ausente é linha malformada, e linha
 * malformada tem de virar divergência nas asserções abaixo — nunca exceção que
 * derruba a bateria inteira antes de dizer QUAL linha estava torta.
 */
function col(linha: Linha, i: number): string {
  return linha[i] ?? ''
}

const PONTE = '| bloco do legado | folhas | ação | dona | estado |'
const PREVISTAS = '| ação prevista | dona | folha do legado que a justifica |'
const EXIGENCIAS = '| ação | onde a borda a exige |'
const MEDICOES = '| Fato | Onde | Valor |'
const CITADAS = '| chave citada | por que não é ação do catálogo |'

const catalogo = new Set<string>(PERMISSOES)

/** As famílias que exigem cada ação, do código — o lado direito da §3b. */
function familiasPorAcao(): Map<string, string[]> {
  const mapa = new Map<string, string[]>()
  for (const [familia, permissao] of MATRIZ) {
    const ja = mapa.get(permissao) ?? []
    ja.push(familia)
    mapa.set(permissao, ja)
  }
  return mapa
}

/** As ações que a borda NÃO cobra por família de caminho. */
const SEM_FAMILIA = new Set<string>([
  ...PERMISSOES_FINAS,
  ...PERMISSOES_DE_ACAO.map((acao) => acao.permissao),
])

describe('0. as tabelas existem e foram lidas de verdade', () => {
  // Sem estes quatro casos, todo o resto do arquivo poderia percorrer lista
  // vazia e ficar verde para sempre — o modo de falha que `procedencia` pagou.
  it.each([
    ['§1 — medições', MEDICOES, 5],
    ['§3 — a ponte', PONTE, 15],
    ['§3a — as previstas', PREVISTAS, 5],
    ['§3b — as exigências', EXIGENCIAS, 15],
  ])('%s tem cabeçalho e corpo', (nome, cabecalho, minimo) => {
    const linhas = tabela(DOC, cabecalho)
    expect(
      linhas,
      `${nome}: o cabeçalho \`${cabecalho}\` não está em docs/catalogo-de-permissoes.md. ` +
        'Ou a tabela mudou de forma e esta guarda parou de medir, ou ela foi apagada. ' +
        'Nos dois casos o documento deixou de ser conferível.',
    ).not.toBeNull()
    expect(linhas?.length ?? 0, `${nome}: menos linhas que o piso`).toBeGreaterThanOrEqual(minimo)
  })
})

describe('1. o número de ações da §1 é o do catálogo', () => {
  it('a linha "Ações no catálogo do Cabinet" traz PERMISSOES.length', () => {
    const linhas = tabela(DOC, MEDICOES) ?? []
    const linha = linhas.find((atual) => col(atual, 0).startsWith('Ações no catálogo'))
    expect(linha, 'a §1 não tem mais a linha de contagem de ações').toBeDefined()
    const numero = Number(
      col(linha ?? [], 2)
        .replace(/\*/g, '')
        .trim(),
    )
    expect(
      numero,
      'O número de ações da §1 envelheceu. Quem acrescenta permissão ao catálogo muda esta ' +
        'linha no MESMO commit — é por ela que se sabe, ao abrir o arquivo, se ele descreve o ' +
        'catálogo de hoje ou o de seis semanas atrás.',
    ).toBe(PERMISSOES.length)
  })
})

describe('2. o estado da §3 bate com o catálogo', () => {
  it('cada linha da ponte afirma o que o código confirma', () => {
    const divergentes: string[] = []
    for (const linha of tabela(DOC, PONTE) ?? []) {
      const bloco = col(linha, 0)
      const acoes = col(linha, 2)
      const estado = col(linha, 4)
      const citadas = chaves(acoes)
      const existem = citadas.filter((chave) => catalogo.has(chave))
      const faltam = citadas.filter((chave) => !catalogo.has(chave))
      const rotulo = `${bloco.slice(0, 48)} [${estado}]`
      if (estado === '✅' && (faltam.length > 0 || citadas.length === 0)) {
        divergentes.push(`${rotulo}: marcada ✅ mas ${faltam.join(', ') || 'não cita ação'}`)
      }
      if (estado === 'falta' && existem.length > 0) {
        divergentes.push(`${rotulo}: marcada falta mas ${existem.join(', ')} já está no catálogo`)
      }
      if (estado === 'parcial' && (existem.length === 0 || faltam.length === 0)) {
        divergentes.push(
          `${rotulo}: parcial exige uma de cada lado — existem [${existem.join(', ')}], ` +
            `faltam [${faltam.join(', ')}]`,
        )
      }
      if (estado === 'n/a' && citadas.length > 0) {
        divergentes.push(`${rotulo}: n/a mas cita ${citadas.join(', ')}`)
      }
    }
    expect(
      divergentes,
      'A ponte da §3 diverge do catálogo. É a asserção que teria pegado, no dia, o arquivo ' +
        'mandando quem fechasse a #114 criar `precos:gerenciar` — uma permissão que já existia ' +
        'com três famílias na matriz. Quem acrescenta ação vira a linha para ✅ na mesma PR.',
    ).toEqual([])
  })

  it('todo estado da §3 é um dos quatro do vocabulário', () => {
    // Sem isto, um `estado` escrito "OK" passaria em todas as regras acima sem
    // casar com nenhuma — verde por não ser medido, que é pior que vermelho.
    const fora = (tabela(DOC, PONTE) ?? [])
      .map((linha) => col(linha, 4))
      .filter((estado) => !['✅', 'falta', 'parcial', 'n/a'].includes(estado))
    expect(fora, 'estado fora do vocabulário declarado no topo da §3').toEqual([])
  })
})

describe('3. a §3a não descreve nada que já existe', () => {
  it('nenhuma ação prevista está no catálogo', () => {
    const nascidas = (tabela(DOC, PREVISTAS) ?? [])
      .flatMap((linha) => chaves(col(linha, 0)))
      .filter((chave) => catalogo.has(chave))
    expect(
      nascidas,
      'Ação listada como PREVISTA que já está no catálogo. As duas seções passam a dizer ' +
        'coisas opostas sobre a mesma chave, e quem lê a §3a primeiro cria de novo o que já ' +
        'existe. A linha sai da §3a e a da §3 vira ✅, no mesmo commit.',
    ).toEqual([])
  })

  it('toda ação citada na ponte e ausente do catálogo está declarada na §3a', () => {
    const previstas = new Set(
      (tabela(DOC, PREVISTAS) ?? []).flatMap((linha) => chaves(col(linha, 0))),
    )
    const orfas = [
      ...new Set(
        (tabela(DOC, PONTE) ?? [])
          .flatMap((linha) => chaves(col(linha, 2)))
          .filter((chave) => !catalogo.has(chave) && !previstas.has(chave)),
      ),
    ]
    expect(
      orfas,
      'Chave citada na ponte que não existe no catálogo nem está reservada na §3a. Ou é typo, ' +
        'ou é ação que alguém previu sem declarar dona — e é assim que o dialeto começa.',
    ).toEqual([])
  })
})

describe('4. a §3b bate com a MATRIZ por igualdade', () => {
  it('cada ação do catálogo tem linha, com o conjunto exato de famílias', () => {
    const documentado = new Map(
      (tabela(DOC, EXIGENCIAS) ?? []).map(
        (linha) => [chaves(col(linha, 0))[0] ?? '', col(linha, 1)] as const,
      ),
    )
    const real = familiasPorAcao()
    const divergentes: string[] = []

    for (const permissao of PERMISSOES) {
      const onde = documentado.get(permissao)
      if (onde === undefined) {
        divergentes.push(`${permissao}: sem linha na §3b`)
        continue
      }
      const esperadas = (real.get(permissao) ?? []).slice().sort()
      const citadas = familias(onde).slice().sort()
      if (esperadas.length === 0) {
        if (!onde.includes(SEM_CAMINHO)) {
          divergentes.push(
            `${permissao}: nenhuma família a exige, e a linha não diz "${SEM_CAMINHO}"`,
          )
        } else if (!SEM_FAMILIA.has(permissao)) {
          divergentes.push(
            `${permissao}: marcada "${SEM_CAMINHO}" sem estar em PERMISSOES_FINAS nem em ` +
              'PERMISSOES_DE_ACAO — permissão que ninguém exige é fantasia de catálogo',
          )
        }
        continue
      }
      if (JSON.stringify(esperadas) !== JSON.stringify(citadas)) {
        divergentes.push(
          `${permissao}: a §3b diz [${citadas.join(', ')}] e a matriz diz [${esperadas.join(', ')}]`,
        )
      }
    }

    for (const [permissao] of documentado) {
      if (permissao !== undefined && !catalogo.has(permissao)) {
        divergentes.push(`${permissao}: linha na §3b para ação que não está no catálogo`)
      }
    }

    expect(
      divergentes,
      'A §3b deixou de ser foto da matriz. Família nova entra nela e nesta tabela no mesmo ' +
        'commit — a §3b é o que diz, a quem abre o documento, por onde cada ação é cobrada.',
    ).toEqual([])
  })
})

describe('5. nenhuma chave inventada no documento inteiro', () => {
  it('toda `modulo:acao` do texto está no catálogo, na §3a ou declarada como citação', () => {
    // A terceira porta é estreita de propósito. O documento PRECISA citar nomes
    // que não existem — `compras:gerenciar` é o exemplo de dialeto do próprio
    // cabeçalho —, e uma isenção genérica ("ignore o que estiver em prosa")
    // deixaria passar o typo junto. Cada citação é declarada em tabela, com o
    // motivo, e é isso que separa exemplo de engano.
    const previstas = new Set(
      (tabela(DOC, PREVISTAS) ?? []).flatMap((linha) => chaves(col(linha, 0))),
    )
    const citadas = new Set((tabela(DOC, CITADAS) ?? []).flatMap((linha) => chaves(col(linha, 0))))
    const inventadas = [
      ...new Set(
        chaves(DOC).filter(
          (chave) => !catalogo.has(chave) && !previstas.has(chave) && !citadas.has(chave),
        ),
      ),
    ]
    expect(
      inventadas,
      'Chave `modulo:acao` citada no documento que não é do catálogo, não está reservada na ' +
        '§3a e não está declarada como citação. Este arquivo é de onde as issues copiam o nome: ' +
        'um typo aqui vira permissão com nome errado no código de outra pessoa, e renomear ação ' +
        'em uso é migração de dado.',
    ).toEqual([])
  })

  it('nenhuma chave declarada como citação é ação de verdade', () => {
    // O par da regra acima: uma citação que VIRE ação tem de sair desta tabela,
    // senão ela passa a isentar do teste a própria permissão que existe — e a
    // regra 5 fica cega justamente onde ela mais importa.
    const viraram = (tabela(DOC, CITADAS) ?? [])
      .flatMap((linha) => chaves(col(linha, 0)))
      .filter((chave) => catalogo.has(chave))
    expect(
      viraram,
      'Chave declarada como "citação, não é ação" que entrou no catálogo. A linha sai da tabela ' +
        'de citações no mesmo commit em que a ação nasce.',
    ).toEqual([])
  })
})

describe('6. a guarda sabe reprovar', () => {
  // Os cinco modos, contra documentos de mentira. Sem eles, qualquer mudança de
  // forma nas tabelas reais desligaria as asserções acima em silêncio.
  const CABECALHO_PONTE = `${PONTE}\n|---|--:|---|---|---|`
  const CABECALHO_3B = `${EXIGENCIAS}\n|---|---|`

  it('tabela ausente é null, não lista vazia', () => {
    expect(tabela('# doc sem tabela nenhuma', PONTE)).toBeNull()
  })

  it('lê as células de uma tabela de mentira', () => {
    const doc = `${CABECALHO_PONTE}\n| bloco | 3 | \`a:b\` | #1 | ✅ |\n\ntexto depois`
    expect(tabela(doc, PONTE)).toEqual([['bloco', '3', '`a:b`', '#1', '✅']])
  })

  /**
   * A primeira linha de uma tabela de mentira, ou erro. O `throw` é o ponto: um
   * `?? []` aqui faria o caso de teste medir lista vazia se o parser quebrasse —
   * exatamente o silêncio que este `describe` existe para impedir.
   */
  function primeiraLinha(doc: string, cabecalho: string): readonly string[] {
    const [linha] = tabela(doc, cabecalho) ?? []
    if (linha === undefined) throw new Error(`tabela de mentira sem corpo: ${cabecalho}`)
    return linha
  }

  it('✅ com ação que não existe é divergência', () => {
    const doc = `${CABECALHO_PONTE}\n| bloco | 3 | \`fantasia:inventada\` | — | ✅ |`
    const acoes = col(primeiraLinha(doc, PONTE), 2)
    expect(chaves(acoes).every((chave) => catalogo.has(chave))).toBe(false)
  })

  it('falta com ação que já existe é divergência', () => {
    const doc = `${CABECALHO_PONTE}\n| bloco | 3 | \`compras:editar\` | #162 | falta |`
    const acoes = col(primeiraLinha(doc, PONTE), 2)
    expect(chaves(acoes).some((chave) => catalogo.has(chave))).toBe(true)
  })

  it('§3b com família a menos é divergência', () => {
    const doc = `${CABECALHO_3B}\n| \`compras:editar\` | \`/api/purchase-orders\` |`
    const citadas = familias(col(primeiraLinha(doc, EXIGENCIAS), 1))
    const esperadas = familiasPorAcao().get('compras:editar') ?? []
    expect(citadas.length).toBeLessThan(esperadas.length)
  })

  it('o par de tabelas do doc real não é vazio — a leitura mediu algo', () => {
    expect((tabela(DOC, PONTE) ?? []).length).toBeGreaterThan(0)
    expect((tabela(DOC, EXIGENCIAS) ?? []).length).toBe(PERMISSOES.length)
  })
})
