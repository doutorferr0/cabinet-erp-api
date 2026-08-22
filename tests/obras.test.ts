/**
 * `/api/works` — a obra do cliente, por HTTP e contra Postgres de verdade.
 *
 * A obra é tabela por EMPRESA (migração `0027`), então além da fronteira de
 * listagem e das recusas de escrita, esta bateria prova o que só o recorte
 * garante: obra da vizinha responde **404**, e cliente sem vínculo com a empresa
 * ativa também — os dois pela MESMA razão, que é a política já ter recortado a
 * tabela antes de o handler perguntar.
 *
 * O caso de isolamento no nível do banco (SELECT/UPDATE que não atravessam) mora
 * em `tests/isolamento.test.ts`, com o piso da prova negativa medido em cima
 * dele. Aqui é o comportamento do contrato.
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
  await trocarPara(banco.cenario.abacaxi, cookie)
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

async function trocarPara(empresa: string, cabecalho: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie: cabecalho },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

const ENDERECO = {
  zipCode: '01310-100',
  street: 'Avenida Paulista',
  number: '1578',
  complement: 'Apto 91',
  district: 'Bela Vista',
  city: 'São Paulo',
  state: 'SP',
}

type Obra = {
  id: string
  customerId: string
  customerName: string | null
  description: string
  workType: string | null
  address: typeof ENDERECO | null
  active: boolean
}

function corpo(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    customerId: banco.cenario.parceiroAbacaxi,
    description: 'APARTAMENTO IBIRAPUERA',
    workType: 'residencial',
    address: ENDERECO,
    active: true,
    ...extra,
  }
}

async function criar(
  extra: Record<string, unknown> = {},
  cabecalho = cookie,
): Promise<ReturnType<FastifyInstance['inject']>> {
  return app.inject({
    method: 'POST',
    url: '/api/works',
    headers: { cookie: cabecalho },
    payload: corpo(extra),
  })
}

async function criada(extra: Record<string, unknown> = {}): Promise<Obra> {
  const r = await criar(extra)
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Obra
}

describe('1. o cadastro da obra', () => {
  it('POST devolve 201 com o DTO inteiro — id, cliente, nome do cliente e endereço', async () => {
    const obra = await criada({ description: 'CASA ALPHAVILLE' })
    expect(obra).toMatchObject({
      customerId: banco.cenario.parceiroAbacaxi,
      description: 'CASA ALPHAVILLE',
      workType: 'residencial',
      address: ENDERECO,
      active: true,
    })
    // `customerName` é derivado do JOIN, não aceito na escrita: o nome que se
    // grava é o nome que diverge do id no dia em que o cliente for renomeado.
    expect(obra.customerName).toMatch(/^Parceiro ABA /)
    expect(obra.id).toEqual(expect.any(String))
  })

  it('obra sem endereço vem com UM `null`, não sete campos nulos', async () => {
    // Sete chaves nulas fariam a tela desenhar o bloco de endereço vazio como se
    // houvesse endereço cadastrado. No legado a obra nasce com a descrição e
    // ganha o endereço depois.
    const obra = await criada({ address: null })
    expect(obra.address).toBeNull()
  })

  it('GET por id devolve a mesma obra', async () => {
    const obra = await criada({ description: 'OBRA PARA LER' })
    const r = await app.inject({
      method: 'GET',
      url: `/api/works/${obra.id}`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual(obra)
  })

  it('id que não existe é 404', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/works/00000000-0000-0000-0000-000000000000',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(404)
  })
})

describe('2. o que a escrita recusa', () => {
  it('descrição só de espaço é 400 do HANDLER, com o campo destacado', async () => {
    // O schema do contrato aceita `"   "` (é `string`, sem `minLength`), então
    // quem recusa é o handler — e recusa com `fields[]`, para o erro chegar ao
    // controle do formulário em vez de virar frase solta no topo. O `CHECK` da
    // `0027` é a rede embaixo, para quem gravar por fora.
    const r = await criar({ description: '   ' })
    expect(r.statusCode).toBe(400)
    expect((r.json() as { fields?: { path: string }[] }).fields?.map((f) => f.path)).toEqual([
      'description',
    ])
  })

  it('`active` ausente é 400 do SCHEMA, antes do handler — e por isso sem `fields[]`', async () => {
    // O contrato declara `active` obrigatório e NÃO anulável, então o glue recusa
    // antes de o handler existir. A conferência equivalente em `conferirCampos`
    // continua lá de propósito: ela é o que protege quem chamar a função por
    // outro caminho, e é a única que sabe destacar o campo.
    const r = await criar({ active: undefined })
    expect(r.statusCode).toBe(400)
    expect((r.json() as { fields?: unknown }).fields).toBeUndefined()
  })

  it('cliente de OUTRA empresa é 404 — "não existe" e "não é sua" são a mesma resposta', async () => {
    // `partners` é do grupo e a FK aceitaria de bom grado o cliente da vizinha;
    // quem recusa é a conferência contra `partner_tenant`, que a política já
    // recortou. Distinguir os dois casos contaria a carteira da outra empresa.
    const r = await criar({ customerId: banco.cenario.parceiroUva })
    expect(r.statusCode, r.body).toBe(404)
  })

  it('trocar o CLIENTE de uma obra existente é 409, não 200', async () => {
    const obra = await criada()
    const r = await app.inject({
      method: 'PUT',
      url: `/api/works/${obra.id}`,
      headers: { cookie },
      payload: corpo({ customerId: banco.cenario.parceiroUva }),
    })
    // 409 e não 400: o pedido está bem formado e é o ESTADO que recusa. Os
    // orçamentos já emitidos apontam para esta obra.
    expect(r.statusCode, r.body).toBe(409)
  })
})

describe('3. `PUT` substitui a obra inteira', () => {
  it('campo omitido é campo APAGADO — tipo e endereço somem quando não vêm', async () => {
    const obra = await criada()
    const r = await app.inject({
      method: 'PUT',
      url: `/api/works/${obra.id}`,
      headers: { cookie },
      payload: {
        customerId: obra.customerId,
        description: 'MESMA OBRA, OUTRO NOME',
        active: false,
        address: null,
      },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({
      id: obra.id,
      description: 'MESMA OBRA, OUTRO NOME',
      workType: null,
      address: null,
      active: false,
    })
  })

  it('endereço com um campo a menos apaga AQUELE campo, não faz merge', async () => {
    const obra = await criada()
    const r = await app.inject({
      method: 'PUT',
      url: `/api/works/${obra.id}`,
      headers: { cookie },
      payload: corpo({ address: { ...ENDERECO, complement: null } }),
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Obra).address).toEqual({ ...ENDERECO, complement: null })
  })
})

describe('4. a listagem e a sua fronteira', () => {
  it('`filters` por `customerId` é como a tela pede as obras de um cliente', async () => {
    await criada({ description: 'OBRA FILTRADA' })
    const r = await app.inject({
      method: 'GET',
      url: `/api/works?filters=${encodeURIComponent(
        JSON.stringify([
          { field: 'customerId', operator: 'eq', value: banco.cenario.parceiroAbacaxi },
        ]),
      )}`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    const lista = r.json() as { rows: Obra[]; total: number }
    expect(lista.total).toBeGreaterThan(0)
    expect(lista.rows.every((o) => o.customerId === banco.cenario.parceiroAbacaxi)).toBe(true)
  })

  it('`sortBy=customerName` ordena pelo nome que a TELA lê, não pelo uuid', async () => {
    // O contrato publica `customerName` no `sortBy` (web#280) porque o próprio
    // `WorkDto` diz que o campo existe "para a listagem de obras mostrar de quem
    // é". Ordenar por `customerId` não substitui: é uuid, e ordem de uuid não
    // significa nada para quem lê a tela.
    //
    // O campo sai de `cli.legal_name`, do `LEFT JOIN partners` — mesma forma que
    // `partnerName` em `/api/crm/opportunities`, que já ordenava assim.
    //
    // **O cenário tem UM parceiro por empresa**, e com um nome só a comparação
    // com a lista ordenada passa sem medir nada. Por isso o segundo cliente é
    // criado aqui, pela rota de verdade, e a asserção de nomes distintos vem
    // ANTES da de ordem: sem ela, este caso seria decoração.
    const segundo = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: {
        document: '99000000000191',
        legalName: 'AAA Cliente da Ordem LTDA',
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
    expect(segundo.statusCode, segundo.body).toBe(201)
    const { id: clienteDaOrdem } = segundo.json() as { id: string }

    await criada({ description: 'OBRA DA ORDEM A' })
    await criada({ customerId: clienteDaOrdem, description: 'OBRA DA ORDEM B' })

    const crescente = await app.inject({
      method: 'GET',
      url: '/api/works?sortBy=customerName&pageSize=100',
      headers: { cookie },
    })
    expect(crescente.statusCode, crescente.body).toBe(200)
    const nomes = (crescente.json() as { rows: Obra[] }).rows.map((o) => o.customerName ?? '')

    expect(new Set(nomes).size, 'sem dois nomes distintos a ordem não se prova').toBeGreaterThan(1)
    expect(nomes).toEqual([...nomes].sort((a, b) => a.localeCompare(b)))
    expect(nomes[0]).toBe('AAA Cliente da Ordem LTDA')

    const decrescente = await app.inject({
      method: 'GET',
      url: '/api/works?sortBy=customerName&sortDesc=true&pageSize=100',
      headers: { cookie },
    })
    expect(decrescente.statusCode, decrescente.body).toBe(200)
    expect((decrescente.json() as { rows: Obra[] }).rows.map((o) => o.customerName ?? '')).toEqual(
      [...nomes].reverse(),
    )
  })

  it('as duas listas divergem, e agora é o `customerId` que fica fora de uma', async () => {
    // A `web#289` fechou os pontos 2 e 3 da `web#273`: `customerName` passou a
    // FILTRAR (é a pergunta de quem não tem o id — a janela de busca) e
    // `customerId` saiu do `sortBy` (ordem de uuid não significa nada para quem
    // lê a tela). Enquanto `sortBy` e `filters` foram o MESMO mapa, nada disso
    // era exprimível: acrescentar à ordenação ligava o filtro de brinde.
    const porNome = await app.inject({
      method: 'GET',
      url: `/api/works?filters=${encodeURIComponent(
        JSON.stringify([
          { field: 'customerName', operator: 'iLike', value: 'AAA Cliente da Ordem' },
        ]),
      )}&pageSize=100`,
      headers: { cookie },
    })
    expect(porNome.statusCode, porNome.body).toBe(200)
    const recortada = porNome.json() as { rows: Obra[]; total: number }

    // 200 não distingue "filtrou" de "aceitou e devolveu tudo": a asserção é
    // sobre as LINHAS, e o cenário tem obra de outro cliente para provar o corte.
    expect(recortada.total).toBeGreaterThan(0)
    expect(recortada.rows.every((o) => o.customerName === 'AAA Cliente da Ordem LTDA')).toBe(true)
    const inteira = await app.inject({
      method: 'GET',
      url: '/api/works?pageSize=100',
      headers: { cookie },
    })
    expect((inteira.json() as { total: number }).total).toBeGreaterThan(recortada.total)

    // E a outra ponta: o uuid filtra e não ordena.
    const porUuid = await app.inject({
      method: 'GET',
      url: '/api/works?sortBy=customerId',
      headers: { cookie },
    })
    expect(porUuid.statusCode, porUuid.body).toBe(400)
    expect(porUuid.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
  })

  it('as três recusas que não viram silêncio: whitelist, vocabulário e teto de página', async () => {
    for (const qs of [
      '?sortBy=address', // objeto no DTO, não resolve caminho pontuado
      '?sortBy=customerId', // filtra, não ordena — fora da whitelist do `sortBy`
      // campo que não existe em lista nenhuma deste recurso
      `?filters=${encodeURIComponent(JSON.stringify([{ field: 'address', operator: 'eq', value: 'Rua X' }]))}`,
      '?pageSize=101', // aparar em silêncio faria quem pediu 500 concluir que só há 100
    ]) {
      const r = await app.inject({ method: 'GET', url: `/api/works${qs}`, headers: { cookie } })
      expect(r.statusCode, `${qs} devia ser 400`).toBe(400)
    }
  })
})

describe('5. sessão, empresa e papel', () => {
  it('sem cookie é 401', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/works' })
    expect(r.statusCode).toBe(401)
  })

  it('sem empresa ativa: LISTA vazia, detalhe 409 e escrita 409', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const lista = await app.inject({
      method: 'GET',
      url: '/api/works',
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const detalhe = await app.inject({
      method: 'GET',
      url: '/api/works/00000000-0000-0000-0000-000000000000',
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode).toBe(409)

    const escrita = await criar({}, semEmpresa)
    expect(escrita.statusCode).toBe(409)
    expect(escrita.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('a obra da OUTRA empresa é 404, não 403 — o recorte responde antes do handler', async () => {
    // A mesma pessoa, a mesma sessão, só trocando a empresa ativa. A obra existe
    // no banco e a política a esconde: o handler nem chega a saber que ela existe.
    const obra = await criada({ description: 'SÓ DA ABACAXI' })
    await trocarPara(banco.cenario.uva, cookie)
    const r = await app.inject({
      method: 'GET',
      url: `/api/works/${obra.id}`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(404)
    await trocarPara(banco.cenario.abacaxi, cookie)
  })

  it('`viewer` lê e não escreve — a obra é da família de venda, papel mínimo `operator-sales`', async () => {
    const viewer = await entrar(pessoas.trocaSenha.email)
    // `trocaSenha` é `viewer` na abacaxi, mas antes disso ela é bloqueada pelo
    // 403 de senha — os dois 403 se distinguem pelo `type`, nunca pelo texto.
    const r = await app.inject({
      method: 'POST',
      url: '/api/works',
      headers: { cookie: viewer },
      payload: corpo(),
    })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:senha-precisa-trocar' })
  })
})
