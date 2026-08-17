/**
 * `/api/partners` de ponta a ponta — HTTP real sobre Postgres real.
 *
 * Dois eixos que só este recurso tem, e que o resto da suíte não cobre:
 *
 * 1. **Dois níveis.** Cadastro do GRUPO × vínculo com a EMPRESA. Quase todo caso
 *    aqui existe para provar que os dois não se confundem — o mesmo CNPJ visto de
 *    duas empresas, `active` desligado numa e ligado na outra, o 409 que oferece
 *    o cadastro existente em vez de deixar duplicar.
 * 2. **Filtro estruturado.** O contrato publica `filters`, e publicar sem aplicar
 *    é pior que não ter: a lista viria inteira com a tela mostrando a condição.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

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

async function trocarPara(empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

let seq = 0
/** Documento único por caso: `document` é UNIQUE no grupo e os casos compartilham banco. */
function documento(): string {
  seq += 1
  return String(10_000_000_000_000 + seq).padStart(14, '0')
}

async function criar(corpo: Record<string, unknown>): Promise<Record<string, never>> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/partners',
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json()
}

function base(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    document: documento(),
    legalName: 'Fornecedor Teste LTDA',
    tradeName: 'Fornecedor Teste',
    email: 'contato@fornecedor.test',
    isCustomer: false,
    isSupplier: true,
    isProfessional: false,
    code: null,
    paymentTerms: null,
    active: true,
    ...extra,
  }
}

// --- 1. os dois níveis --------------------------------------------------------

describe('1. cadastro do grupo × vínculo com a empresa', () => {
  it('nasce vinculado só à empresa ativa', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Só da Abacaxi LTDA' }))

    const daAbacaxi = await app.inject({ method: 'GET', url: '/api/partners', headers: { cookie } })
    expect(nomes(daAbacaxi)).toContain('Só da Abacaxi LTDA')

    // A UVA não enxerga: o cadastro existe no grupo, o VÍNCULO não existe lá.
    await trocarPara(banco.cenario.uva)
    const daUva = await app.inject({ method: 'GET', url: '/api/partners', headers: { cookie } })
    expect(nomes(daUva)).not.toContain('Só da Abacaxi LTDA')

    // E o detalhe por id responde 404, não "existe mas não é sua" — dizer isso
    // confirmaria a existência de um cadastro da vizinha.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode).toBe(404)
  })

  it('link traz o cadastro existente para a outra empresa, sem duplicar CNPJ', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Compartilhado LTDA', code: 'ABA-01' }))

    await trocarPara(banco.cenario.uva)
    const vinculo = await app.inject({
      method: 'POST',
      url: `/api/partners/${criado.id}/link`,
      headers: { cookie },
      payload: { code: 'UVA-01', paymentTerms: '30/60', active: true },
    })
    expect(vinculo.statusCode, vinculo.body).toBe(201)
    // MESMO id de cadastro, código DIFERENTE: o código é do vínculo.
    expect(vinculo.json().id).toBe(criado.id)
    expect(vinculo.json().code).toBe('UVA-01')

    await trocarPara(banco.cenario.abacaxi)
    const naAbacaxi = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(naAbacaxi.json().code).toBe('ABA-01')
  })

  it('desativar o vínculo numa empresa não desativa na outra', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Dois Vínculos LTDA' }))
    await trocarPara(banco.cenario.uva)
    await app.inject({
      method: 'POST',
      url: `/api/partners/${criado.id}/link`,
      headers: { cookie },
      payload: { code: null, paymentTerms: null, active: true },
    })

    // O `Excluir` da barra de ações nunca apaga: desativa o VÍNCULO (padrão 8).
    const desativa = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), active: false },
    })
    expect(desativa.statusCode, desativa.body).toBe(200)
    expect(desativa.json().active).toBe(false)
    // O cadastro do GRUPO continua ativo — são dois booleanos por um motivo.
    expect(desativa.json().registrationActive).toBe(true)

    await trocarPara(banco.cenario.abacaxi)
    const naAbacaxi = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(naAbacaxi.json().active).toBe(true)
  })

  it('documento repetido é 409 e carrega existingPartnerId', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const doc = documento()
    const primeiro = await criar(base({ document: doc, legalName: 'Primeiro LTDA' }))

    const segundo = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ document: doc, legalName: 'Segundo LTDA' }),
    })
    expect(segundo.statusCode).toBe(409)
    // Sem este membro de extensão o 409 vira beco sem saída: o operador lê "já
    // cadastrado" e não tem como chegar ao cadastro que já existe.
    expect(segundo.json()).toMatchObject({
      status: 409,
      type: 'urn:cabinet:erro:documento-ja-cadastrado',
      existingPartnerId: primeiro.id,
    })
  })
})

// --- 2. papéis ----------------------------------------------------------------

describe('2. um cadastro, três papéis', () => {
  it('role recorta a listagem e o mesmo cadastro pode ter dois papéis', async () => {
    await trocarPara(banco.cenario.abacaxi)
    await criar(base({ legalName: 'Só Cliente LTDA', isCustomer: true, isSupplier: false }))
    await criar(
      base({ legalName: 'Cliente e Fornecedor LTDA', isCustomer: true, isSupplier: true }),
    )

    const clientes = await app.inject({
      method: 'GET',
      url: '/api/partners?role=customer',
      headers: { cookie },
    })
    const fornecedores = await app.inject({
      method: 'GET',
      url: '/api/partners?role=supplier',
      headers: { cookie },
    })

    expect(nomes(clientes)).toContain('Só Cliente LTDA')
    expect(nomes(clientes)).toContain('Cliente e Fornecedor LTDA')
    expect(nomes(fornecedores)).not.toContain('Só Cliente LTDA')
    expect(nomes(fornecedores)).toContain('Cliente e Fornecedor LTDA')
  })

  it('role desconhecido é 400, nunca filtro ignorado', async () => {
    // Ignorar faria a tela de Fornecedores mostrar clientes, e ninguém
    // desconfiaria de uma lista cheia.
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?role=arquiteto',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:papel-invalido' })
  })

  it('cadastro sem papel nenhum é 400 com o campo apontado', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ isCustomer: false, isSupplier: false, isProfessional: false }),
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().fields).toContainEqual({
      path: 'isCustomer',
      message: 'O parceiro precisa de ao menos um papel.',
    })
  })

  it('razão social vazia vira `fields`, não frase solta no topo', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ legalName: '   ' }),
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toBe('Confira os campos destacados.')
    expect(r.json().fields).toContainEqual({
      path: 'legalName',
      message: 'Informe a razão social.',
    })
  })
})

// --- 3. filtro estruturado -----------------------------------------------------

describe('3. filters — publicado no contrato, aplicado de verdade', () => {
  const filtro = (condicoes: unknown[], juncao?: string) =>
    `/api/partners?filters=${encodeURIComponent(JSON.stringify(condicoes))}${
      juncao ? `&joinOperator=${juncao}` : ''
    }`

  it('iLike ignora caixa E acento', async () => {
    await trocarPara(banco.cenario.abacaxi)
    await criar(base({ legalName: 'LUMINÁRIAS PIRAMBU LTDA' }))

    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'legalName', operator: 'iLike', value: 'luminarias' }]),
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    // Sem `unaccent`, procurar `luminarias` não acharia `LUMINÁRIAS` e o
    // operador concluiria que o cadastro sumiu.
    expect(nomes(r)).toContain('LUMINÁRIAS PIRAMBU LTDA')
  })

  it('`%` digitado é texto procurado, não curinga', async () => {
    // Sem escape, a condição casaria com TUDO e a lista viria inteira com a tela
    // mostrando o filtro aplicado — resultado errado, em silêncio.
    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'legalName', operator: 'iLike', value: '%' }]),
      headers: { cookie },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().total).toBe(0)
  })

  it('eq em booleano compara booleano, não texto', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Desativado LTDA' }))
    await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), active: false },
    })

    const inativos = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'active', operator: 'eq', value: 'false' }]),
      headers: { cookie },
    })
    expect(nomes(inativos)).toContain('Desativado LTDA')

    const ativos = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'active', operator: 'eq', value: 'true' }]),
      headers: { cookie },
    })
    expect(nomes(ativos)).not.toContain('Desativado LTDA')
  })

  it('joinOperator=or soma as condições com OU', async () => {
    await trocarPara(banco.cenario.abacaxi)
    await criar(base({ legalName: 'Alfa Um LTDA' }))
    await criar(base({ legalName: 'Beta Dois LTDA' }))

    const r = await app.inject({
      method: 'GET',
      url: filtro(
        [
          { field: 'legalName', operator: 'iLike', value: 'Alfa Um' },
          { field: 'legalName', operator: 'iLike', value: 'Beta Dois' },
        ],
        'or',
      ),
      headers: { cookie },
    })
    expect(nomes(r)).toEqual(expect.arrayContaining(['Alfa Um LTDA', 'Beta Dois LTDA']))
  })

  it('campo fora da whitelist é 400 com a whitelist na mensagem', async () => {
    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'email', operator: 'iLike', value: 'x' }]),
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toContain('Campo não filtrável: email.')
    expect(r.json().detail).toContain('code, legalName, tradeName, document, active, parentId')
  })

  it('operador fora do vocabulário é 400', async () => {
    // `contains` em vez de `iLike` não recortaria nada, e a listagem devolveria
    // TUDO com a tela mostrando a condição.
    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'legalName', operator: 'contains', value: 'x' }]),
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toContain('Operador inválido: contains.')
  })

  it('filters que não é JSON é 400', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?filters=nao-e-json',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toBe('filters não é JSON válido.')
  })
})

// --- 4. hierarquia pai/filho ---------------------------------------------------

describe('4. hierarquia', () => {
  it('parentId traz parentName junto, e os filhos saem por filters', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const escritorio = await criar(base({ legalName: 'Escritório Arq LTDA', isProfessional: true }))
    const filho = await criar(
      base({ legalName: 'Arquiteta Fulana', isProfessional: true, parentId: escritorio.id }),
    )

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${filho.id}`,
      headers: { cookie },
    })
    // O par id+nome viaja junto para a tela mostrar o vínculo sem uma segunda
    // consulta — e os dois são nulos juntos quando não há pai.
    expect(detalhe.json().parentId).toBe(escritorio.id)
    expect(detalhe.json().parentName).toBe('Escritório Arq LTDA')

    const filhos = await app.inject({
      method: 'GET',
      url: `/api/partners?filters=${encodeURIComponent(
        JSON.stringify([{ field: 'parentId', operator: 'eq', value: escritorio.id }]),
      )}`,
      headers: { cookie },
    })
    expect(nomes(filhos)).toEqual(['Arquiteta Fulana'])
  })

  it('ser pai de si mesmo é 400', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const p = await criar(base({ legalName: 'Sozinho LTDA' }))
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${p.id}`,
      headers: { cookie },
      payload: { ...corpoDe(p), parentId: p.id },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:hierarquia-em-laco' })
  })

  it('laço de três níveis (A→B→C→A) é 400 — o front não consegue ver este', async () => {
    // A tela conhece um nível para baixo e nenhum para cima, então A→B→C→A
    // escapa dela por construção. Esta é a única checagem que existe.
    await trocarPara(banco.cenario.abacaxi)
    const a = await criar(base({ legalName: 'Nó A LTDA' }))
    const b = await criar(base({ legalName: 'Nó B LTDA', parentId: a.id }))
    const c = await criar(base({ legalName: 'Nó C LTDA', parentId: b.id }))

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${a.id}`,
      headers: { cookie },
      payload: { ...corpoDe(a), parentId: c.id },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:hierarquia-em-laco' })
  })
})

// --- 5. PUT substitui o registro inteiro ---------------------------------------

describe('5. PUT substitui o registro inteiro', () => {
  it('campo omitido é campo APAGADO — não merge', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({
        legalName: 'Com Registro LTDA',
        isProfessional: true,
        registration: 'CAU-12345',
        payoutBankInfo: {
          bankNumber: '341',
          bankName: 'Itaú',
          branchNumber: '0001',
          accountNumber: '12345-6',
        },
      }),
    )
    expect(criado.registration).toBe('CAU-12345')
    expect(criado.payoutBankInfo).toMatchObject({ bankNumber: '341' })

    // O corpo abaixo NÃO manda `registration` nem `payoutBankInfo`. O contrato é
    // explícito: omitir apaga. É por isso que o front devolve como veio tudo o
    // que a tela não mostra — se aqui fizéssemos merge, aquela regra do front
    // viraria zelo inútil e apagar um dado passaria a ser impossível.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: {
        document: criado.document,
        legalName: criado.legalName,
        tradeName: criado.tradeName,
        email: criado.email,
        isCustomer: false,
        isSupplier: false,
        isProfessional: true,
        code: criado.code,
        paymentTerms: criado.paymentTerms,
        active: true,
      },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().registration).toBeNull()
    expect(r.json().payoutBankInfo).toBeNull()
  })

  it('conta bancária ausente vem como UM null, não quatro', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Sem Conta LTDA' }))
    // Quatro nulos obrigariam a tela a recombinar para descobrir que não há conta.
    expect(criado.payoutBankInfo).toBeNull()
  })
})

// --- 6. paginação e recusa ------------------------------------------------------

describe('6. paginação recusa em voz alta', () => {
  it('pageSize acima do teto é 400, não aparado em silêncio', async () => {
    // Quem pediu 500 e recebeu 100 sem aviso conclui que só existem 100 registros.
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?pageSize=500',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:paginacao-invalida' })
  })

  it('page zero é 400', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/partners?page=0', headers: { cookie } })
    expect(r.statusCode).toBe(400)
  })

  it('sortBy fora da whitelist é 400', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?sortBy=email',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
  })
})

// --- 7. empresa ativa -----------------------------------------------------------

describe('7. sem empresa ativa: lista vazia, detalhe 409', () => {
  it('a listagem devolve vazio e o detalhe recusa com 409', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    const lista = await app.inject({
      method: 'GET',
      url: '/api/partners',
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    // 409 e não 404: dizer "não encontrado" a quem apenas não escolheu empresa
    // mandaria o operador procurar um registro que está lá.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${crypto.randomUUID()}`,
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode).toBe(409)
    expect(detalhe.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('gravar sem empresa ativa é 409, e a borda para antes do handler', async () => {
    // 409 e não 400: o corpo está bem formado, e o front trata como pendência de
    // AÇÃO (escolher empresa). Um 400 mandaria o operador procurar o campo errado.
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie: semEmpresa },
      payload: base({ legalName: 'Não Deveria Gravar LTDA' }),
    })
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })
})

// --- apoio ------------------------------------------------------------------------

function nomes(resposta: { json: () => { rows: Array<{ legalName: string }> } }): string[] {
  return resposta.json().rows.map((l) => l.legalName)
}

/** A linha inteira de volta como corpo de `PUT` — é o que o front faz. */
function corpoDe(linha: Record<string, unknown>): Record<string, unknown> {
  return {
    document: linha.document,
    legalName: linha.legalName,
    tradeName: linha.tradeName,
    email: linha.email,
    isCustomer: linha.isCustomer,
    isSupplier: linha.isSupplier,
    isProfessional: linha.isProfessional,
    code: linha.code,
    paymentTerms: linha.paymentTerms,
    active: linha.active,
    registration: linha.registration ?? null,
    payoutBankInfo: linha.payoutBankInfo ?? null,
    parentId: linha.parentId ?? null,
  }
}
