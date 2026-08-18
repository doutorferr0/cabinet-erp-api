/**
 * `GET /api/catalog-lookups` — as listas de apoio que alimentam os 19 combos.
 *
 * A tabela é GLOBAL (sem `tenant_id`, sem RLS): marca e tipo de produto são do
 * grupo. Então aqui não há caso de recorte entre empresas — o que se prova é a
 * fronteira: `kind` como parâmetro próprio (não `filters`), `q` sem acento, as
 * três recusas que não viram silêncio (whitelist, vocabulário, teto de página)
 * e a semântica de listagem sem empresa ativa: `{rows:[],total:0}`, porque o
 * contrato não declara 409 nesta rota.
 *
 * A linha inativa no seed é de propósito: o contrato não declara filtro de
 * `active`, então a listagem devolve tudo e quem escolhe o que mostrar é o
 * combo, pelo campo. Filtrar aqui seria inventar regra que o contrato não tem.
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
  await semearLookups(banco)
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

/**
 * Global de verdade: INSERT direto com o dono, fora de qualquer `comEmpresa`.
 * Se um dia a tabela ganhar `tenant_id`, este INSERT quebra na hora — o aviso
 * certo, como no catálogo.
 */
async function semearLookups(b: Banco): Promise<void> {
  await b.dono.query(
    `INSERT INTO catalog_lookups (kind, code, name, sort_order, active) VALUES
       ('MARCA',         'ALUM',   'Alumini',            1, true),
       ('MARCA',         'MULLER', 'Müller Iluminação',  2, true),
       ('MARCA',         'VELHA',  'Marca Aposentada',   3, false),
       ('TIPO_PRODUTO',  'PEND',   'Pendente',           1, true)`,
  )
}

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

type Lookup = { id: string; kind: string; name: string; active: boolean }
type Lista = { rows: Lookup[]; total: number }

async function listar(qs = '', cabecalho = cookie): Promise<Lista> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/catalog-lookups${qs}`,
    headers: { cookie: cabecalho },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Lista
}

describe('1. a fronteira do contrato', () => {
  it('sem `kind` devolve TODAS as listas, ordenadas por nome — inclusive a inativa', async () => {
    const lista = await listar()
    expect(lista.total).toBe(4)
    expect(lista.rows.map((l) => l.name)).toEqual([
      'Alumini',
      'Marca Aposentada',
      'Müller Iluminação',
      'Pendente',
    ])
    // O contrato não declara filtro de `active`: a aposentada vem junto e o
    // combo decide. Sumir com ela aqui seria regra inventada.
    expect(lista.rows[1]?.active).toBe(false)
  })

  it('`kind` recorta a lista, e kind que não existe é vazio — não 400', async () => {
    const marcas = await listar('?kind=MARCA')
    expect(marcas.total).toBe(3)
    expect(marcas.rows.every((l) => l.kind === 'MARCA')).toBe(true)

    // O combo de um cadastro novo pergunta antes de a lista existir.
    expect(await listar('?kind=AMBIENTE')).toEqual({ rows: [], total: 0 })
  })

  it('`q` procura no nome sem acento — o que o operador digita, não o código do legado', async () => {
    const lista = await listar('?q=muller')
    expect(lista.rows.map((l) => l.name)).toEqual(['Müller Iluminação'])
  })

  it('pagina corta e o total continua inteiro', async () => {
    const pagina = await listar('?pageSize=2&page=2')
    expect(pagina.rows).toHaveLength(2)
    expect(pagina.total).toBe(4)
  })
})

describe('2. as três recusas que não viram silêncio', () => {
  it('`sortBy` fora da whitelist é 400 — `sort_order` existe na tabela, não no DTO', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/catalog-lookups?sortBy=sort_order',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('`pageSize` acima de 100 é 400, não aparado', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/catalog-lookups?pageSize=101',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('`sortBy` inválido é 400 MESMO sem empresa ativa — o recorte é calculado antes da sessão', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'GET',
      url: '/api/catalog-lookups?sortBy=inventado',
      headers: { cookie: semEmpresa },
    })
    expect(r.statusCode).toBe(400)
  })
})

describe('3. sessão e empresa', () => {
  it('sem empresa ativa é lista vazia — o contrato não declara 409 nesta rota', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    expect(await listar('?kind=MARCA', semEmpresa)).toEqual({ rows: [], total: 0 })
  })

  it('sem cookie é 401', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/catalog-lookups' })
    expect(r.statusCode).toBe(401)
  })

  it('precisando trocar a senha é 403 — a rota nasce domínio pelo caminho', async () => {
    const bloqueado = await entrar(pessoas.trocaSenha.email)
    const r = await app.inject({
      method: 'GET',
      url: '/api/catalog-lookups',
      headers: { cookie: bloqueado },
    })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({
      type: 'urn:cabinet:erro:senha-precisa-trocar',
    })
  })
})
