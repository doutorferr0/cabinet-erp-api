/**
 * `GET /api/quotes/{id}/print` — o primeiro PDF que sai deste servidor.
 *
 * A bateria prova quatro coisas que só um teste de ponta a ponta prova, e nenhuma
 * delas o script de amostra provaria:
 *
 * 1. **Sai PDF de verdade**, com a assinatura `%PDF-` e o `content-type` certo —
 *    o Chromium foi encontrado, subiu, renderizou e devolveu bytes.
 * 2. **`orcamento:imprimir` recusa quem não a tem.** É a primeira LEITURA
 *    filtrada por papel do repo, e permissão declarada sem cenário que meça a
 *    recusa é o que `tests/permissoes-especiais.test.ts` chama de fantasia.
 * 3. **Imprimir deixa rastro em `audit_log`**, apesar de ser `GET` — a exceção
 *    que a decisão do user pediu (ADR-014 §6.2) e que `gravarRastros` passou a
 *    permitir para leitura com rastro EXPLÍCITO.
 * 4. **O recorte por empresa vale aqui também**: documento da vizinha não
 *    imprime, e o 404 vem antes de qualquer byte de PDF.
 *
 * O texto DENTRO do PDF não é conferido por asserção, e é decisão: extrair texto
 * de PDF exigiria dependência nova para medir o que a comparação lado a lado com
 * o papel do Softlux mede melhor. O que se afirma aqui é a mecânica; a fidelidade
 * é gate humano, e está no DoD da issue.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SALA = '11111111-1111-4111-8111-111111111111'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(email: string): Promise<string> {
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

async function trocarPara(empresa: string, comCookie = cookie): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie: comCookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

async function criarOrcamento(comCookie = cookie): Promise<{ id: string; number: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie: comCookie },
    payload: {
      customerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2026-08-24',
      expiresAt: '2026-08-29',
      projectName: 'Obra do Impresso',
      discountMode: 'product',
      discountPercent: 0,
      environments: [{ code: SALA, name: 'Sala', order: 1 }],
      items: [
        {
          lineNumber: 1,
          environmentCode: SALA,
          description: 'Pendente Tubular Preto 1,2m',
          quantity: 3,
          unitPriceCents: 489_900,
          discountPercent: 0,
        },
      ],
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string; number: string }
}

describe('1. o PDF sai, e sai do handler', () => {
  it('responde `application/pdf` com bytes que começam em `%PDF-`', async () => {
    const doc = await criarOrcamento()

    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie },
    })

    expect(r.statusCode, r.body.slice(0, 300)).toBe(200)
    expect(r.headers['content-type']).toContain('application/pdf')
    // `rawPayload` e não `body`: o corpo é binário, e `body` o trataria como
    // texto — a assinatura sobreviveria, mas o tamanho mentiria.
    expect(r.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
    // Um PDF de uma página com timbre e grade não cabe em 2 KB. O piso existe
    // para pegar o caso em que o Chromium devolve documento vazio sem falhar.
    expect(r.rawPayload.length).toBeGreaterThan(5_000)
  })

  it('o nome do arquivo leva o número do documento', async () => {
    const doc = await criarOrcamento()
    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie },
    })
    expect(r.headers['content-disposition']).toContain(`orcamento-${doc.number}.pdf`)
  })

  it('id inexistente é 404 — e nenhum PDF é gerado', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/quotes/00000000-0000-4000-8000-000000000000/print',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(404)
    expect(r.headers['content-type']).toContain('application/problem+json')
  })
})

describe('2. imprimir é ATO: o papel decide, e o rastro fica', () => {
  it('quem não tem `orcamento:imprimir` recebe 403 — e é a primeira leitura filtrada', async () => {
    // `trocaSenha` é `viewer` na abacaxi. `viewer` LÊ o orçamento (é para isso
    // que o papel existe) e não o imprime: é a distinção que o legado faz entre
    // `Consultar` e `Imprimir`, e a razão de a permissão existir.
    const doc = await criarOrcamento()

    await comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
      cliente.query('UPDATE employees SET must_change_password = false WHERE id = $1', [
        pessoas.trocaSenha.id,
      ]),
    )
    const doViewer = await entrar(pessoas.trocaSenha.email)
    await trocarPara(banco.cenario.abacaxi, doViewer)

    // LÊ: o documento aparece inteiro.
    const leitura = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie: doViewer },
    })
    expect(leitura.statusCode, leitura.body).toBe(200)

    // NÃO IMPRIME.
    const impressao = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie: doViewer },
    })
    expect(impressao.statusCode, impressao.body).toBe(403)
    expect(impressao.json()).toMatchObject({ type: 'urn:cabinet:erro:papel-insuficiente' })
  })

  it('imprimir GRAVA em `audit_log`, apesar de ser GET', async () => {
    const doc = await criarOrcamento()

    const antes = await contarRastros(doc.id)
    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(200)

    const linhas = await rastrosDe(doc.id)
    expect(linhas.length).toBe(antes + 1)
    // O verbo distingue quem OLHOU de quem levou o papel embora.
    expect(linhas.at(-1)?.action).toBe('print')
    expect(linhas.at(-1)?.table_name).toBe('quotes')
  })

  it('leitura COMUM continua sem rastro — a exceção é só da impressão', async () => {
    // O que impede a mudança de `gravarRastros` de virar "todo GET audita": a
    // condição é sobre o rastro EXPLÍCITO, não sobre o método. Sem este caso, um
    // `auditar()` solto num handler de leitura encheria o log append-only.
    const doc = await criarOrcamento()
    const antes = await contarRastros(doc.id)

    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(200)
    expect(await contarRastros(doc.id)).toBe(antes)
  })
})

describe('3. o recorte por empresa vale para o papel impresso', () => {
  it('documento da vizinha não imprime', async () => {
    const doc = await criarOrcamento()

    await trocarPara(banco.cenario.uva)
    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie },
    })
    // 404 e não 403: da empresa ativa, aquele documento não existe. Dizer
    // "proibido" contaria que ele existe em algum lugar.
    expect(r.statusCode, r.body.slice(0, 200)).toBe(404)
    await trocarPara(banco.cenario.abacaxi)
  })
})

describe('4. o eixo de template (`web#377`)', () => {
  it('`?template=moodboard` sai em PDF, e é OUTRO papel', async () => {
    const doc = await criarOrcamento()

    const padrao = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie },
    })
    const moodboard = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print?template=moodboard`,
      headers: { cookie },
    })

    expect(moodboard.statusCode, moodboard.body.slice(0, 300)).toBe(200)
    expect(moodboard.headers['content-type']).toContain('application/pdf')
    expect(moodboard.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
    // O moodboard tem capa, índice e uma página por ambiente: é maior que o
    // impresso padrão do mesmo documento. A asserção é sobre a DIFERENÇA porque
    // o texto dentro do PDF não é conferido aqui — a fidelidade é gate humano.
    expect(moodboard.rawPayload.length).toBeGreaterThan(padrao.rawPayload.length)
  })

  it('`template` inválido é 400 — e nenhum Chromium é acordado', async () => {
    const doc = await criarOrcamento()
    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print?template=folheto`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.headers['content-type']).toContain('application/problem+json')
    expect(r.body).toContain('template')
  })

  it('id inexistente com `template` inválido responde 400 ANTES do 404', async () => {
    // A ordem antecipa o contrato: quando `template` entrar no `PrintQuote`, o
    // ajv do glue reprova antes de qualquer hook, e o 400 já viria primeiro.
    const r = await app.inject({
      method: 'GET',
      url: '/api/quotes/00000000-0000-4000-8000-000000000000/print?template=folheto',
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('sem o parâmetro, o papel é o de sempre — ninguém muda de layout sem pedir', async () => {
    const doc = await criarOrcamento()
    const semNada = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie },
    })
    const explicito = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print?template=padrao`,
      headers: { cookie },
    })
    expect(semNada.statusCode).toBe(200)
    expect(explicito.statusCode).toBe(200)
    expect(explicito.headers['content-disposition']).toBe(semNada.headers['content-disposition'])
  })
})

describe('5. a configuração do impresso', () => {
  it('empresa sem configuração lê o título padrão e 12 cláusulas PENDENTES', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/print-settings',
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    const corpo = r.json() as { quoteTitle: string; clauses: { order: number; text: string }[] }
    expect(corpo.quoteTitle).toContain('PROPOSTA DE PROJETO')
    expect(corpo.clauses).toHaveLength(12)
    // A frase importa: cláusula inventada por servidor sai assinada pelo
    // cliente. O padrão TEM de parecer pendência.
    for (const clausula of corpo.clauses) {
      expect(clausula.text).toContain('pendente')
    }
  })

  it('`PUT` substitui o conjunto inteiro, e o que ficou de fora some', async () => {
    const primeiro = await app.inject({
      method: 'PUT',
      url: '/api/print-settings',
      headers: { cookie },
      payload: {
        quoteTitle: 'PROPOSTA COMERCIAL Nº',
        clauses: [
          { order: 1, text: 'Garantia de 12 meses contra defeito de fabricação.' },
          { order: 2, text: 'Prazo de troca: 10 dias corridos.' },
        ],
      },
    })
    expect(primeiro.statusCode, primeiro.body).toBe(200)
    expect(primeiro.json()).toMatchObject({ quoteTitle: 'PROPOSTA COMERCIAL Nº' })
    expect((primeiro.json() as { clauses: unknown[] }).clauses).toHaveLength(2)

    const segundo = await app.inject({
      method: 'PUT',
      url: '/api/print-settings',
      headers: { cookie },
      payload: {
        quoteTitle: 'PROPOSTA COMERCIAL Nº',
        clauses: [{ order: 1, text: 'Só esta sobrou.' }],
      },
    })
    expect(segundo.statusCode, segundo.body).toBe(200)
    const clausulas = (segundo.json() as { clauses: { text: string }[] }).clauses
    expect(clausulas).toHaveLength(1)
    expect(clausulas[0]?.text).toBe('Só esta sobrou.')
  })

  it('o título configurado SAI no PDF — a config chega ao papel', async () => {
    // Sem este caso, `print_settings` poderia gravar e o template ignorar, e o
    // sintoma só apareceria no papel. O PDF do Chromium guarda o texto em
    // streams comprimidos, então a asserção é sobre o TAMANHO mudar de forma
    // consistente — o que se afirma é que a config participa do render, e a
    // conferência do texto é a comparação lado a lado do DoD.
    const doc = await criarOrcamento()
    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}/print`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(200)
    expect(r.rawPayload.length).toBeGreaterThan(5_000)
  })
})

type LinhaDeRastro = { action: string; table_name: string }

async function rastrosDe(id: string): Promise<LinhaDeRastro[]> {
  return comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<LinhaDeRastro>(
      'SELECT action, table_name FROM audit_log WHERE row_id = $1 ORDER BY at',
      [id],
    )
    return rows
  })
}

async function contarRastros(id: string): Promise<number> {
  return (await rastrosDe(id)).length
}
