/**
 * A ESCRITA do catálogo — `CreateProduct`, `UpdateProduct`, `CreateVariant` e
 * `UpdateVariant`, que até aqui respondiam 501.
 *
 * O que este arquivo protege, em uma frase: **os dois níveis do contrato caem
 * nas duas tabelas certas.** Produto e variante são da ORGANIZAÇÃO (sem RLS,
 * sem `tenant_id`); `priceCents`/`minStock` do `VariantWriteRequest` são da
 * EMPRESA ATIVA e descem para `product_tenant` — onde quem recorta é a
 * política, inclusive na gravação (`WITH CHECK`). O caso central é o 6: preço
 * gravado numa empresa tem de ser invisível na outra NA ESCRITA, e não só na
 * leitura que `catalogo.test.ts` já prova.
 *
 * **Falsificado à mão**, na mesma regra de `catalogo.test.ts`: trocando o
 * `subirBanco('nenhuma')` abaixo por `'rls-off'`, o caso 6 quebra — o preço
 * gravado na abacaxi VAZA para a uva, porque sem a política o `LEFT JOIN` de
 * `product_tenant` enxerga a linha da vizinha. Verificado em 2026-08-18:
 * `expected 1000 to be null` (a env `CABINET_SABOTAGEM` não alcança este
 * arquivo, que fixa o modo explicitamente — a sabotagem aqui é a troca acima).
 * Este arquivo NÃO entra na `pnpm test:prova-negativa` de propósito: aquele
 * job roda só `isolamento.test.ts` e mede a política, não a borda HTTP.
 */

import { randomUUID } from 'node:crypto'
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
let lookups: { tipoId: string; marcaId: string; fabricaId: string }

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)

  // Os três lookups que `ProductWriteRequest` referencia por id. Tabela global,
  // sem RLS — o seed é INSERT direto com o dono, como o de `products`.
  const sufixo = randomUUID().slice(0, 8)
  const { rows } = await banco.dono.query<{ id: string; kind: string }>(
    `INSERT INTO catalog_lookups (kind, code, name) VALUES
       ('TIPO_PRODUTO', $1, 'Pendente'),
       ('MARCA',        $2, 'Luz&Cia'),
       ('FABRICA',      $3, 'Fábrica Modelo')
     RETURNING id, kind`,
    [`TIP-${sufixo}`, `MAR-${sufixo}`, `FAB-${sufixo}`],
  )
  const por = (kind: string) => rows.find((l) => l.kind === kind)?.id as string
  lookups = { tipoId: por('TIPO_PRODUTO'), marcaId: por('MARCA'), fabricaId: por('FABRICA') }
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

type Variante = {
  id: string
  finish: string
  size: string
  active: boolean
  priceCents: number | null
  stockQty: number | null
  minStock: number | null
}

type Detalhe = {
  id: string
  code: string
  specialCode: string | null
  specs: Record<string, unknown> | null
  variants: Variante[]
}

async function detalhe(id: string): Promise<Detalhe> {
  const r = await app.inject({ method: 'GET', url: `/api/products/${id}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Detalhe
}

function corpoDeProduto(codigo: string): Record<string, unknown> {
  return {
    code: codigo,
    description: `Pendente ${codigo}`,
    active: true,
  }
}

// --- 1. CreateProduct grava os DOIS formatos: coluna e jsonb -------------------

describe('1. CreateProduct', () => {
  it('201 com lookups resolvidos em nome e specs na coluna de verdade', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const codigo = `P-${randomUUID().slice(0, 8)}`
    const specs = {
      watts: '12',
      volts: '127/220',
      productDimensions: { height: '40', width: '30', length: null, radius: null },
    }

    const r = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { cookie },
      payload: {
        ...corpoDeProduto(codigo),
        specialCode: 'ESP-1',
        shortCode: '123',
        unitIn: 'CX',
        unitInQty: '4.500',
        unitOut: 'PC',
        unitOutQty: '1',
        productTypeId: lookups.tipoId,
        brandId: lookups.marcaId,
        factoryId: lookups.fabricaId,
        specs,
      },
    })

    expect(r.statusCode, r.body).toBe(201)
    const criado = r.json()
    // O nome é do lookup — a escrita manda só o id, e a resposta resolve.
    expect(criado.productTypeName).toBe('Pendente')
    expect(criado.brandName).toBe('Luz&Cia')
    expect(criado.factoryName).toBe('Fábrica Modelo')
    // Quantidade é STRING de 3 casas no contrato — sai como entrou.
    expect(criado.unitInQty).toBe('4.500')
    expect(criado.specs).toEqual(specs)

    // E o GET mostra os mesmos specs: a coluna existe desde a `0006`, não é
    // mais o `null` fixo que o detalhe devolvia enquanto ela não existia.
    const lido = await detalhe(criado.id)
    expect(lido.specs).toEqual(specs)
  })

  it('code duplicado no grupo é 409, sem membro de extensão', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { cookie },
      payload: corpoDeProduto(banco.cenario.codigoUva),
    })

    expect(r.statusCode, r.body).toBe(409)
    const problema = r.json()
    expect(problema).toMatchObject({
      status: 409,
      type: 'urn:cabinet:erro:codigo-ja-cadastrado',
    })
    // O contrato não declara extensão para produto (o `existingPartnerId` é só
    // do 409 de documento) — um campo extra não sobreviveria ao serializador.
    expect(problema.existingPartnerId).toBeUndefined()
  })

  it('code null é 400 com fields[], não 500 de NOT NULL', async () => {
    // O schema declara `code` como `["null","string]` obrigatório: a chave
    // presente com valor null passa na validação e é NEGÓCIO que recusa.
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { cookie },
      payload: { code: null, description: 'Sem código', active: true },
    })

    expect(r.statusCode, r.body).toBe(400)
    const problema = r.json()
    expect(problema.type).toBe('urn:cabinet:erro:campos-invalidos')
    expect(problema.fields).toEqual([expect.objectContaining({ path: 'code' })])
  })

  it('unitInQty fora do formato decimal é 400 com fields[]', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { cookie },
      payload: { ...corpoDeProduto(`P-${randomUUID().slice(0, 8)}`), unitInQty: 'abc' },
    })

    expect(r.statusCode, r.body).toBe(400)
    const problema = r.json()
    expect(problema.type).toBe('urn:cabinet:erro:campos-invalidos')
    expect(problema.fields).toEqual([expect.objectContaining({ path: 'unitInQty' })])
  })
})

// --- 2. UpdateProduct substitui o registro INTEIRO ------------------------------

describe('2. UpdateProduct', () => {
  it('PUT sem specialCode APAGA o specialCode — omitido vira null', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const codigo = `P-${randomUUID().slice(0, 8)}`
    const criacao = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { cookie },
      payload: { ...corpoDeProduto(codigo), specialCode: 'ESP-9' },
    })
    expect(criacao.statusCode, criacao.body).toBe(201)
    const id = criacao.json().id
    expect(criacao.json().specialCode).toBe('ESP-9')

    const r = await app.inject({
      method: 'PUT',
      url: `/api/products/${id}`,
      headers: { cookie },
      payload: corpoDeProduto(codigo),
    })

    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().specialCode).toBeNull()
    // Lido de volta, para provar que o null é do banco e não da resposta.
    expect((await detalhe(id)).specialCode).toBeNull()
  })

  it('id que não existe é 404', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'PUT',
      url: '/api/products/00000000-0000-4000-8000-000000000000',
      headers: { cookie },
      payload: corpoDeProduto(`P-${randomUUID().slice(0, 8)}`),
    })

    expect(r.statusCode, r.body).toBe(404)
    expect(r.json()).toMatchObject({ status: 404, type: 'urn:cabinet:erro:nao-encontrado' })
  })
})

// --- 3. a variante: cadastro do grupo, preço DA EMPRESA -------------------------

describe('3. CreateVariant', () => {
  it('o preço cai em product_tenant da empresa ATIVA — e só dela', async () => {
    // O caso do recorte na escrita. Mesma variante, mesmo id: a abacaxi vê o
    // preço que gravou, a uva vê os três nulls de "não precificado aqui".
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: `/api/products/${banco.cenario.produtoAbacaxi}/variants`,
      headers: { cookie },
      payload: { finish: 'Dourado', size: 'G', active: true, priceCents: 1000, minStock: null },
    })
    expect(r.statusCode, r.body).toBe(201)
    const varianteId = r.json().id
    expect(r.json().priceCents).toBe(1000)

    const naAbacaxi = (await detalhe(banco.cenario.produtoAbacaxi)).variants.find(
      (v) => v.id === varianteId,
    )
    expect(naAbacaxi?.priceCents).toBe(1000)

    await trocarPara(banco.cenario.uva)
    const naUva = (await detalhe(banco.cenario.produtoAbacaxi)).variants.find(
      (v) => v.id === varianteId,
    )
    // A variante EXISTE na uva (catálogo do grupo); o que não existe lá é a
    // linha de product_tenant — e é a ausência dela que dá os três nulls.
    expect(naUva).toBeDefined()
    expect(naUva?.priceCents).toBeNull()
    expect(naUva?.stockQty).toBeNull()
    expect(naUva?.minStock).toBeNull()

    await trocarPara(banco.cenario.abacaxi)
    const deVolta = (await detalhe(banco.cenario.produtoAbacaxi)).variants.find(
      (v) => v.id === varianteId,
    )
    expect(deVolta?.priceCents).toBe(1000)
  })

  it('produto que não existe é 404', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: '/api/products/00000000-0000-4000-8000-000000000000/variants',
      headers: { cookie },
      payload: { finish: 'X', size: 'P', active: true, priceCents: null, minStock: null },
    })

    expect(r.statusCode, r.body).toBe(404)
    expect(r.json()).toMatchObject({ status: 404, type: 'urn:cabinet:erro:nao-encontrado' })
  })
})

describe('4. UpdateVariant', () => {
  it('muda finish e preço sem tocar o estoque', async () => {
    // A variante seeded tem stock 10 na abacaxi. Estoque é escrito por
    // movimentações, não por esta rota: depois do PUT ele tem de SEGUIR 10.
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'PUT',
      url: `/api/products/${banco.cenario.produtoAbacaxi}/variants/${banco.cenario.varianteAbacaxi}`,
      headers: { cookie },
      payload: { finish: 'Branco Fosco', size: 'M', active: true, priceCents: 60000, minStock: 3 },
    })

    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({
      finish: 'Branco Fosco',
      priceCents: 60000,
      stockQty: 10,
      minStock: 3,
    })

    const lida = (await detalhe(banco.cenario.produtoAbacaxi)).variants.find(
      (v) => v.id === banco.cenario.varianteAbacaxi,
    )
    expect(lida?.stockQty).toBe(10)
  })

  it('variante de OUTRO produto é 404 — o par (productId, id) é conferido junto', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'PUT',
      // A variante existe, mas é filha de produtoAbacaxi — não de produtoUva.
      url: `/api/products/${banco.cenario.produtoUva}/variants/${banco.cenario.varianteAbacaxi}`,
      headers: { cookie },
      payload: { finish: 'X', size: 'P', active: true, priceCents: null, minStock: null },
    })

    expect(r.statusCode, r.body).toBe(404)
    expect(r.json()).toMatchObject({ status: 404, type: 'urn:cabinet:erro:nao-encontrado' })
  })
})

// --- 5. a borda na escrita -------------------------------------------------------

describe('5. quem a borda recusa antes do handler', () => {
  it('escrita sem empresa ativa é 409 sem-empresa-ativa', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { cookie: semEmpresa },
      payload: corpoDeProduto(`P-${randomUUID().slice(0, 8)}`),
    })

    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ status: 409, type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('escrita sem cookie é 401', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/products',
      payload: corpoDeProduto(`P-${randomUUID().slice(0, 8)}`),
    })

    expect(r.statusCode).toBe(401)
    expect(r.json()).toMatchObject({ status: 401 })
  })
})
