/**
 * `/api/crm/pipelines` e os estágios — a fundação do quadro de oportunidades.
 *
 * O eixo deste arquivo é a regra que a tela NÃO consegue cumprir sozinha: **um
 * funil padrão por empresa**. Marcar um desmarca o anterior na mesma transação, e
 * o índice único parcial da migração é o que impede a promessa de virar intenção.
 * Dois padrões fariam a oportunidade sem escolha explícita cair num deles por
 * sorte da ordenação — e ninguém desconfiaria.
 *
 * O segundo eixo é o par funil↔estágio: o estágio pertence ao funil do CAMINHO, e
 * funil de outra empresa é 404, não estágio órfão.
 *
 * **Falsificado à mão:** com `subirBanco('rls-off')` os casos de recorte
 * reprovam — a uva enxerga o funil da abacaxi, e o padrão de uma empresa é
 * desmarcado pela outra.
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

async function trocarPara(empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

type Funil = { id: string; name: string; sort: number; isDefault: boolean; active: boolean }
type Estagio = {
  id: string
  pipelineId: string
  name: string
  sort: number
  probability: number
  isWon: boolean
  isLost: boolean
  rotDays: number | null
}

function corpoDeFunil(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: `Funil ${randomUUID().slice(0, 6)}`,
    sort: 0,
    isDefault: false,
    active: true,
    ...extra,
  }
}

function corpoDeEstagio(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Qualificação',
    sort: 1,
    probability: 250_000,
    isWon: false,
    isLost: false,
    ...extra,
  }
}

async function criarFunil(extra: Record<string, unknown> = {}): Promise<Funil> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/crm/pipelines',
    headers: { cookie },
    payload: corpoDeFunil(extra),
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Funil
}

async function criarEstagio(funil: string, extra: Record<string, unknown> = {}): Promise<Estagio> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/crm/pipelines/${funil}/stages`,
    headers: { cookie },
    payload: corpoDeEstagio(extra),
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Estagio
}

async function listarFunis(consulta = '?pageSize=100'): Promise<Funil[]> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/crm/pipelines${consulta}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return (r.json() as { rows: Funil[] }).rows
}

// --- 1. vários funis, um padrão ------------------------------------------------

describe('1. VÁRIOS funis por empresa, e um só padrão', () => {
  it('a empresa tem mais de um funil — é a decisão que abre o módulo', async () => {
    const venda = await criarFunil({ name: 'Venda de balcão', sort: 1 })
    const projeto = await criarFunil({ name: 'Projeto de arquitetura', sort: 2 })

    const ids = (await listarFunis()).map((f) => f.id)
    expect(ids).toContain(venda.id)
    expect(ids).toContain(projeto.id)
  })

  it('marcar um padrão DESMARCA o anterior, na mesma transação', async () => {
    // A regra que a tela não consegue cumprir: ela mandaria dois `PUT` e o
    // intervalo entre eles teria dois padrões — ou nenhum, se o segundo falhasse.
    const primeiro = await criarFunil({ name: 'Padrão antigo', isDefault: true })
    expect(primeiro.isDefault).toBe(true)

    const segundo = await criarFunil({ name: 'Padrão novo', isDefault: true })
    expect(segundo.isDefault).toBe(true)

    const funis = await listarFunis()
    expect(funis.find((f) => f.id === primeiro.id)?.isDefault).toBe(false)
    // E o convite ao erro que o índice do banco fecha: NUNCA dois.
    expect(funis.filter((f) => f.isDefault)).toHaveLength(1)
  })

  it('o PUT também respeita o padrão único', async () => {
    const antigo = await criarFunil({ name: 'Vai perder o posto', isDefault: true })
    const outro = await criarFunil({ name: 'Vai assumir' })

    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/pipelines/${outro.id}`,
      headers: { cookie },
      payload: corpoDeFunil({ name: 'Vai assumir', isDefault: true }),
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Funil).isDefault).toBe(true)

    const funis = await listarFunis()
    expect(funis.find((f) => f.id === antigo.id)?.isDefault).toBe(false)
    expect(funis.filter((f) => f.isDefault)).toHaveLength(1)
  })

  it('remarcar o MESMO funil como padrão é idempotente, não se desmarca', async () => {
    // O caso que quebra uma implementação ingênua: desmarcar "todos" antes de
    // marcar incluiria o próprio, e o UPDATE seguinte teria de remarcá-lo — com
    // um instante, dentro da transação, sem padrão nenhum.
    const funil = await criarFunil({ name: 'Insiste em ser padrão', isDefault: true })

    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/pipelines/${funil.id}`,
      headers: { cookie },
      payload: corpoDeFunil({ name: 'Insiste em ser padrão', isDefault: true }),
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Funil).isDefault).toBe(true)
    expect((await listarFunis()).filter((f) => f.isDefault)).toHaveLength(1)
  })

  it('desativar não apaga: o funil some da escolha e continua abrindo', async () => {
    const funil = await criarFunil({ name: 'Desativado' })
    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/pipelines/${funil.id}`,
      headers: { cookie },
      payload: corpoDeFunil({ name: 'Desativado', active: false }),
    })
    expect((r.json() as Funil).active).toBe(false)

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${funil.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode).toBe(200)
  })

  it('nome vazio é 400 com o campo apontado', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/crm/pipelines',
      headers: { cookie },
      payload: corpoDeFunil({ name: '   ' }),
    })
    expect(r.statusCode).toBe(400)
    expect((r.json().fields as Array<{ path: string }>).map((f) => f.path)).toContain('name')
  })

  it('sortBy fora da whitelist do contrato é 400', async () => {
    // O contrato publica três: `name`, `sort` e `active`.
    const r = await app.inject({
      method: 'GET',
      url: '/api/crm/pipelines?sortBy=isDefault',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
  })
})

// --- 2. estágios: as colunas do funil -----------------------------------------

describe('2. estágios pertencem ao funil do CAMINHO', () => {
  it('cria e lista em ARRAY, na ordem de `sort`', async () => {
    const funil = await criarFunil()
    await criarEstagio(funil.id, { name: 'Fechamento', sort: 3 })
    await criarEstagio(funil.id, { name: 'Contato', sort: 1 })

    const r = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${funil.id}/stages`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    const estagios = r.json() as Estagio[]
    // Array puro: quadro com metade das colunas não é quadro.
    expect(Array.isArray(estagios)).toBe(true)
    expect(estagios.map((e) => e.name)).toEqual(['Contato', 'Fechamento'])
    expect(estagios[0]?.pipelineId).toBe(funil.id)
  })

  it('funil recém-criado NASCE sem estágio', async () => {
    // Semear um modelo padrão inventaria o processo de venda da empresa — que é
    // justamente o que varia entre elas.
    const funil = await criarFunil()
    const r = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${funil.id}/stages`,
      headers: { cookie },
    })
    expect(r.json()).toEqual([])
  })

  it('probabilidade sai com as 4 casas implícitas do contrato', async () => {
    // A mesma escala do desconto do orçamento: 250000 = 25%.
    const funil = await criarFunil()
    const estagio = await criarEstagio(funil.id, { probability: 250_000 })
    expect(estagio.probability).toBe(250_000)
  })

  it('ganho e perda ao mesmo tempo é 400, nos dois campos', async () => {
    const funil = await criarFunil()
    const r = await app.inject({
      method: 'POST',
      url: `/api/crm/pipelines/${funil.id}/stages`,
      headers: { cookie },
      payload: corpoDeEstagio({ isWon: true, isLost: true }),
    })
    expect(r.statusCode).toBe(400)
    const campos = (r.json().fields as Array<{ path: string }>).map((f) => f.path)
    expect(campos).toContain('isWon')
    expect(campos).toContain('isLost')
  })

  it('`rotDays` aceita null e recusa zero', async () => {
    const funil = await criarFunil()
    expect((await criarEstagio(funil.id, { rotDays: null })).rotDays).toBeNull()
    expect((await criarEstagio(funil.id, { name: 'Apodrece', rotDays: 7 })).rotDays).toBe(7)

    // Zero dia de apodrecimento sinalizaria todo cartão desde o instante em que
    // entrou. O `CHECK` da migração barra — 500, e não silêncio.
    const r = await app.inject({
      method: 'POST',
      url: `/api/crm/pipelines/${funil.id}/stages`,
      headers: { cookie },
      payload: corpoDeEstagio({ name: 'Zero', rotDays: 0 }),
    })
    expect(r.statusCode).toBeGreaterThanOrEqual(400)
  })

  it('funil inexistente é 404 na listagem e na criação de estágio', async () => {
    const inventado = randomUUID()
    const lista = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${inventado}/stages`,
      headers: { cookie },
    })
    expect(lista.statusCode).toBe(404)

    const criacao = await app.inject({
      method: 'POST',
      url: `/api/crm/pipelines/${inventado}/stages`,
      headers: { cookie },
      payload: corpoDeEstagio(),
    })
    expect(criacao.statusCode).toBe(404)
  })

  it('estágio pedido pelo funil ERRADO é 404, não alteração silenciosa', async () => {
    // Sem `pipeline_id` no WHERE do UPDATE, este pedido alteraria o estágio do
    // outro quadro e responderia 200 — o defeito apareceria como coluna que muda
    // de nome sozinha.
    const funilA = await criarFunil()
    const funilB = await criarFunil()
    const estagio = await criarEstagio(funilA.id, { name: 'Do funil A' })

    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/pipelines/${funilB.id}/stages/${estagio.id}`,
      headers: { cookie },
      payload: corpoDeEstagio({ name: 'Sequestrado' }),
    })
    expect(r.statusCode).toBe(404)

    const doA = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${funilA.id}/stages`,
      headers: { cookie },
    })
    expect((doA.json() as Estagio[])[0]?.name).toBe('Do funil A')
  })

  it('PUT substitui o estágio inteiro', async () => {
    const funil = await criarFunil()
    const estagio = await criarEstagio(funil.id, {
      name: 'Antes',
      rotDays: 5,
      probability: 100_000,
    })

    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/pipelines/${funil.id}/stages/${estagio.id}`,
      headers: { cookie },
      payload: corpoDeEstagio({ name: 'Depois', sort: 9, probability: 900_000, isWon: true }),
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Estagio
    expect(depois.name).toBe('Depois')
    expect(depois.probability).toBe(900_000)
    expect(depois.isWon).toBe(true)
    // Omitido no corpo = apagado, como o contrato manda para PUT.
    expect(depois.rotDays).toBeNull()
  })
})

// --- 3. o recorte por empresa --------------------------------------------------

describe('3. funil e estágio são da EMPRESA ATIVA', () => {
  it('funil da abacaxi não aparece na uva, nem pelo id', async () => {
    const daAbacaxi = await criarFunil({ name: 'Só da abacaxi' })

    await trocarPara(banco.cenario.uva)
    expect((await listarFunis()).map((f) => f.id)).not.toContain(daAbacaxi.id)

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${daAbacaxi.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode).toBe(404)

    await trocarPara(banco.cenario.abacaxi)
  })

  it('cada empresa tem o SEU padrão, e um não desmarca o outro', async () => {
    // O caso que o índice único parcial poderia esconder se ele fosse global em
    // vez de por empresa: as duas têm um padrão ao mesmo tempo, e marcar na uva
    // não pode mexer no da abacaxi.
    const padraoAbacaxi = await criarFunil({ name: 'Padrão da abacaxi', isDefault: true })

    await trocarPara(banco.cenario.uva)
    const padraoUva = await criarFunil({ name: 'Padrão da uva', isDefault: true })
    expect(padraoUva.isDefault).toBe(true)

    await trocarPara(banco.cenario.abacaxi)
    const funis = await listarFunis()
    expect(funis.find((f) => f.id === padraoAbacaxi.id)?.isDefault).toBe(true)
    expect(funis.filter((f) => f.isDefault)).toHaveLength(1)
  })

  it('estágio do funil da outra empresa não vaza', async () => {
    const funil = await criarFunil({ name: 'Com estágios' })
    await criarEstagio(funil.id, { name: 'Coluna da abacaxi' })

    await trocarPara(banco.cenario.uva)
    const r = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${funil.id}/stages`,
      headers: { cookie },
    })
    // 404 do FUNIL: a política escondeu o quadro inteiro, então nem a pergunta
    // sobre as colunas dele tem resposta.
    expect(r.statusCode).toBe(404)

    await trocarPara(banco.cenario.abacaxi)
  })

  it('sem empresa ativa: lista vazia, 404 no detalhe, 409 na escrita', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    const lista = await app.inject({
      method: 'GET',
      url: '/api/crm/pipelines',
      headers: { cookie: semEmpresa },
    })
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/crm/pipelines/${randomUUID()}`,
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode).toBe(404)

    // `CreateCrmPipeline` declara 409; `CreateCrmStage` NÃO declara, e mesmo
    // assim responde 409 — a borda conta como escrita tudo que não é GET. A
    // divergência está registrada na PR: o contrato é que precisa do código.
    const funil = await app.inject({
      method: 'POST',
      url: '/api/crm/pipelines',
      headers: { cookie: semEmpresa },
      payload: corpoDeFunil(),
    })
    expect(funil.statusCode).toBe(409)

    const estagio = await app.inject({
      method: 'POST',
      url: `/api/crm/pipelines/${randomUUID()}/stages`,
      headers: { cookie: semEmpresa },
      payload: corpoDeEstagio(),
    })
    expect(estagio.statusCode).toBe(409)
  })

  it('sem cookie é 401 nas sete operações', async () => {
    const funil = randomUUID()
    const chamadas = [
      { method: 'GET' as const, url: '/api/crm/pipelines' },
      { method: 'POST' as const, url: '/api/crm/pipelines', payload: corpoDeFunil() },
      { method: 'GET' as const, url: `/api/crm/pipelines/${funil}` },
      { method: 'PUT' as const, url: `/api/crm/pipelines/${funil}`, payload: corpoDeFunil() },
      { method: 'GET' as const, url: `/api/crm/pipelines/${funil}/stages` },
      {
        method: 'POST' as const,
        url: `/api/crm/pipelines/${funil}/stages`,
        payload: corpoDeEstagio(),
      },
      {
        method: 'PUT' as const,
        url: `/api/crm/pipelines/${funil}/stages/${randomUUID()}`,
        payload: corpoDeEstagio(),
      },
    ]
    for (const chamada of chamadas) {
      const r = await app.inject(chamada)
      expect(r.statusCode, `${chamada.method} ${chamada.url}`).toBe(401)
    }
  })
})
