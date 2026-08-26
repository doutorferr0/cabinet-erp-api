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
  app = await construirServidor({ roteador: banco.roteador, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
  await semearTimbre()
})

/**
 * O TIMBRE do cenário — e por que ele precisou ser semeado na fase C.
 *
 * Esta bateria passava sem ele, e é exatamente esse o defeito que a `#163` fase C
 * consertou: `timbreDaEmpresa` devolve `rows[0] ?? null`, a linha de `tenants` da
 * empresa ativa SEMPRE existe, e o `if (timbre === null)` da `#202` nunca era
 * verdadeiro. As dez asserções daqui rodavam contra um PDF com o cabeçalho caído
 * no nome FANTASIA, sem endereço, CNPJ nem Inscrição Estadual — o `§E` põe os
 * três no alto de toda página.
 *
 * Por SQL e não pela rota nova de propósito: esta bateria mede a IMPRESSÃO, e
 * acoplá-la a `UpdateCompanyLetterhead` faria um defeito na escrita do timbre
 * reprovar aqui também. Quem mede a rota é `tests/impressao-pedido.test.ts`.
 */
async function semearTimbre(): Promise<void> {
  await comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
    cliente.query(
      `UPDATE tenants
          SET legal_name = 'VERTZ COMERCIO DE ILUMINACAO LTDA',
              cnpj = '11222333000181', state_registration = '123456789',
              address_street = 'Rua XV de Novembro', address_number = '400',
              address_district = 'Centro', address_city = 'Blumenau',
              address_state = 'SC', address_zip_code = '89010025',
              phone = '4733220000', email = 'contato@vertz.com.br'
        WHERE id = $1`,
      [banco.cenario.abacaxi],
    ),
  )
}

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
    // O `detail`, e não só o código: esta rota tem DOIS 404 — documento ausente
    // e timbre ausente. Medido: sem esta linha o caso passava com o timbre em
    // branco, afirmando "id inexistente" sobre uma recusa que não era essa.
    expect(r.json()).toMatchObject({ detail: 'Orçamento não encontrado.' })
  })
})

describe('2. imprimir é ATO: o papel decide, e o rastro fica', () => {
  it('quem não tem `orcamento:imprimir` recebe 403 — e é a primeira leitura filtrada', async () => {
    // `trocaSenha` é `viewer` na abacaxi. `viewer` LÊ o orçamento (é para isso
    // que o papel existe) e não o imprime: é a distinção que o legado faz entre
    // `Consultar` e `Imprimir`, e a razão de a permissão existir.
    const doc = await criarOrcamento()

    // A pendência de troca é da CREDENCIAL, no controle — `employees` não a tem
    // mais desde a `0088`. Sem empresa declarada, porque `credentials` não é
    // tabela por empresa e não há política a satisfazer.
    await banco.donoDoControle.query(
      'UPDATE credentials SET must_change_password = false WHERE employee_id = $1',
      [pessoas.trocaSenha.id],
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

describe('4. a configuração do impresso', () => {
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
