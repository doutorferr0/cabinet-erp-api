/**
 * `GET /api/products/{id}` — a metade POR EMPRESA do catálogo, que nenhuma outra
 * rota mostra.
 *
 * Produto e variante são da ORGANIZAÇÃO desde a migração `0005`: as empresas do
 * grupo veem o MESMO item. O que as separa é `product_tenant` — preço, estoque e
 * mínimo — e é ele que sai em `ProductVariantDto`. Por isso o caso central deste
 * arquivo é **a mesma variante com preço diferente em duas empresas**: é a
 * demonstração mais direta de que o recorte é por LINHA, e não por cadastro
 * duplicado.
 *
 * O que a listagem prova (catálogo compartilhado) está em `http.test.ts`; o que a
 * política do Postgres prova, em `isolamento.test.ts`. Aqui é a costura das duas
 * pela borda HTTP: a mesma sessão, a mesma variante, dois valores.
 *
 * **Falsificado à mão**, porque teste de recorte que nunca ficou vermelho não vale
 * nada: trocando o `subirBanco('nenhuma')` abaixo por `'rls-off'`, os três casos
 * de recorte reprovam — a variante aparece DUAS vezes, o preço da outra empresa
 * vaza e o `null` de "não precificado aqui" vira o preço da vizinha. Este arquivo
 * não entra na `pnpm test:prova-negativa` de propósito: aquele job roda
 * `isolamento.test.ts` e mede a política, não a borda HTTP.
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

type Variante = {
  id: string
  finish: string
  size: string
  active: boolean
  priceCents: number | null
  stockQty: number | null
  minStock: number | null
}

type Detalhe = { id: string; code: string; variants: Variante[] }

async function detalhe(id: string): Promise<Detalhe> {
  const r = await app.inject({ method: 'GET', url: `/api/products/${id}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Detalhe
}

// --- 1. o produto do grupo, com os números da empresa -------------------------

describe('1. o detalhe traz os DOIS níveis', () => {
  it('produto da organização + variante precificada na empresa ativa', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const produto = await detalhe(banco.cenario.produtoUva)

    // O cadastro é do GRUPO: a empresa abacaxi enxerga o produto cujo código
    // nasceu do outro lado. Antes da `0005` isto seria 404.
    expect(produto.id).toBe(banco.cenario.produtoUva)
    expect(produto.code).toBe(banco.cenario.codigoUva)

    expect(produto.variants).toHaveLength(1)
    const variante = produto.variants[0] as Variante
    expect(variante.id).toBe(banco.cenario.varianteUva)
    expect(variante.finish).toBe('Preto Fosco')
    expect(variante.size).toBe('M')
    expect(variante.priceCents).toBe(51_900)
  })

  it('preço é inteiro e quantidade é número — não a string que o `pg` devolve', async () => {
    // `bigint` e `numeric` chegam do driver em texto. O contrato declara
    // `priceCents` inteiro e `stockQty`/`minStock` número: entregar string faria
    // a tela somar "10" + "2" e mostrar "102" no estoque.
    await trocarPara(banco.cenario.abacaxi)
    const variante = (await detalhe(banco.cenario.produtoUva)).variants[0] as Variante

    expect(typeof variante.priceCents).toBe('number')
    expect(Number.isInteger(variante.priceCents)).toBe(true)
    expect(variante.stockQty).toBe(10)
    expect(variante.minStock).toBe(2)
  })
})

// --- 2. o recorte, provado dos dois lados -------------------------------------

describe('2. a MESMA variante, preço diferente em cada empresa', () => {
  it('trocar a empresa ativa troca o preço, não o catálogo', async () => {
    // O caso que justifica esta rota existir. Mesmo produto, mesma variante,
    // mesmo id — e dois preços, porque `product_tenant` é recortado pela
    // política enquanto `products` e `product_variants` não são.
    await trocarPara(banco.cenario.abacaxi)
    const naAbacaxi = await detalhe(banco.cenario.produtoUva)

    await trocarPara(banco.cenario.uva)
    const naUva = await detalhe(banco.cenario.produtoUva)

    expect(naUva.id).toBe(naAbacaxi.id)
    expect((naUva.variants[0] as Variante).id).toBe((naAbacaxi.variants[0] as Variante).id)

    expect((naAbacaxi.variants[0] as Variante).priceCents).toBe(51_900)
    expect((naUva.variants[0] as Variante).priceCents).toBe(39_900)
  })

  it('variante sem preço NESTA empresa vem com os três nulos, e não some', async () => {
    // `varianteAbacaxi` só foi precificada na abacaxi. Vista da uva a variante
    // continua existindo — catálogo compartilhado não obriga toda empresa a
    // trabalhar com todo item — e o que falta vem `null`, como o contrato manda.
    // Um `JOIN` no lugar do `LEFT JOIN` faria a linha sumir da tela, que é o
    // modo de falha que ninguém percebe.
    await trocarPara(banco.cenario.uva)
    const produto = await detalhe(banco.cenario.produtoAbacaxi)

    expect(produto.variants).toHaveLength(1)
    const variante = produto.variants[0] as Variante
    expect(variante.id).toBe(banco.cenario.varianteAbacaxi)
    expect(variante.priceCents).toBeNull()
    expect(variante.stockQty).toBeNull()
    expect(variante.minStock).toBeNull()

    // E do outro lado ela tem preço: o nulo acima é recorte, não ausência de dado.
    await trocarPara(banco.cenario.abacaxi)
    const daAbacaxi = await detalhe(banco.cenario.produtoAbacaxi)
    expect((daAbacaxi.variants[0] as Variante).priceCents).toBe(49_900)
  })
})

// --- 3. as recusas -----------------------------------------------------------

describe('3. o que o detalhe recusa, e com que código', () => {
  it('sem empresa ativa é 409 — POLÍTICA declarada, não consequência', async () => {
    // A listagem responde `{rows:[],total:0}` no mesmo estado de sessão. Aqui é
    // 409 porque o detalhe EXIGE empresa: metade de `ProductDetailDto` é
    // `variants[]`, e servir os três campos nulos sem dizer por quê faria o
    // operador ler "produto sem preço" onde a verdade é "sessão sem empresa".
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'GET',
      url: `/api/products/${banco.cenario.produtoUva}`,
      headers: { cookie: semEmpresa },
    })

    expect(r.statusCode).toBe(409)
    expect(r.headers['content-type']).toContain('application/problem+json')
    expect(r.json()).toMatchObject({
      status: 409,
      type: 'urn:cabinet:erro:sem-empresa-ativa',
    })

    // E a listagem, na MESMA sessão, segue devolvendo vazio: os dois códigos
    // convivendo é o desenho, não incoerência.
    const lista = await app.inject({
      method: 'GET',
      url: '/api/products',
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })
  })

  it('id que não existe é 404 em problem+json', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/products/00000000-0000-4000-8000-000000000000',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(404)
    expect(r.json()).toMatchObject({ status: 404, type: 'urn:cabinet:erro:nao-encontrado' })
  })

  it('id que não é uuid é 400 pelo schema do contrato, sem handler escrever nada', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/products/isto-nao-e-uuid',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('sem cookie é 401, antes de qualquer consulta', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/products/${banco.cenario.produtoUva}`,
    })
    expect(r.statusCode).toBe(401)
    expect(r.json()).toMatchObject({ status: 401 })
  })
})
