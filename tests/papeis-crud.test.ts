/**
 * `/api/roles` e `/api/permissions` pela borda HTTP — o CRUD da #84 fases 2/3.
 *
 * `tests/permissoes.test.ts` mede o MODELO (catálogo, templates, compat da
 * conversão) e `tests/papeis.test.ts` mede a MATRIZ. Este arquivo mede as cinco
 * operações que a `web#292` publicou: o que elas respondem, e com que código
 * recusam.
 *
 * As três recusas são o miolo, porque cada uma tem um código diferente por um
 * motivo diferente — e trocar um pelo outro é o tipo de defeito que passa em
 * revisão: 409 `papel-de-sistema` (o recurso recusa, não o pedinte), 409
 * `codigo-ja-cadastrado` (nome repetido) e 400 `campos-invalidos` com `fields[]`
 * apontando `permissions` (chave fora do catálogo).
 *
 * **O caso que fecha a porta dos fundos:** `sistema:administrar` não é
 * publicada em `GET /api/permissions`, e mandá-la no corpo é 400. Sem isso, um
 * admin montaria por checkbox um papel que alcança `/api/projects` e toda rota
 * que amanhã entrar sem linha na matriz — contornando exatamente a rede que
 * fecha em vez de abrir.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PERMISSAO_RESERVADA } from '../src/core/auth/permissoes.ts'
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

  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: pessoas.operador.email, password: pessoas.senha },
  })
  expect(login.statusCode, login.body).toBe(200)
  const c = login.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  cookie = `${c.name}=${c.value}`

  const trocar = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: banco.cenario.abacaxi },
  })
  expect(trocar.statusCode, trocar.body).toBe(204)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

type Papel = {
  id: string
  name: string
  description: string | null
  system: boolean
  template: boolean
  active: boolean
  permissionCount: number
  permissions?: string[]
}

function criar(corpo: object) {
  return app.inject({ method: 'POST', url: '/api/roles', headers: { cookie }, payload: corpo })
}

async function listar(qs = ''): Promise<{ rows: Papel[]; total: number }> {
  const r = await app.inject({ method: 'GET', url: `/api/roles${qs}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as { rows: Papel[]; total: number }
}

// --- 1. o catálogo ---------------------------------------------------------------

describe('1. o catálogo de permissões é do servidor', () => {
  it('agrupa por módulo, rotula em PT-BR e nunca traz módulo vazio', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/permissions', headers: { cookie } })
    expect(r.statusCode, r.body).toBe(200)
    const catalogo = r.json() as {
      version: string
      modules: Array<{
        key: string
        label: string
        permissions: Array<{ key: string; label: string }>
      }>
    }

    expect(catalogo.version).toBeTruthy()
    expect(catalogo.modules.length).toBeGreaterThan(0)
    for (const modulo of catalogo.modules) {
      // "Nunca vazio: módulo sem permissão não é módulo, é ruído na tela."
      expect(modulo.permissions.length, modulo.key).toBeGreaterThan(0)
      expect(modulo.label, `módulo ${modulo.key} sem rótulo`).toBeTruthy()
      for (const permissao of modulo.permissions) {
        expect(permissao.label, `permissão ${permissao.key} sem rótulo`).toBeTruthy()
        // O agrupamento sai do prefixo da chave — é o que o contrato define.
        expect(permissao.key.split(':')[0]).toBe(modulo.key)
      }
    }
  })

  it('a ação RESERVADA não é publicada — a rede não vira caixa marcável', async () => {
    // `sistema:administrar` é onde cai todo caminho de domínio sem linha na
    // matriz. Publicá-la deixaria o admin montar um papel que alcança
    // `/api/projects` e `/api/dashboard` por checkbox.
    const r = await app.inject({ method: 'GET', url: '/api/permissions', headers: { cookie } })
    const chaves = (r.json() as { modules: Array<{ permissions: Array<{ key: string }> }> }).modules
      .flatMap((m) => m.permissions)
      .map((p) => p.key)
    expect(chaves).not.toContain(PERMISSAO_RESERVADA)
    expect(chaves).toContain('produtos:editar')
  })
})

// --- 2. a listagem ----------------------------------------------------------------

describe('2. a listagem é a fronteira de sempre', () => {
  it('os cinco templates da 0031 aparecem, com system e template distinguidos', async () => {
    const lista = await listar()
    expect(lista.total).toBeGreaterThanOrEqual(5)

    const porNome = new Map(lista.rows.map((p) => [p.name, p]))
    const proprietario = porNome.get('Proprietário')
    const vendedor = porNome.get('Vendedor')

    // `system` e `template` são coisas diferentes, e o contrato insiste nisso:
    // template é marca de ORIGEM, não de proteção.
    expect(proprietario?.system).toBe(true)
    expect(proprietario?.template).toBe(false)
    expect(vendedor?.system).toBe(false)
    expect(vendedor?.template).toBe(true)

    // `grants_all` não guarda linha em `org_role_permissions`: devolver zero
    // faria a tela dizer que o Proprietário não pode nada.
    expect(proprietario?.permissionCount).toBeGreaterThan(0)
    expect(vendedor?.permissionCount).toBe(7)
  })

  it('`q` busca por nome; `sortBy` fora da whitelist é 400 `ordenacao-invalida`', async () => {
    const busca = await listar('?q=Vendedor')
    expect(busca.rows.map((p) => p.name)).toContain('Vendedor')
    expect(busca.rows.every((p) => p.name.includes('Vendedor'))).toBe(true)

    const r = await app.inject({
      method: 'GET',
      url: '/api/roles?sortBy=grants_all',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
  })

  it('`pageSize` acima de 100 é 400, não aparado', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/roles?pageSize=101',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:paginacao-invalida' })
  })
})

// --- 3. criar e alterar -------------------------------------------------------------

describe('3. o papel que o admin monta', () => {
  let criado: Papel

  it('nasce `custom`: nem system, nem template, e com as ações que vieram', async () => {
    const r = await criar({
      name: 'Financeiro',
      description: 'Fecha pedido e confere orçamento.',
      permissions: ['orcamento:editar', 'pedidos:editar'],
      active: true,
    })
    expect(r.statusCode, r.body).toBe(201)
    criado = r.json() as Papel

    expect(criado.system).toBe(false)
    // Não é de fábrica: fábrica é o que a `0031` semeou.
    expect(criado.template).toBe(false)
    expect(criado.active).toBe(true)
    expect(criado.permissions?.sort()).toEqual(['orcamento:editar', 'pedidos:editar'])
    expect(criado.permissionCount).toBe(2)
  })

  it('`PUT` substitui o conjunto INTEIRO — desmarcar caixa tira permissão', async () => {
    // A regra do contrato para todo `PUT` daqui, e é ela que faz a tela
    // funcionar: corpo que só somasse nunca tiraria permissão nenhuma.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/roles/${criado.id}`,
      headers: { cookie },
      payload: {
        name: 'Financeiro',
        description: null,
        permissions: ['orcamento:editar'],
        active: false,
      },
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Papel

    expect(depois.permissions).toEqual(['orcamento:editar'])
    expect(depois.permissionCount).toBe(1)
    expect(depois.active).toBe(false)
    expect(depois.description).toBeNull()

    // E o detalhe lido de novo diz o mesmo — não é só o corpo da resposta.
    const lido = await app.inject({
      method: 'GET',
      url: `/api/roles/${criado.id}`,
      headers: { cookie },
    })
    expect((lido.json() as Papel).permissions).toEqual(['orcamento:editar'])
  })

  it('alterar o próprio nome não conflita consigo mesmo', async () => {
    // Sem o `ne(id)` na conferência, todo `PUT` que mantém o nome responderia
    // 409 — e o admin não teria como salvar nada.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/roles/${criado.id}`,
      headers: { cookie },
      payload: { name: 'Financeiro', permissions: [], active: true },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Papel).permissionCount).toBe(0)
  })
})

// --- 4. as recusas -------------------------------------------------------------------

describe('4. o que o CRUD recusa, e com que código', () => {
  it('papel de SISTEMA é 409 `papel-de-sistema`, não 403', async () => {
    // 409 porque quem pede TEM a permissão de gerenciar papéis: o que recusa é
    // o RECURSO. Um 403 mandaria o admin procurar permissão que não existe.
    const lista = await listar('?q=Proprietário')
    const dono = lista.rows.find((p) => p.system) as Papel

    const r = await app.inject({
      method: 'PUT',
      url: `/api/roles/${dono.id}`,
      headers: { cookie },
      payload: { name: 'Proprietário', permissions: [], active: true },
    })
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:papel-de-sistema' })
  })

  it('template de FÁBRICA NÃO é de sistema — o admin edita à vontade', async () => {
    // A distinção que o contrato faz questão de escrever: template é marca de
    // origem, não de proteção. Sem este caso, tratar os dois igual passaria.
    const lista = await listar('?q=Visualizador')
    const visualizador = lista.rows.find((p) => p.template) as Papel

    const r = await app.inject({
      method: 'PUT',
      url: `/api/roles/${visualizador.id}`,
      headers: { cookie },
      payload: { name: 'Visualizador', permissions: [], active: true },
    })
    expect(r.statusCode, r.body).toBe(200)
  })

  it('nome repetido é 409 `codigo-ja-cadastrado`, e o espaço não engana', async () => {
    const r = await criar({ name: 'Vendedor', permissions: [], active: true })
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:codigo-ja-cadastrado' })

    // "Vendedor " e "vendedor" são o mesmo papel para quem lê a lista — deixar
    // os dois passarem faria a tela oferecer duas linhas idênticas.
    const comEspaco = await criar({ name: '  vendedor ', permissions: [], active: true })
    expect(comEspaco.statusCode).toBe(409)
  })

  it('chave fora do catálogo é 400 com `fields[]` em `permissions`', async () => {
    const r = await criar({
      name: 'Papel com ação inventada',
      permissions: ['orcamento:editar', 'financeiro:aprovar'],
      active: true,
    })
    expect(r.statusCode).toBe(400)
    const corpo = r.json() as { type: string; fields: Array<{ path: string; message: string }> }
    expect(corpo.type).toBe('urn:cabinet:erro:campos-invalidos')
    expect(corpo.fields.map((f) => f.path)).toContain('permissions')
    expect(corpo.fields.some((f) => f.message.includes('financeiro:aprovar'))).toBe(true)
  })

  it('a ação RESERVADA é recusada como qualquer chave desconhecida', async () => {
    // O fecho da porta dos fundos: ela não está no catálogo publicado, então a
    // mesma validação que barra chave inventada barra esta — sem caso especial.
    const r = await criar({
      name: 'Papel que queria tudo',
      permissions: [PERMISSAO_RESERVADA],
      active: true,
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:campos-invalidos' })
  })

  it('papel inexistente é 404 no detalhe e na alteração', async () => {
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/roles/${UUID_QUE_NAO_EXISTE}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode).toBe(404)

    const alteracao = await app.inject({
      method: 'PUT',
      url: `/api/roles/${UUID_QUE_NAO_EXISTE}`,
      headers: { cookie },
      payload: { name: 'Não existe', permissions: [], active: true },
    })
    expect(alteracao.statusCode).toBe(404)
  })

  it('sem cookie é 401; sem empresa ativa é lista vazia na leitura e 409 na escrita', async () => {
    const semSessao = await app.inject({ method: 'GET', url: '/api/roles' })
    expect(semSessao.statusCode).toBe(401)

    const entrada = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoas.semVinculo.email, password: pessoas.senha },
    })
    const c = entrada.cookies.find((x) => x.name === 'cabinet_sessao')
    const semEmpresa = `${c?.name}=${c?.value}`

    const lista = await app.inject({
      method: 'GET',
      url: '/api/roles',
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const escrita = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { cookie: semEmpresa },
      payload: { name: 'Qualquer', permissions: [], active: true },
    })
    expect(escrita.statusCode).toBe(409)
    expect(escrita.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })
})
