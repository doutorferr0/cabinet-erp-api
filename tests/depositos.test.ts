/**
 * `/api/stock-locations` e `/api/variants/{id}/stock-balances` pela borda HTTP.
 *
 * A `0030` trouxe a dimensão DEPÓSITO; a web#300 publicou as quatro operações
 * que faltavam. Aqui se prova o que a costura promete: a árvore é da EMPRESA, o
 * padrão não se desativa, o movimento sabe ONDE caiu, e o saldo por depósito
 * reconcilia com o total do produto — os dois níveis do ADR-009.
 *
 * **Falsificado à mão** (2026-08-22): trocando `subirBanco('nenhuma')` por
 * `'rls-off'`, o caso 2.2 reprova — o depósito da uva aparece na lista da
 * abacaxi. A env `CABINET_SABOTAGEM` não alcança este arquivo (o modo é fixo no
 * argumento), como em `estoque.test.ts` e `catalogo.test.ts`.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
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
  await trocarPara(banco.cenario.abacaxi)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

type Deposito = {
  id: string
  parentId: string | null
  code: string
  name: string
  isDefault: boolean
  active: boolean
}

type Saldo = { locationId: string; variantId: string; qty: number; updatedAt: string }

// --- 1. o cadastro --------------------------------------------------------------

describe('1. o depósito nasce, e nasce comum', () => {
  it('cria com 201 e `isDefault` FALSE — o padrão é do servidor, não do corpo', async () => {
    const criado = await criar({ code: 'GALPAO-1', name: 'Galpão 1' })
    expect(criado.code).toBe('GALPAO-1')
    expect(criado.parentId).toBeNull()
    expect(criado.active).toBe(true)
    // Mesmo mandando `isDefault: true` no corpo — o contrato não o declara, e o
    // servidor não o lê. Quem decide o padrão é `CreateStockMovement`.
    expect(criado.isDefault).toBe(false)
  })

  it('a árvore é profundidade: o filho aponta para o pai', async () => {
    const predio = await criar({ code: 'PREDIO-A', name: 'Prédio A' })
    const rua = await criar({ code: 'RUA-3', name: 'Rua 3', parentId: predio.id })
    expect(rua.parentId).toBe(predio.id)
  })

  it('código repetido na empresa é 409 com a URN própria', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/stock-locations',
      headers: { cookie },
      payload: { code: 'GALPAO-1', name: 'Outro galpão', parentId: null, active: true },
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:codigo-ja-cadastrado' })
  })

  it('code e name vazios são 400 com `fields[]`', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/stock-locations',
      headers: { cookie },
      payload: { code: '  ', name: null, parentId: null, active: true },
    })
    expect(r.statusCode, r.body).toBe(400)
    const corpo = r.json() as { fields: Array<{ path: string }> }
    expect(corpo.fields.map((f) => f.path).sort()).toEqual(['code', 'name'])
  })

  it('pai que a empresa não tem é 404 — não 400, e não "existe mas não é seu"', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/stock-locations',
      headers: { cookie },
      payload: {
        code: 'ORFAO',
        name: 'Órfão',
        // O depósito da UVA existe no banco, e desta empresa não se enxerga.
        parentId: banco.cenario.depositoUva,
        active: true,
      },
    })
    expect(r.statusCode, r.body).toBe(404)
  })
})

// --- 2. o recorte por empresa ----------------------------------------------------

describe('2. a árvore é da empresa', () => {
  it('a listagem traz o que esta empresa cadastrou, ordenado por `code`', async () => {
    const lista = await listar()
    const codigos = lista.rows.map((d) => d.code)
    expect(codigos).toContain('GALPAO-1')
    expect(codigos).toEqual([...codigos].sort())
  })

  it('o depósito da outra empresa não aparece — nem na lista, nem no PUT', async () => {
    const lista = await listar()
    expect(lista.rows.map((d) => d.id)).not.toContain(banco.cenario.depositoUva)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/stock-locations/${banco.cenario.depositoUva}`,
      headers: { cookie },
      payload: { code: 'INVASAO', name: 'Invasão', parentId: null, active: true },
    })
    expect(r.statusCode, r.body).toBe(404)
  })

  it('`sortBy` fora da whitelist é 400, e `pageSize` acima de 100 também', async () => {
    for (const qs of ['?sortBy=tenant_id', '?pageSize=101']) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/stock-locations${qs}`,
        headers: { cookie },
      })
      expect(r.statusCode, r.body).toBe(400)
    }
  })
})

// --- 3. o PUT substitui, e recusa o que não se sustenta ---------------------------

describe('3. o PUT troca o registro inteiro', () => {
  it('`parentId: null` APAGA o vínculo: o nó volta a ser raiz', async () => {
    const pai = await criar({ code: 'PREDIO-B', name: 'Prédio B' })
    const filho = await criar({ code: 'RUA-9', name: 'Rua 9', parentId: pai.id })
    expect(filho.parentId).toBe(pai.id)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/stock-locations/${filho.id}`,
      headers: { cookie },
      // `null` explícito, e não a chave AUSENTE: `parentId` está em `required`
      // no `StockLocationWriteRequest`, com o tipo `['null','string']`. O corpo
      // que omite a chave é 400 do próprio glue, antes do handler — é o contrato
      // exigindo que "apagar" seja dito, não deduzido do silêncio.
      payload: { code: 'RUA-9', name: 'Rua 9 renomeada', parentId: null, active: true },
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Deposito
    expect(depois.parentId).toBeNull()
    expect(depois.name).toBe('Rua 9 renomeada')
  })

  it('omitir `parentId` é 400 do glue — o contrato o exige presente', async () => {
    const nó = await criar({ code: 'SEM-PAI-DECLARADO', name: 'Sem pai declarado' })
    const r = await app.inject({
      method: 'PUT',
      url: `/api/stock-locations/${nó.id}`,
      headers: { cookie },
      payload: { code: 'SEM-PAI-DECLARADO', name: 'Sem pai declarado', active: true },
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('pendurar o nó em si mesmo é 409 de laço', async () => {
    const nó = await criar({ code: 'LACO-1', name: 'Laço 1' })
    const r = await app.inject({
      method: 'PUT',
      url: `/api/stock-locations/${nó.id}`,
      headers: { cookie },
      payload: { code: 'LACO-1', name: 'Laço 1', parentId: nó.id, active: true },
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:hierarquia-em-laco' })
  })

  it('pendurar o AVÔ no neto é 409 — o que constraint nenhuma pega', async () => {
    const avo = await criar({ code: 'AVO', name: 'Avô' })
    const pai = await criar({ code: 'PAI', name: 'Pai', parentId: avo.id })
    const neto = await criar({ code: 'NETO', name: 'Neto', parentId: pai.id })

    const r = await app.inject({
      method: 'PUT',
      url: `/api/stock-locations/${avo.id}`,
      headers: { cookie },
      payload: { code: 'AVO', name: 'Avô', parentId: neto.id, active: true },
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:hierarquia-em-laco' })
  })

  it('desativar o depósito PADRÃO é 409', async () => {
    // O padrão é o que a `0030` criou no backfill desta empresa.
    const padrao = (await listar()).rows.find((d) => d.isDefault)
    expect(padrao, 'a empresa tem de ter um padrão desde o backfill').toBeDefined()

    const r = await app.inject({
      method: 'PUT',
      url: `/api/stock-locations/${(padrao as Deposito).id}`,
      headers: { cookie },
      payload: {
        code: (padrao as Deposito).code,
        name: (padrao as Deposito).name,
        parentId: null,
        active: false,
      },
    })
    expect(r.statusCode, r.body).toBe(409)
  })
})

// --- 4. o movimento sabe onde caiu ------------------------------------------------

describe('4. o kardex com depósito', () => {
  it('sem `locationId`, cai no padrão — e o `balanceAfter` é o saldo DELE', async () => {
    const padrao = (await listar()).rows.find((d) => d.isDefault) as Deposito
    const movimento = await movimentar(banco.cenario.varianteUva, { delta: 2, reason: 'entrada' })
    expect(movimento.locationId).toBe(padrao.id)

    const saldos = await saldosDe(banco.cenario.varianteUva)
    const noPadrao = saldos.rows.find((s) => s.locationId === padrao.id)
    expect(noPadrao?.qty).toBe(movimento.balanceAfter)
  })

  it('com `locationId`, o saldo anda NAQUELE depósito e o total soma os dois', async () => {
    const galpao = (await listar()).rows.find((d) => d.code === 'GALPAO-1') as Deposito
    const movimento = await movimentar(banco.cenario.varianteUva, {
      delta: 7,
      reason: 'entrada no galpão',
      locationId: galpao.id,
    })
    expect(movimento.locationId).toBe(galpao.id)
    // O galpão estava zerado: o saldo DELE é o delta, e não o total da empresa.
    expect(movimento.balanceAfter).toBe(7)

    // A reconciliação de dois níveis do ADR-009: a soma dos depósitos é o
    // `stockQty` que o catálogo publica.
    const saldos = await saldosDe(banco.cenario.varianteUva)
    const soma = saldos.rows.reduce((total, s) => total + s.qty, 0)
    expect(soma).toBe(await estoqueDa(banco.cenario.varianteUva, banco.cenario.produtoUva))
  })

  it('depósito de outra empresa no movimento é 404', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: 1, reason: 'invasão', locationId: banco.cenario.depositoUva },
    })
    expect(r.statusCode, r.body).toBe(404)
  })

  it('depósito INATIVO não recebe movimento — 409', async () => {
    const inativo = await criar({ code: 'DESLIGADO', name: 'Desligado' })
    const desativou = await app.inject({
      method: 'PUT',
      url: `/api/stock-locations/${inativo.id}`,
      headers: { cookie },
      payload: { code: 'DESLIGADO', name: 'Desligado', parentId: null, active: false },
    })
    expect(desativou.statusCode, desativou.body).toBe(200)

    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: 1, reason: 'tarde demais', locationId: inativo.id },
    })
    expect(r.statusCode, r.body).toBe(409)
  })

  it('saldo do DEPÓSITO negativo é 409, e nada fica gravado', async () => {
    const galpao = (await listar()).rows.find((d) => d.code === 'GALPAO-1') as Deposito
    const antes = await saldosDe(banco.cenario.varianteUva)
    const totalAntes = await estoqueDa(banco.cenario.varianteUva, banco.cenario.produtoUva)

    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: -999, reason: 'baixa impossível', locationId: galpao.id },
    })
    expect(r.statusCode, r.body).toBe(409)

    // O `ROLLBACK` da borda desfaz TUDO — inclusive o total do produto, que já
    // tinha sido somado quando a recusa aconteceu.
    expect(await saldosDe(banco.cenario.varianteUva)).toEqual(antes)
    expect(await estoqueDa(banco.cenario.varianteUva, banco.cenario.produtoUva)).toBe(totalAntes)
  })
})

// --- 5. o saldo por depósito -------------------------------------------------------

describe('5. a listagem de saldos', () => {
  it('variante inexistente é 404 — este a operação declara', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/variants/${UUID_QUE_NAO_EXISTE}/stock-balances`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(404)
  })

  it('depósito sem linha não aparece com zero — ele não aparece', async () => {
    const vazio = await criar({ code: 'NUNCA-USADO', name: 'Nunca usado' })
    const saldos = await saldosDe(banco.cenario.varianteUva)
    expect(saldos.rows.map((s) => s.locationId)).not.toContain(vazio.id)
  })

  it('o saldo da outra empresa não entra na soma desta', async () => {
    const daAbacaxi = await saldosDe(banco.cenario.varianteUva)
    await trocarPara(banco.cenario.uva)
    const daUva = await saldosDe(banco.cenario.varianteUva)
    await trocarPara(banco.cenario.abacaxi)

    const locaisDaAbacaxi = new Set(daAbacaxi.rows.map((s) => s.locationId))
    for (const s of daUva.rows) expect(locaisDaAbacaxi.has(s.locationId)).toBe(false)
  })

  it('`sortBy` fora da whitelist é 400', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-balances?sortBy=location_id`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(400)
  })
})

// --- 6. o papel ---------------------------------------------------------------------

describe('6. quem pode mexer no depósito', () => {
  it('`operator-full` escreve estoque e NÃO escreve depósito — 403 de papel', async () => {
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query(
        `UPDATE employee_company
            SET role_id = (SELECT id FROM org_roles WHERE slug = 'operator-full')
          WHERE tenant_id = $1 AND employee_id = $2`,
        [banco.cenario.abacaxi, pessoas.operador.id],
      )
    })

    const movimento = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: 1, reason: 'ainda posso' },
    })
    expect(movimento.statusCode, movimento.body).toBe(201)

    const deposito = await app.inject({
      method: 'POST',
      url: '/api/stock-locations',
      headers: { cookie },
      payload: { code: 'PROIBIDO', name: 'Proibido', parentId: null, active: true },
    })
    expect(deposito.statusCode, deposito.body).toBe(403)
    expect(deposito.json()).toMatchObject({ type: 'urn:cabinet:erro:papel-insuficiente' })

    // A LEITURA não é filtrada por papel — é para isso que `viewer` existe.
    const lista = await app.inject({
      method: 'GET',
      url: '/api/stock-locations',
      headers: { cookie },
    })
    expect(lista.statusCode, lista.body).toBe(200)

    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query(
        `UPDATE employee_company SET role_id = (SELECT id FROM org_roles WHERE slug = 'admin')
          WHERE tenant_id = $1 AND employee_id = $2`,
        [banco.cenario.abacaxi, pessoas.operador.id],
      )
    })
  })
})

// --- apoio ---------------------------------------------------------------------------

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

async function criar(corpo: {
  code: string
  name: string
  parentId?: string | null
}): Promise<Deposito> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/stock-locations',
    headers: { cookie },
    // `isDefault` vai no corpo DE PROPÓSITO: o contrato não o declara, e o
    // servidor tem de ignorá-lo em vez de obedecer.
    payload: { parentId: null, active: true, isDefault: true, ...corpo },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Deposito
}

async function listar(qs = ''): Promise<{ rows: Deposito[]; total: number }> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/stock-locations${qs}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as { rows: Deposito[]; total: number }
}

async function saldosDe(variante: string): Promise<{ rows: Saldo[]; total: number }> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/variants/${variante}/stock-balances`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as { rows: Saldo[]; total: number }
}

async function movimentar(
  variante: string,
  corpo: { delta: number; reason: string; locationId?: string },
): Promise<{ locationId: string; balanceAfter: number }> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/variants/${variante}/stock-movements`,
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { locationId: string; balanceAfter: number }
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
