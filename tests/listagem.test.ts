/**
 * A FRONTEIRA DA LISTAGEM, medida por LINHA — não por status.
 *
 * `src/core/listagem/` decide antes do banco: `pageSize` acima do teto, campo
 * fora da whitelist e operador fora do vocabulário são **400**, e cada um dos
 * treze operadores vira um recorte de SQL. A prova negativa não alcança nada
 * disto — desligar o RLS não muda um 400 de paginação, e `FORCE` fora não faz o
 * `iLike` deixar de escapar `%`.
 *
 * **Por que esta bateria existe, e por que ela mede linha:** o modo de falhar
 * deste módulo é o SILÊNCIO. Filtro ignorado responde 200 com a lista inteira
 * (foi o defeito da api#62 e, do outro lado, o da web#297); `pageSize` aparado
 * responde 200 com 100 linhas e faz quem pediu 500 concluir que só existem 100.
 * Nenhuma asserção de `statusCode` vê os dois. Por isso cada caso aqui nomeia
 * QUAIS registros voltaram, contra um cenário de tamanho conhecido.
 *
 * **E por que contra Postgres de verdade:** metade do que este módulo escreve só
 * significa alguma coisa no servidor — `sem_acento`, os casts por variante, o
 * `ESCAPE '\'` do LIKE, `= ANY (SELECT ... FROM unnest(...))`. Conferir a STRING
 * de SQL montada seria escrever a implementação duas vezes e chamar a segunda de
 * teste: ela passaria com o cast trocado, com o escape ausente e com o extremo
 * da faixa errado.
 *
 * Dois recursos, porque um só não tem as cinco variantes: `/api/partners` serve
 * `text`, `boolean` e `uuid`; `/api/quotes` serve `number` e `date`. Os dois
 * publicam `filters` no contrato com a mesma whitelist do `sortBy`.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

/** Os parceiros do cenário, por apelido — o teste fala por nome, não por uuid. */
const parceiro: Record<string, string> = {}

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  await semearCenario()

  cookie = await entrar()
  const trocou = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: banco.cenario.abacaxi },
  })
  expect(trocou.statusCode, trocou.body).toBe(204)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(): Promise<string> {
  return entrarComo(pessoas.operador.email)
}

async function entrarComo(email: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: pessoas.senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

/**
 * O cenário é semeado por SQL, com o DONO, e não pelas rotas de escrita.
 *
 * O que se mede aqui são os recortes, e eles precisam de valores que as rotas
 * não deixam gravar: `tradeName` em branco (`''`) ao lado de `tradeName` nulo —
 * que é a distinção inteira do `isEmpty` —, `document` ausente e `code` ausente,
 * que é o que faz `notInArray` se comportar diferente de `ne`. Montar isso pelo
 * POST exigiria burlar o schema do contrato, e o cenário passaria a medir a
 * validação em vez do filtro.
 */
async function semearCenario(): Promise<void> {
  const inserirParceiro = async (
    apelido: string,
    legalName: string,
    tradeName: string | null,
    documento: string | null,
    codigo: string | null,
    ativo: boolean,
    paiApelido: string | null,
  ) => {
    const { rows } = await banco.dono.query<{ id: string }>(
      `INSERT INTO partners (document, legal_name, trade_name, is_customer, parent_id)
       VALUES ($1, $2, $3, true, $4) RETURNING id`,
      [documento, legalName, tradeName, paiApelido === null ? null : parceiro[paiApelido]],
    )
    const id = rows[0]?.id
    if (id === undefined) throw new Error(`parceiro ${apelido} não nasceu`)
    parceiro[apelido] = id
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query(
        `INSERT INTO partner_tenant (tenant_id, partner_id, code, active) VALUES ($1, $2, $3, $4)`,
        [banco.cenario.abacaxi, id, codigo, ativo],
      )
    })
  }

  // `Luminárias Álfa` carrega DOIS acentos de propósito: é o que separa
  // `sem_acento` presente de `sem_acento` ausente numa busca por `luminarias`.
  await inserirParceiro('alfa', 'Luminárias Álfa', 'Álfa', '11111111000101', 'A-100', true, null)
  // Sem nome fantasia (NULL) e INATIVO — é a linha que `ne` e `notILike` têm de
  // incluir, e que um `<>` solto deixaria de fora.
  await inserirParceiro('beta', 'Beta Comércio', null, '22222222000102', 'B-200', false, 'alfa')
  // Nome fantasia VAZIO (`''`), não nulo: `isEmpty` cobre os dois, e é a única
  // diferença entre `IS NULL` e a condição inteira.
  await inserirParceiro('gama', 'Gama 50% Off', '', '33333333000103', 'C-300', true, null)
  // `document` e `code` ausentes: é este parceiro que mostra `notInArray`
  // descartando o NULL, enquanto `ne` o mantém.
  await inserirParceiro('delta', 'Delta_Sub', 'Delta', null, null, true, 'alfa')
  // O vizinho que só existe para provar que `_` do LIKE está escapado: sem o
  // escape, procurar `Delta_Sub` casaria com `DeltaXSub` também.
  await inserirParceiro('deltax', 'DeltaXSub', 'Delta X', '55555555000105', 'E-500', true, null)

  const orcamento = async (
    numero: number,
    emitido: string | null,
    expira: string | null,
    cliente: string,
    obra: string | null,
  ) => {
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (c) => {
      await c.query(
        `INSERT INTO quotes (tenant_id, number, issued_at, expires_at, customer_id, customer_name, project_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [banco.cenario.abacaxi, numero, emitido, expira, parceiro.alfa, cliente, obra],
      )
    })
  }

  // Números e datas espaçados: `lt` e `lte` sobre `202` e sobre `2026-08-05` só
  // se distinguem porque existe uma linha EXATAMENTE no limite.
  await orcamento(101, '2026-08-01', '2026-08-06', 'Cliente Um', 'Obra Alfa')
  await orcamento(202, '2026-08-05', null, 'Cliente Dois', 'Obra Beta')
  await orcamento(303, '2026-08-10', '2026-08-15', 'Cliente Três', null)
}

type Condicao = { field: string; operator: string; value?: unknown }

function consulta(filtros: Condicao[], extra = ''): string {
  return `filters=${encodeURIComponent(JSON.stringify(filtros))}${extra}`
}

async function pedir(caminho: string, consultaCrua: string) {
  return app.inject({ method: 'GET', url: `${caminho}?${consultaCrua}`, headers: { cookie } })
}

/**
 * Os `legalName` que voltaram, em ordem — a resposta reduzida ao que se afirma.
 *
 * **Todas as sondas levam `role=customer`, e isso não é decoração.** O cenário
 * comum de `subirBanco` já semeia um parceiro por empresa (`Parceiro ABA …`),
 * `is_supplier` e não `is_customer`. Recortar pelo papel isola os CINCO deste
 * arquivo, cujos valores foram escolhidos um a um, e ainda deixa toda sonda
 * exercitando as condições FIXAS do recurso: se elas sumissem, o sexto apareceria
 * em cada caso, e nenhum deles passaria.
 */
async function nomes(filtros: Condicao[], extra = ''): Promise<string[]> {
  const r = await pedir('/api/partners', `${consulta(filtros, extra)}&role=customer`)
  expect(r.statusCode, r.body).toBe(200)
  return (r.json().rows as { legalName: string }[]).map((l) => l.legalName)
}

/** Os `number` dos orçamentos que voltaram, em ordem. */
async function numeros(filtros: Condicao[], extra = ''): Promise<string[]> {
  const r = await pedir('/api/quotes', consulta(filtros, extra))
  expect(r.statusCode, r.body).toBe(200)
  return (r.json().rows as { number: string }[]).map((l) => String(l.number))
}

/** O corpo problem+json de uma recusa, conferido como problem+json. */
async function recusa(caminho: string, consultaCrua: string, tipo: string) {
  const r = await pedir(caminho, consultaCrua)
  expect(r.statusCode, r.body).toBe(400)
  expect(r.headers['content-type']).toContain('application/problem+json')
  const corpo = r.json()
  // O discriminador viaja em `type`, e é ele que a tela lê. Conferir só o status
  // deixaria passar a URN trocada por outra do mesmo código — que é exatamente o
  // que `problema.ts` existe para impedir.
  expect(corpo.type, r.body).toBe(tipo)
  return corpo
}

describe('1. os três 400 de fronteira — recusa em voz alta, nunca silêncio', () => {
  it('`pageSize` acima do teto é 400, e não uma lista aparada em 100', async () => {
    const corpo = await recusa(
      '/api/partners',
      'pageSize=101',
      'urn:cabinet:erro:paginacao-invalida',
    )
    // O teto aparece na frase: quem pediu 500 precisa saber qual é o máximo, e
    // não só que 500 não serve.
    expect(corpo.detail).toContain('100')
    expect(corpo.title).toBe('Paginação inválida')
  })

  it('o teto em si passa — 100 é aceito, 101 não', async () => {
    const r = await pedir('/api/partners', 'pageSize=100')
    expect(r.statusCode, r.body).toBe(200)
  })

  it('`pageSize` zero e `page` zero também são 400, e a frase diz o quê', async () => {
    const tamanho = await recusa(
      '/api/partners',
      'pageSize=0',
      'urn:cabinet:erro:paginacao-invalida',
    )
    expect(tamanho.detail).toContain('pageSize')
    const pagina = await recusa('/api/partners', 'page=0', 'urn:cabinet:erro:paginacao-invalida')
    // `detail` vazio faria a tela imprimir um cabeçalho sem explicação — e é o
    // `detail`, não o `type`, que diz à pessoa o que ela digitou de errado.
    expect(pagina.detail).toContain('page')
    expect(pagina.detail).toContain('1')
  })

  it('campo fora da whitelist do `filters` é 400 com a whitelist na mensagem', async () => {
    const corpo = await recusa(
      '/api/partners',
      consulta([{ field: 'email', operator: 'isNotEmpty' }]),
      'urn:cabinet:erro:filtro-invalido',
    )
    expect(corpo.detail).toContain('email')
    // Com o separador, e não só os nomes: `', '` virando `''` faz a whitelist
    // sair como `codelegalNametradeName` — tecnicamente presente, ilegível para
    // quem precisa escolher um campo válido.
    expect(corpo.detail).toContain('code, legalName')
  })

  it('operador fora do vocabulário é 400, e a mensagem lista o vocabulário', async () => {
    const corpo = await recusa(
      '/api/partners',
      consulta([{ field: 'legalName', operator: 'contains', value: 'Alfa' }]),
      'urn:cabinet:erro:filtro-invalido',
    )
    // `contains` é o nome que a outra ponta usa; sem esta recusa ele não
    // recortaria nada e a listagem devolveria TUDO com o filtro na tela.
    expect(corpo.detail).toContain('contains')
    expect(corpo.detail).toContain('iLike, notILike')
  })

  it('`sortBy` fora da whitelist é 400 — e a whitelist vai na frase', async () => {
    const corpo = await recusa(
      '/api/partners',
      'sortBy=email',
      'urn:cabinet:erro:ordenacao-invalida',
    )
    expect(corpo.detail).toContain('code, legalName')
  })

  it('`filters` que não é JSON, e JSON que não é array, são 400 com frases DIFERENTES', async () => {
    const solto = await recusa(
      '/api/partners',
      'filters=nao-e-json',
      'urn:cabinet:erro:filtro-invalido',
    )
    expect(solto.detail).toContain('JSON')
    const objeto = await recusa(
      '/api/partners',
      `filters=${encodeURIComponent('{"field":"legalName"}')}`,
      'urn:cabinet:erro:filtro-invalido',
    )
    // As duas partilham o `type` — é a frase que separa "não deu para ler" de
    // "li, e não é uma lista". Iguais, a tela não teria o que dizer.
    expect(objeto.detail).toContain('array')
  })

  it('`filters` vazio (`[]` ou ausente) NÃO é erro — é ausência de filtro', async () => {
    expect(await nomes([])).toHaveLength(5)
    const r = await pedir('/api/partners', 'filters=&role=customer')
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().total).toBe(5)
  })
})

describe('2. cada operador recorta o que promete (`text`)', () => {
  it('`iLike` ignora caixa E acento nos dois lados', async () => {
    expect(await nomes([{ field: 'legalName', operator: 'iLike', value: 'luminarias' }])).toEqual([
      'Luminárias Álfa',
    ])
  })

  it('`%` digitado é texto procurado, não curinga — senão viria a lista inteira', async () => {
    expect(await nomes([{ field: 'legalName', operator: 'iLike', value: '50%' }])).toEqual([
      'Gama 50% Off',
    ])
  })

  it('`_` digitado também é literal — `Delta_Sub` não casa com `DeltaXSub`', async () => {
    expect(await nomes([{ field: 'legalName', operator: 'iLike', value: 'Delta_Sub' }])).toEqual([
      'Delta_Sub',
    ])
  })

  it('`notILike` inclui a linha com valor NULL — "não contém" claramente a inclui', async () => {
    const achados = await nomes([{ field: 'tradeName', operator: 'notILike', value: 'Alfa' }])
    // `Beta Comércio` tem `trade_name` NULL. Um `NOT LIKE` solto o deixaria de
    // fora, e a lista responderia menos do que a pergunta pede.
    expect(achados).toContain('Beta Comércio')
    expect(achados).not.toContain('Luminárias Álfa')
  })

  it('`eq` em texto compara sem acento — o operador digita sem, o dado tem', async () => {
    expect(await nomes([{ field: 'legalName', operator: 'eq', value: 'Luminarias Alfa' }])).toEqual(
      ['Luminárias Álfa'],
    )
  })

  it('`ne` em texto inclui o NULL, pelo mesmo motivo do `notILike`', async () => {
    const achados = await nomes([{ field: 'tradeName', operator: 'ne', value: 'Álfa' }])
    expect(achados).toContain('Beta Comércio')
    expect(achados).not.toContain('Luminárias Álfa')
  })

  it('`isEmpty` cobre NULL **e** string vazia — as duas são "em branco" na tela', async () => {
    const achados = await nomes([{ field: 'tradeName', operator: 'isEmpty' }])
    expect(achados.sort()).toEqual(['Beta Comércio', 'Gama 50% Off'])
  })

  it('`isNotEmpty` é o complemento exato', async () => {
    const achados = await nomes([{ field: 'tradeName', operator: 'isNotEmpty' }])
    // `DeltaXSub` antes de `Delta_Sub`: o `sort()` do JS compara por code unit,
    // e `X` (0x58) vem antes de `_` (0x5F). A ordem aqui é a do JS, não a do
    // Postgres — o que se afirma é o CONJUNTO.
    expect(achados.sort()).toEqual(['DeltaXSub', 'Delta_Sub', 'Luminárias Álfa'])
  })
})

describe('3. `inArray` / `notInArray` — e a lista vazia, que não pode virar erro de sintaxe', () => {
  it('`inArray` traz os listados, e compara sem acento', async () => {
    const achados = await nomes([
      { field: 'legalName', operator: 'inArray', value: ['Luminarias Alfa', 'Beta Comercio'] },
    ])
    expect(achados.sort()).toEqual(['Beta Comércio', 'Luminárias Álfa'])
  })

  it('`inArray` com lista VAZIA não recorta nada, e diz isso sem `IN ()`', async () => {
    // `IN ()` é erro de sintaxe no Postgres: sem o `false` explícito, este caso
    // sairia 500 em vez de "nenhum registro atende".
    expect(await nomes([{ field: 'code', operator: 'inArray', value: [] }])).toEqual([])
  })

  it('`notInArray` com lista vazia devolve TUDO — o complemento de nada', async () => {
    expect(await nomes([{ field: 'code', operator: 'notInArray', value: [] }])).toHaveLength(5)
  })

  it('`notInArray` exclui os listados — e a linha de valor NULL fica de fora', async () => {
    const achados = await nomes([{ field: 'code', operator: 'notInArray', value: ['A-100'] }])
    expect(achados).not.toContain('Luminárias Álfa')
    // ACHADO, afirmado como está: `Delta_Sub` tem `code` NULL e some daqui,
    // enquanto o `ne` do §2 mantém o NULL. `NOT (x = ANY ...)` sobre NULL é NULL,
    // e NULL não passa no WHERE. Os dois operadores respondem perguntas quase
    // iguais com regras diferentes de NULL — está anotado na PR, e o dia em que
    // isso for decidido de outro jeito, este caso reprova em vez de mudar calado.
    expect(achados).not.toContain('Delta_Sub')
    expect(achados.sort()).toEqual(['Beta Comércio', 'DeltaXSub', 'Gama 50% Off'])
  })
})

describe('4. as variantes existem para valer — `boolean` e `uuid` não são texto', () => {
  it('`eq` num booleano compara booleano, não a string `false`', async () => {
    expect(await nomes([{ field: 'active', operator: 'eq', value: 'false' }])).toEqual([
      'Beta Comércio',
    ])
  })

  it('`eq` num uuid recorta os filhos — é por aqui que a hierarquia sai', async () => {
    const achados = await nomes([
      { field: 'parentId', operator: 'eq', value: parceiro.alfa as string },
    ])
    expect(achados.sort()).toEqual(['Beta Comércio', 'Delta_Sub'])
  })

  it('`isEmpty` num uuid acha quem não tem pai', async () => {
    const achados = await nomes([{ field: 'parentId', operator: 'isEmpty' }])
    expect(achados.sort()).toEqual(['DeltaXSub', 'Gama 50% Off', 'Luminárias Álfa'])
  })
})

describe('5. ordem e faixa — `number` e `date`, onde o extremo decide', () => {
  it('`lt` e `lte` se distinguem na linha que está EXATAMENTE no limite', async () => {
    expect(await numeros([{ field: 'number', operator: 'lt', value: '202' }])).toEqual(['101'])
    expect(await numeros([{ field: 'number', operator: 'lte', value: '202' }])).toEqual([
      '101',
      '202',
    ])
  })

  it('`gt` e `gte` idem, do outro lado', async () => {
    expect(await numeros([{ field: 'number', operator: 'gt', value: '202' }])).toEqual(['303'])
    expect(await numeros([{ field: 'number', operator: 'gte', value: '202' }])).toEqual([
      '202',
      '303',
    ])
  })

  it('número compara como NÚMERO — `101` não é maior que `99` por texto', async () => {
    // Comparado como texto, `'101' > '99'` é falso e o orçamento 101 sumiria.
    expect(await numeros([{ field: 'number', operator: 'gt', value: '99' }])).toEqual([
      '101',
      '202',
      '303',
    ])
  })

  it('`isBetween` é FECHADO nos dois extremos — "entre 01 e 05" inclui o 05', async () => {
    expect(
      await numeros([
        { field: 'issuedAt', operator: 'isBetween', value: ['2026-08-01', '2026-08-05'] },
      ]),
    ).toEqual(['101', '202'])
  })

  it('ponta em branco é extremo ABERTO, nas duas pontas', async () => {
    expect(
      await numeros([{ field: 'issuedAt', operator: 'isBetween', value: ['', '2026-08-05'] }]),
    ).toEqual(['101', '202'])
    expect(
      await numeros([{ field: 'issuedAt', operator: 'isBetween', value: ['2026-08-10', ''] }]),
    ).toEqual(['303'])
  })

  it('faixa sem ponta nenhuma não recorta nada — e não vira SQL quebrado', async () => {
    expect(await numeros([{ field: 'issuedAt', operator: 'isBetween', value: ['', ''] }])).toEqual([
      '101',
      '202',
      '303',
    ])
  })

  it('`isBetween` com valor escalar vira "a partir de" — a faixa em digitação', async () => {
    expect(
      await numeros([{ field: 'issuedAt', operator: 'isBetween', value: '2026-08-10' }]),
    ).toEqual(['303'])
  })

  it('data NULA não entra em comparação de ordem — `expiresAt` ausente fica fora', async () => {
    expect(await numeros([{ field: 'expiresAt', operator: 'gte', value: '2026-08-01' }])).toEqual([
      '101',
      '303',
    ])
  })
})

describe('6. junção: uma só para a lista inteira', () => {
  it('o padrão é `and` — as condições se somam', async () => {
    const achados = await nomes([
      { field: 'legalName', operator: 'iLike', value: 'Delta' },
      { field: 'code', operator: 'eq', value: 'E-500' },
    ])
    expect(achados).toEqual(['DeltaXSub'])
  })

  it('`joinOperator=or` soma com OU', async () => {
    const achados = await nomes(
      [
        { field: 'legalName', operator: 'eq', value: 'Beta Comércio' },
        { field: 'legalName', operator: 'eq', value: 'Gama 50% Off' },
      ],
      '&joinOperator=or',
    )
    expect(achados.sort()).toEqual(['Beta Comércio', 'Gama 50% Off'])
  })

  it('`joinOperator` fora do enum morre no SCHEMA, antes de virar `and` calado', async () => {
    // MEDIDO, e melhor do que o módulo sozinho faria: `sqlDoFiltro` trata
    // "não é `or`" como `and`, o que sozinho aceitaria `xor` em silêncio. Só que
    // o parâmetro é enumerado no contrato, e o schema do glue recusa na borda —
    // 400 `about:blank`, com o caminho do parâmetro na frase. As duas camadas
    // juntas é que fazem "junção desconhecida" nunca virar resultado errado.
    const r = await pedir(
      '/api/partners',
      `${consulta([{ field: 'legalName', operator: 'eq', value: 'Beta Comércio' }])}&joinOperator=xor`,
    )
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().detail).toContain('joinOperator')
  })
})

describe('7. `q`, página e ordem — o resto da fronteira', () => {
  it('`q` procura em várias colunas com OR, e some com o acento', async () => {
    expect(await nomes([], '&q=alfa')).toEqual(['Luminárias Álfa'])
    // Documento entra sem máscara, que é como o dado é guardado.
    expect(await nomes([], '&q=22222222000102')).toEqual(['Beta Comércio'])
  })

  it('`%` no `q` é texto, não curinga — senão a busca traria tudo', async () => {
    expect(await nomes([], `&q=${encodeURIComponent('50%')}`)).toEqual(['Gama 50% Off'])
  })

  it('`q` e `filters` se somam com AND', async () => {
    expect(
      await nomes([{ field: 'active', operator: 'eq', value: 'true' }], '&q=Delta'),
    ).toHaveLength(2)
    expect(await nomes([{ field: 'active', operator: 'eq', value: 'false' }], '&q=Delta')).toEqual(
      [],
    )
  })

  it('`page` desloca por MULTIPLICAÇÃO — página 2 de tamanho 2 começa na terceira linha', async () => {
    // Tamanho 2, e não 1, de propósito: com `pageSize=1` o deslocamento de
    // `(page-1) * tamanho` e o de `(page-1) / tamanho` dão o MESMO 1, e o caso
    // não distinguiria os dois. Com tamanho 2 eles são 2 e 0,5.
    const r = await pedir('/api/quotes', 'sortBy=number&page=2&pageSize=2')
    expect(r.statusCode, r.body).toBe(200)
    const corpo = r.json()
    expect((corpo.rows as { number: string }[]).map((l) => String(l.number))).toEqual(['303'])
    // `total` é o da CONSULTA, não o da página — é o que diz quantas páginas há.
    expect(corpo.total).toBe(3)
  })

  it('página 1 do mesmo tamanho traz as duas primeiras — o par que fecha a conta', async () => {
    const r = await pedir('/api/quotes', 'sortBy=number&page=1&pageSize=2')
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json().rows as { number: string }[]).map((l) => String(l.number))).toEqual([
      '101',
      '202',
    ])
  })

  it('`sortDesc` inverte, e o `total` não muda com a ordem', async () => {
    const r = await pedir('/api/quotes', 'sortBy=number&sortDesc=true')
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json().rows as { number: string }[]).map((l) => String(l.number))).toEqual([
      '303',
      '202',
      '101',
    ])
  })

  it('ordenar por campo com empate mantém ordem ESTÁVEL pelo desempate', async () => {
    // Três parceiros têm `active = true`. Sem o desempate por `legalName`, a
    // ordem entre eles seria a que o Postgres quisesse — e a página 2 poderia
    // repetir uma linha da página 1.
    const primeira = await nomes([], '&sortBy=active&page=1&pageSize=5')
    const denovo = await nomes([], '&sortBy=active&page=1&pageSize=5')
    expect(primeira).toEqual(denovo)
    expect(primeira[0]).toBe('Beta Comércio')
    // A ordem dos empatados é a do POSTGRES, pela collation do banco — e é por
    // isso que ela é afirmada aqui em vez de calculada: `DeltaXSub` antes de
    // `Delta_Sub` é o que o servidor responde, e o desempate existe para que
    // essa resposta seja sempre a MESMA. Sem ele, a página 2 poderia repetir uma
    // linha da página 1.
    expect(primeira.slice(1)).toEqual(['DeltaXSub', 'Delta_Sub', 'Gama 50% Off', 'Luminárias Álfa'])
  })
})

describe('8. o que a fronteira faz ANTES de montar a consulta', () => {
  it('`q` é aparado nas pontas — o espaço colado não vira busca por espaço', async () => {
    // Sem o `trim`, `q=' alfa '` procuraria o espaço junto e não acharia nada.
    expect(await nomes([], `&q=${encodeURIComponent('  alfa  ')}`)).toEqual(['Luminárias Álfa'])
  })

  it('`q` só de espaços é o mesmo que não buscar — não recorta a lista', async () => {
    expect(await nomes([], `&q=${encodeURIComponent('   ')}`)).toHaveLength(5)
  })

  it('`_` no `q` é literal, como o `%`', async () => {
    expect(await nomes([], `&q=${encodeURIComponent('Delta_Sub')}`)).toEqual(['Delta_Sub'])
  })

  it('a contrabarra também é escapada — senão ela consome o escape seguinte', async () => {
    // Ninguém tem contrabarra no nome: o que se afirma é que a busca RESPONDE,
    // em vez de estourar `invalid escape sequence` no Postgres.
    expect(await nomes([], `&q=${encodeURIComponent('\\')}`)).toEqual([])
  })

  it('as condições FIXAS do recurso continuam valendo junto com o filtro', async () => {
    // `role` é condição que o RECURSO impõe, não o operador. Os dois papéis
    // partem o mesmo conjunto sem sobra: os CINCO deste arquivo são `customer`,
    // e o `Parceiro ABA …` do cenário comum é `supplier`. Sem as condições
    // fixas, os dois recortes devolveriam os seis.
    const fornecedores = await pedir('/api/partners', 'role=supplier')
    expect(fornecedores.statusCode, fornecedores.body).toBe(200)
    expect(fornecedores.json().total).toBe(1)
    const clientes = await pedir('/api/partners', 'role=customer')
    expect(clientes.json().total).toBe(5)
    const todos = await pedir('/api/partners', '')
    expect(todos.json().total).toBe(6)
  })
})

describe('9. problem+json — o discriminador que o serializador não pode apagar', () => {
  it('sem sessão, o 401 traz frase E `type`, não um corpo vazio', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/partners' })
    expect(r.statusCode, r.body).toBe(401)
    const corpo = r.json()
    expect(corpo.type).toBe('urn:cabinet:erro:sem-sessao')
    expect(corpo.title).toBe('Sem sessão')
    // A frase padrão é a que a tela imprime: `detail` vazio deixaria o operador
    // sem nada escrito na página.
    expect(corpo.detail).toBeTruthy()
    expect(corpo.status).toBe(401)
  })

  it('id inexistente é 404 com `nao-encontrado`, e o `instance` diz onde foi', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners/00000000-0000-4000-8000-000000000000',
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(404)
    const corpo = r.json()
    expect(corpo.type).toBe('urn:cabinet:erro:nao-encontrado')
    expect(corpo.detail).toBeTruthy()
    expect(corpo.instance).toContain('/api/partners/')
  })

  it('documento repetido é 409 e traz `existingPartnerId` — a extensão declarada', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: {
        document: '11111111000101',
        legalName: 'Repetida LTDA',
        tradeName: null,
        email: null,
        isCustomer: true,
        isSupplier: false,
        isProfessional: false,
        code: null,
        paymentTerms: null,
        active: true,
      },
    })
    expect(r.statusCode, r.body).toBe(409)
    const corpo = r.json()
    expect(corpo.type).toBe('urn:cabinet:erro:documento-ja-cadastrado')
    // Sem este campo o 409 vira beco sem saída: é ele que habilita "vincular ao
    // cadastro existente". E ele só chega ao cliente porque o contrato o declara
    // — um membro não declarado o serializador apagaria em silêncio.
    expect(corpo.existingPartnerId).toBe(parceiro.alfa)
  })

  it('sem empresa ativa, o DETALHE por id é 409 — e a LISTA é vazia, não erro', async () => {
    // Quem não tem vínculo NENHUM — estado legítimo, não erro: é o operador
    // recém-criado. Não serve entrar com o `operador` e não escolher empresa: o
    // login já o coloca numa das empresas em que ele tem vínculo, e o detalhe
    // responderia 404 em vez de 409, medindo outra coisa.
    const novo = await entrarComo(pessoas.semVinculo.email)
    const detalhe = await app.inject({
      method: 'GET',
      url: '/api/partners/00000000-0000-4000-8000-000000000000',
      headers: { cookie: novo },
    })
    expect(detalhe.statusCode, detalhe.body).toBe(409)
    expect(detalhe.json().type).toBe('urn:cabinet:erro:sem-empresa-ativa')
    expect(detalhe.json().detail).toContain('empresa')

    const lista = await app.inject({
      method: 'GET',
      url: '/api/partners',
      headers: { cookie: novo },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })
  })
})

describe('10. o valor que chega SUJO — null, vazio e lista, que é onde o filtro decide sozinho', () => {
  it('`notInArray` ignora `null` e `""` na lista — e por isso devolve TUDO', async () => {
    // O caso que separa "higienizar a lista" de "não higienizar", e o único em
    // que os dois modos divergem de verdade. Com a limpeza, sobra lista VAZIA →
    // `true` → os cinco. Sem ela, `String(null)` vira o texto `null` na lista, a
    // condição passa a ser `NOT (code = 'null')`, e quem tem `code` NULO some.
    expect(
      await nomes([{ field: 'code', operator: 'notInArray', value: [null, ''] }]),
    ).toHaveLength(5)
  })

  it('`inArray` com valores sujos no meio ainda recorta pelos que prestam', async () => {
    expect(
      await nomes([{ field: 'code', operator: 'inArray', value: ['A-100', null, ''] }]),
    ).toEqual(['Luminárias Álfa'])
  })

  it('`isBetween` com ponta NULA é ponta aberta — não vira o texto `null`', async () => {
    // Sem o tratamento, a ponta viraria a string `null` e o `::date` estouraria
    // no Postgres: 500 no lugar de uma faixa aberta.
    expect(
      await numeros([{ field: 'issuedAt', operator: 'isBetween', value: [null, '2026-08-05'] }]),
    ).toEqual(['101', '202'])
  })

  it('`eq` com LISTA usa o primeiro valor, não a lista inteira grudada', async () => {
    // `String(['a','b'])` é `'a,b'` — compararia contra um valor que não existe e
    // devolveria vazio, com a tela mostrando o filtro aplicado.
    expect(
      await nomes([
        { field: 'legalName', operator: 'eq', value: ['Luminarias Alfa', 'Beta Comercio'] },
      ]),
    ).toEqual(['Luminárias Álfa'])
  })

  it('`ne` em texto também compara SEM acento — os dois lados, como o `eq`', async () => {
    // `ne` tem o seu próprio ramo de variante, separado do `eq`: sem
    // `sem_acento` do lado esquerdo, `Álfa` não seria reconhecido como `Alfa` e
    // a linha voltaria na lista de "diferentes".
    const achados = await nomes([{ field: 'tradeName', operator: 'ne', value: 'Alfa' }])
    expect(achados).not.toContain('Luminárias Álfa')
  })

  it('comparar ORDEM num campo de texto funciona — o lado esquerdo vira texto', async () => {
    // `ordenavel` escolhe o tipo do lado esquerdo pela variante. Se um campo de
    // texto fosse tratado como data, `p.legal_name::date` estouraria no Postgres
    // — 500 numa listagem, por causa de um filtro que a tela publica.
    expect(await nomes([{ field: 'legalName', operator: 'lt', value: 'C' }])).toEqual([
      'Beta Comércio',
    ])
  })

  it('`%` sozinho no `iLike` procura o caractere, não casa com tudo', async () => {
    // O escape do curinga, no caso extremo: sem ele, `%` vira "qualquer coisa" e
    // a listagem devolve os cinco enquanto o operador acha que filtrou.
    expect(await nomes([{ field: 'legalName', operator: 'iLike', value: '%' }])).toEqual([
      'Gama 50% Off',
    ])
  })
})

describe('11. os erros de escrita que o contrato declara — extensão e papel', () => {
  it('parceiro sem papel nenhum é 400 com `fields[]` apontando o controle', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: {
        document: '99887766000155',
        legalName: 'Sem Papel LTDA',
        tradeName: null,
        email: null,
        isCustomer: false,
        isSupplier: false,
        isProfessional: false,
        code: null,
        paymentTerms: null,
        active: true,
      },
    })
    expect(r.statusCode, r.body).toBe(400)
    const corpo = r.json()
    expect(corpo.type).toBe('urn:cabinet:erro:campos-invalidos')
    // A frase de topo não tenta resumir o que deu errado — quem diz isso é
    // `fields[]`, ao lado de cada controle. As duas partes são cobradas: sem a
    // extensão, o erro vira frase solta no alto da tela e o operador não sabe
    // qual campo mexer.
    expect(corpo.detail).toBeTruthy()
    expect(corpo.fields).toEqual([
      { path: 'isCustomer', message: 'O parceiro precisa de ao menos um papel.' },
    ])
  })

  it('`viewer` que tenta escrever leva 403 nomeando O PAPEL QUE ELE TEM', async () => {
    // Rebaixa o vínculo desta empresa e devolve no fim — é o último caso do
    // arquivo de propósito, e mesmo assim restaura, porque teste que deixa o
    // cenário mexido quebra o vizinho e não o próprio.
    //
    // O papel do vínculo é `role_id` e não `role` desde a `0054` (api#84): a
    // escala de cinco valores virou papel do BANCO (`org_roles`), montado pelo
    // admin sobre o catálogo de ações. O rebaixamento passa pelo SLUG, que é o
    // que sobrevive à troca — e é o mesmo caminho de `tests/depositos.test.ts`.
    const papel = async (slug: string) => {
      await comEmpresa(banco.dono, banco.cenario.abacaxi, async (c) => {
        await c.query(
          `UPDATE employee_company SET role_id = (SELECT id FROM org_roles WHERE slug = $3)
            WHERE tenant_id = $1 AND employee_id = $2`,
          [banco.cenario.abacaxi, pessoas.operador.id, slug],
        )
      })
    }
    await papel('viewer')
    try {
      const r = await app.inject({
        method: 'POST',
        url: '/api/partners',
        headers: { cookie },
        payload: {
          document: '11223344000166',
          legalName: 'Tentativa do Viewer LTDA',
          tradeName: null,
          email: null,
          isCustomer: true,
          isSupplier: false,
          isProfessional: false,
          code: null,
          paymentTerms: null,
          active: true,
        },
      })
      expect(r.statusCode, r.body).toBe(403)
      const corpo = r.json()
      expect(corpo.type).toBe('urn:cabinet:erro:papel-insuficiente')
      // A mensagem nomeia o papel que a pessoa TEM: "você é viewer" é acionável
      // — ela sabe a quem pedir. Uma frase vazia manda o `viewer` tentar de novo
      // para sempre, que é o defeito que a URN própria existe para evitar.
      expect(corpo.detail).toContain('viewer')
    } finally {
      await papel('admin')
    }
  })
})

describe('12. os três ramos que a mutação achou vazios na segunda passada', () => {
  it('`filters` ilegível e `filters` que não é lista dizem coisas DIFERENTES', async () => {
    // As duas frases contêm a palavra `JSON`, e é por isso que este caso afirma o
    // trecho que as separa: uma sonda que só procurasse `JSON` passaria com o
    // `catch` do `JSON.parse` vazio — o erro cairia no teste seguinte, o de
    // "não é array", e a resposta continuaria 400 com o mesmo `type`.
    const solto = await recusa(
      '/api/partners',
      'filters=nao-e-json',
      'urn:cabinet:erro:filtro-invalido',
    )
    expect(solto.detail).toContain('não é JSON válido')
  })

  it('`ne` num campo NÃO-textual compara pelo tipo, não por `sem_acento`', async () => {
    // O ramo não-textual do `ne` — o único de `filtro.ts` que ficou sem exercício
    // nenhum depois da primeira passada. `sem_acento` é `STRICT` e recebe `text`:
    // aplicá-la a um booleano estoura no Postgres, e a listagem responderia 500.
    const achados = await nomes([{ field: 'active', operator: 'ne', value: 'false' }])
    expect(achados.sort()).toEqual(['DeltaXSub', 'Delta_Sub', 'Gama 50% Off', 'Luminárias Álfa'])
  })

  it('`ne` num uuid idem — e ele mantém quem não tem pai', async () => {
    const achados = await nomes([
      { field: 'parentId', operator: 'ne', value: parceiro.alfa as string },
    ])
    // `ne` inclui o NULL de propósito, aqui como em texto: "pai diferente de X"
    // claramente inclui "sem pai".
    expect(achados.sort()).toEqual(['DeltaXSub', 'Gama 50% Off', 'Luminárias Álfa'])
  })

  it('`isBetween` com lista VAZIA é faixa toda aberta, não limite em branco', async () => {
    // As duas pontas caem no valor padrão do destructuring. Sem ele, a ponta
    // viraria texto e o `::date` estouraria — 500 numa faixa que ninguém preencheu
    // ainda, que é justamente o estado do formulário em digitação.
    expect(await numeros([{ field: 'issuedAt', operator: 'isBetween', value: [] }])).toEqual([
      '101',
      '202',
      '303',
    ])
  })
})
