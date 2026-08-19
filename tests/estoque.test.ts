/**
 * `/api/variants/{variantId}/stock-movements` — o kardex pela borda HTTP.
 *
 * O que a bateria de isolamento prova no banco, aqui se prova na costura: o
 * saldo anda na MESMA transação do movimento (ADR-009), o `balanceAfter` é o
 * que o `UPDATE ... RETURNING` devolveu, e o movimento de uma empresa não
 * aparece na outra — a variante é do grupo, o estoque não.
 *
 * **A decisão do user, provada:** movimento numa variante nunca precificada
 * CRIA a linha em `product_tenant` (antes ela só nascia com preço/mínimo). O
 * kardex não pode depender de a empresa ter lembrado de precificar antes —
 * estoque é fato físico, preço é decisão comercial.
 *
 * **Falsificado à mão** (2026-08-18): trocando `subirBanco('nenhuma')` por
 * `'rls-off'`, o caso 2 reprova — o movimento feito na abacaxi aparece na
 * lista da uva. A env `CABINET_SABOTAGEM` NÃO alcança este arquivo (o modo é
 * fixo no argumento); a sabotagem é a troca do argumento, como em
 * `catalogo.test.ts`. Este arquivo não entra na `pnpm test:prova-negativa`:
 * aquele job roda `isolamento.test.ts` e mede a política, não a borda HTTP.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const UUID_QUE_NAO_EXISTE = '00000000-0000-4000-8000-000000000000'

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

type Movimento = {
  id: string
  variantId: string
  delta: number
  balanceAfter: number
  reason: string
  occurredAt: string
  employeeId: string | null
}

type Lista = { rows: Movimento[]; total: number }

async function movimentar(variante: string, delta: number, reason: string): Promise<Movimento> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/variants/${variante}/stock-movements`,
    headers: { cookie },
    payload: { delta, reason },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Movimento
}

async function listar(variante: string, qs = ''): Promise<Lista> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/variants/${variante}/stock-movements${qs}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Lista
}

async function estoqueDa(variante: string, produto: string): Promise<number | null> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/products/${produto}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  const detalhe = r.json() as { variants: Array<{ id: string; stockQty: number | null }> }
  return detalhe.variants.find((v) => v.id === variante)?.stockQty ?? null
}

// --- 1. saldo e kardex andam juntos --------------------------------------------

describe('1. o movimento move o saldo na mesma transação', () => {
  it('dois movimentos em sequência: balanceAfter é o saldo que ficou, e o detalhe reflete', async () => {
    // A variante da uva nasce no seed com estoque 10 NAS DUAS empresas.
    await trocarPara(banco.cenario.abacaxi)

    const entrada = await movimentar(banco.cenario.varianteUva, 5, 'entrada de teste')
    expect(entrada.variantId).toBe(banco.cenario.varianteUva)
    expect(entrada.delta).toBe(5)
    expect(entrada.balanceAfter).toBe(15)
    expect(entrada.employeeId).toBe(pessoas.operador.id)
    expect(typeof entrada.occurredAt).toBe('string')

    const saida = await movimentar(banco.cenario.varianteUva, -3, 'baixa de teste')
    expect(saida.balanceAfter).toBe(12)

    // O efeito colateral tem de aparecer onde o operador lê estoque.
    expect(await estoqueDa(banco.cenario.varianteUva, banco.cenario.produtoUva)).toBe(12)
  })

  it('movimento em variante NUNCA precificada cria a linha em product_tenant', async () => {
    // A decisão do user, declarada no cabeçalho. A `varianteAbacaxi` só foi
    // precificada na abacaxi: vista da uva, não há linha nenhuma em
    // `product_tenant` — o primeiro movimento é quem a cria.
    await trocarPara(banco.cenario.uva)

    const movimento = await movimentar(banco.cenario.varianteAbacaxi, 4, 'primeiro movimento')
    expect(movimento.balanceAfter).toBe(4)

    // A linha nasceu com estoque e SEM preço: uma coisa não espera a outra.
    expect(await estoqueDa(banco.cenario.varianteAbacaxi, banco.cenario.produtoAbacaxi)).toBe(4)
  })
})

// --- 2. o recorte, na borda -----------------------------------------------------

describe('2. o movimento de uma empresa não aparece na outra', () => {
  it('a mesma variante tem kardex e saldo independentes nas duas empresas', async () => {
    // A abacaxi já movimentou a variante da uva duas vezes (caso 1: saldo 12).
    // A uva não fez nenhum — a lista dela começa vazia MESMO com a variante
    // sendo a mesma. Com `rls-off` este caso reprova: o kardex vaza.
    await trocarPara(banco.cenario.uva)
    expect(await listar(banco.cenario.varianteUva)).toEqual({ rows: [], total: 0 })

    // E quando a uva movimenta, o saldo parte do DELA (10 do seed), não do da
    // abacaxi (12 depois dos dois movimentos).
    const daUva = await movimentar(banco.cenario.varianteUva, 1, 'movimento da uva')
    expect(daUva.balanceAfter).toBe(11)

    await trocarPara(banco.cenario.abacaxi)
    const daAbacaxi = await listar(banco.cenario.varianteUva)
    expect(daAbacaxi.total).toBe(2)
    expect(daAbacaxi.rows.map((m) => m.reason)).toEqual(['entrada de teste', 'baixa de teste'])
  })
})

// --- 3. a listagem --------------------------------------------------------------

describe('3. a listagem é a fronteira de sempre', () => {
  it('pagina corta e o total continua inteiro', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // A variante da uva tem 2 movimentos na abacaxi (caso 1).
    const pagina = await listar(banco.cenario.varianteUva, '?pageSize=1&page=2')
    expect(pagina.rows).toHaveLength(1)
    expect(pagina.total).toBe(2)
  })

  it('ordem padrão é cronológica; `sortDesc` inverte', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const cronologica = await listar(banco.cenario.varianteUva)
    const invertida = await listar(banco.cenario.varianteUva, '?sortDesc=true')
    expect(cronologica.rows.map((m) => m.id)).toEqual(invertida.rows.map((m) => m.id).reverse())
  })

  it('`sortBy` fora da whitelist é 400', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements?sortBy=tenant_id`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('`pageSize` acima de 100 é 400, não aparado', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements?pageSize=101`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('variante inexistente na LISTA é 200 vazio — o contrato não declara 404 nela', async () => {
    await trocarPara(banco.cenario.abacaxi)
    expect(await listar(UUID_QUE_NAO_EXISTE)).toEqual({ rows: [], total: 0 })
  })
})

// --- 4. as recusas ---------------------------------------------------------------

describe('4. o que o movimento recusa, e com que código', () => {
  it('variante inexistente no CREATE é 404', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${UUID_QUE_NAO_EXISTE}/stock-movements`,
      headers: { cookie },
      payload: { delta: 1, reason: 'tanto faz' },
    })
    expect(r.statusCode).toBe(404)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:nao-encontrado' })
  })

  it('delta null e reason vazio são 400 com fields[]', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: null, reason: '  ' },
    })
    expect(r.statusCode).toBe(400)
    const corpo = r.json() as { fields: Array<{ path: string }> }
    expect(corpo.fields.map((f) => f.path).sort()).toEqual(['delta', 'reason'])
  })

  it('sem empresa ativa: lista vazia na leitura, 409 na escrita', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    const lista = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const escrita = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie: semEmpresa },
      payload: { delta: 1, reason: 'tanto faz' },
    })
    expect(escrita.statusCode).toBe(409)
    expect(escrita.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('sem cookie é 401; precisando trocar a senha é 403', async () => {
    const semSessao = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
    })
    expect(semSessao.statusCode).toBe(401)

    const bloqueado = await entrar(pessoas.trocaSenha.email)
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie: bloqueado },
      payload: { delta: 1, reason: 'tanto faz' },
    })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:senha-precisa-trocar' })
  })
})
