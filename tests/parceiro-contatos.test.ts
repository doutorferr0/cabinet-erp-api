/**
 * `/api/partners/{partnerId}/contacts` — as pessoas dentro do parceiro.
 *
 * A bateria da `0025` batia direto nas funções, e a razão estava escrita lá: o
 * contrato ainda não publicava contato, então `app.inject` mediria a ausência do
 * campo, não a regra. O bloco 2 (`cabinet-erp-web#259`) publicou — como
 * SUB-RECURSO, não como `contacts[]` no `PartnerDto` —, e a bateria passou a
 * medir o que a tela vai encontrar: HTTP de verdade, sobre Postgres de verdade.
 *
 * Três eixos que só existem por ser sub-recurso, e que a versão anterior não
 * podia cobrir:
 *
 * 1. **O `partnerId` do CAMINHO recorta.** `partner_contacts` é da ORGANIZAÇÃO e
 *    não tem política; sem a condição no `WHERE`, gravar em
 *    `/partners/A/contacts/{id-do-contato-do-B}` funcionaria e o caminho viraria
 *    enfeite. É o caso que carrega risco aqui.
 * 2. **A ordem é do servidor.** O contrato não publica `sortOrder`, então não há
 *    de onde o cliente mandá-la — e contato novo tem de nascer no FIM da grade.
 * 3. **A borda vale para o sub-recurso inteiro**: 404 de parceiro que esta
 *    empresa não enxerga, 409 sem empresa ativa na escrita, lista VAZIA na
 *    leitura (o contrato não declara 409 no `GET`), 403 de papel abaixo de
 *    `operator-sales`.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { protegerSenha } from '../src/core/auth/senha.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
/** `admin` nas duas empresas — o operador do caminho feliz. */
let cookie: string
/** `viewer` na empresa ativa: lê tudo, não escreve nada. */
let cookieViewer: string
/** Sessão autenticada e SEM empresa escolhida. */
let cookieSemEmpresa: string

/** Dois parceiros vinculados à empresa ativa, e um do grupo SEM vínculo aqui. */
let parceiro: string
let vizinho: string
let semVinculo: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  cookie = await entrar(pessoas.operador.email, pessoas.senha)
  await trocarPara(cookie, banco.cenario.abacaxi)

  cookieViewer = await comPapel('viewer')
  cookieSemEmpresa = await entrar(pessoas.semVinculo.email, pessoas.senha)

  parceiro = (await criarParceiro('Cliente com gente dentro')).id
  vizinho = (await criarParceiro('Cliente ao lado')).id
  // Direto no banco, com o DONO: existe no GRUPO e NÃO tem `partner_tenant` com
  // a empresa ativa. É o parceiro que esta empresa não pode enxergar.
  const { rows } = await banco.dono.query<{ id: string }>(
    'INSERT INTO partners (legal_name, is_customer) VALUES ($1, true) RETURNING id',
    ['Cliente da Vizinha'],
  )
  semVinculo = rows[0]?.id as string
}, 120_000)

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(email: string, senha: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

async function trocarPara(qual: string, empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie: qual },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

/** Uma pessoa nova com o papel pedido, já dentro da empresa ativa. */
async function comPapel(papel: string): Promise<string> {
  const senha = 'senha-de-teste-123'
  const { rows } = await banco.dono.query<{ id: string; email: string }>(
    `INSERT INTO employees (email, name, password_hash, must_change_password)
     VALUES ($1, $2, $3, false) RETURNING id, email`,
    [
      `${papel}-${randomUUID().slice(0, 8)}@cabinet.test`,
      `Pessoa ${papel}`,
      await protegerSenha(senha),
    ],
  )
  const nova = rows[0]
  if (!nova) throw new Error(`seed não devolveu ${papel}`)
  const empresa = banco.cenario.abacaxi
  await comEmpresa(banco.dono, empresa, async (c) => {
    await c.query('INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1,$2,$3)', [
      empresa,
      nova.id,
      papel,
    ])
  })
  const cabecalho = await entrar(nova.email, senha)
  await trocarPara(cabecalho, empresa)
  return cabecalho
}

let seq = 0
async function criarParceiro(nome: string): Promise<{ id: string }> {
  seq += 1
  const r = await app.inject({
    method: 'POST',
    url: '/api/partners',
    headers: { cookie },
    payload: {
      document: String(20_000_000_000_000 + seq).padStart(14, '0'),
      legalName: nome,
      tradeName: nome,
      email: null,
      isCustomer: true,
      isSupplier: false,
      isProfessional: false,
      code: null,
      paymentTerms: null,
      active: true,
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json()
}

type Contato = {
  id: string
  name: string
  role: string | null
  phone: string | null
  mobilePhone: string | null
  fax: string | null
  email: string | null
  active: boolean
}

function corpo(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: 'Contato Teste', active: true, ...extra }
}

async function incluir(
  dados: Record<string, unknown> = corpo(),
  alvo = parceiro,
  cabecalho = cookie,
): Promise<Contato> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/partners/${alvo}/contacts`,
    headers: { cookie: cabecalho },
    payload: dados,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Contato
}

async function listar(
  qs = '',
  alvo = parceiro,
  cabecalho = cookie,
): Promise<{ rows: Contato[]; total: number }> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/partners/${alvo}/contacts${qs}`,
    headers: { cookie: cabecalho },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json()
}

// --- 1. ida e volta ------------------------------------------------------------

describe('1. a grade do parceiro', () => {
  it('os sete campos voltam campo a campo, na inclusão e na leitura', async () => {
    // Valor DISTINTO por campo de propósito: asserção por objeto inteiro montada
    // do mesmo mapa errado passaria com o fax gravado no telefone. E são
    // exatamente as duas colunas que a `0028` mexeu — `fax`, que não existia, e
    // `phone`, que se chamava `business_phone`.
    const dados = {
      name: 'Marina Salles',
      role: 'Compradora',
      phone: '19 3200-1111',
      mobilePhone: '19 99999-2222',
      fax: '19 3200-3333',
      email: 'marina@cliente.test',
      active: true,
    }
    const criado = await incluir(dados)
    expect(criado).toMatchObject(dados)
    expect(criado.id).toEqual(expect.any(String))

    const lista = await listar(`?q=${encodeURIComponent('Marina Salles')}`)
    expect(lista.total).toBe(1)
    expect(lista.rows[0]).toMatchObject(dados)
  })

  it('`PUT` substitui o contato inteiro: campo omitido é campo apagado', async () => {
    const alvo = (await criarParceiro('Cliente do PUT')).id
    const criado = await incluir(
      corpo({ name: 'Antes', role: 'Gerente', phone: '19 1111-1111', email: 'antes@x.test' }),
      alvo,
    )

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${alvo}/contacts/${criado.id}`,
      headers: { cookie },
      payload: { name: 'Depois', active: false },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().name).toBe('Depois')
    // O contrato diz "omitir apaga" em cada campo. Fazer merge aqui tornaria
    // "limpar o telefone do contato" impossível.
    expect(r.json().role).toBeNull()
    expect(r.json().phone).toBeNull()
    expect(r.json().email).toBeNull()
    // Desativação LÓGICA: não há DELETE no contrato, e o contato continua legível.
    expect(r.json().active).toBe(false)
    expect((await listar('', alvo)).total).toBe(1)
  })

  it('branco vira null, não string vazia', async () => {
    const alvo = (await criarParceiro('Cliente em Branco')).id
    const criado = await incluir(
      corpo({ name: '  Espaçada  ', role: '   ', phone: '', fax: '  ', email: '' }),
      alvo,
    )
    expect(criado.name).toBe('Espaçada')
    expect(criado.role).toBeNull()
    expect(criado.phone).toBeNull()
    expect(criado.fax).toBeNull()
    expect(criado.email).toBeNull()
  })

  it('nome em branco é 400 com o campo apontado', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/partners/${parceiro}/contacts`,
      headers: { cookie },
      payload: { name: '   ', active: true },
    })
    // `''` passa por `type: string` do schema e chega ao handler — é a fatia que
    // sobra para ele recusar, e contato sem nome é linha que a tela mostra em
    // branco e ninguém sabe apagar.
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields.map((f: { path: string }) => f.path)).toContain('name')
  })
})

// --- 2. ordem e paginação ------------------------------------------------------

describe('2. a ordem é do servidor, e a listagem é a do contrato', () => {
  it('contato novo nasce no FIM da grade, sem o cliente mandar ordem', async () => {
    const alvo = (await criarParceiro('Cliente da Ordem')).id
    // Nomes em ordem alfabética INVERSA à de inclusão: se a leitura caísse no
    // desempate por nome, este caso passaria por acidente.
    await incluir(corpo({ name: 'Zulmira' }), alvo)
    await incluir(corpo({ name: 'Mauro' }), alvo)
    await incluir(corpo({ name: 'Ana' }), alvo)

    // O contrato não publica `sortOrder`: não há de onde o cliente mandá-la, e
    // um default fixo faria todo contato novo nascer empatado com o primeiro.
    const lista = await listar('', alvo)
    expect(lista.total).toBe(3)
    expect(lista.rows.map((c) => c.name)).toEqual(['Zulmira', 'Mauro', 'Ana'])
  })

  it('`sortBy` da whitelist ordena; fora dela é 400 com a lista na mensagem', async () => {
    const alvo = (await criarParceiro('Cliente do sortBy')).id
    await incluir(corpo({ name: 'Zulmira', role: 'Arquiteta' }), alvo)
    await incluir(corpo({ name: 'Ana', role: 'Compradora' }), alvo)

    expect((await listar('?sortBy=name', alvo)).rows.map((c) => c.name)).toEqual(['Ana', 'Zulmira'])
    // `role` é o nome do CONTRATO; a coluna é `relationship`. O `MapaDeCampos` é
    // onde os dois se encontram — se ele quebrar, este caso vira 400.
    expect((await listar('?sortBy=role', alvo)).rows.map((c) => c.role)).toEqual([
      'Arquiteta',
      'Compradora',
    ])

    const r = await app.inject({
      method: 'GET',
      url: `/api/partners/${alvo}/contacts?sortBy=notes`,
      headers: { cookie },
    })
    // `notes` existe na TABELA e não no contrato. Ordenar por ela é 400, e não
    // silêncio: aparar em silêncio faria a tela achar que ordenou.
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().detail).toContain('name')
  })

  it('`pageSize` acima do teto é 400, não aparado em silêncio', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/partners/${parceiro}/contacts?pageSize=500`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(400)
  })
})

// --- 3. o `partnerId` do caminho recorta ---------------------------------------

describe('3. a grade é DAQUELE parceiro', () => {
  it('contato de um não aparece na grade do outro', async () => {
    await incluir(corpo({ name: 'Só do Vizinho' }), vizinho)
    const daqui = await listar('', parceiro)
    expect(daqui.rows.map((c) => c.name)).not.toContain('Só do Vizinho')
  })

  it('`PUT` no contato de OUTRO parceiro é 404, não gravação silenciosa', async () => {
    const doVizinho = await incluir(corpo({ name: 'Alvo Errado' }), vizinho)

    // O caso que carrega risco deste arquivo: `partner_contacts` é da
    // ORGANIZAÇÃO e não tem política. Sem `AND partner_id = $1` no `UPDATE`, este
    // pedido GRAVA — e o `partnerId` do caminho, que é o que a tela usa para
    // saber de quem é a grade, vira enfeite.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${parceiro}/contacts/${doVizinho.id}`,
      headers: { cookie },
      payload: { name: 'Sequestrado', active: true },
    })
    expect(r.statusCode, r.body).toBe(404)

    const relido = await listar(`?q=${encodeURIComponent('Alvo Errado')}`, vizinho)
    expect(relido.rows[0]?.name).toBe('Alvo Errado')
  })

  it('contato que não existe é 404', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${parceiro}/contacts/${randomUUID()}`,
      headers: { cookie },
      payload: { name: 'Fantasma', active: true },
    })
    expect(r.statusCode, r.body).toBe(404)
  })
})

// --- 4. a borda ----------------------------------------------------------------

describe('4. a borda vale para o sub-recurso inteiro', () => {
  it('parceiro que esta empresa não enxerga é 404 na leitura e na escrita', async () => {
    // Ele EXISTE no grupo e não tem vínculo aqui. 404 e não 403: dizer "existe,
    // mas não é sua" abriria o cadastro da vizinha — a mesma decisão que
    // `GET /api/partners/{id}` já toma.
    const lendo = await app.inject({
      method: 'GET',
      url: `/api/partners/${semVinculo}/contacts`,
      headers: { cookie },
    })
    expect(lendo.statusCode, lendo.body).toBe(404)

    const gravando = await app.inject({
      method: 'POST',
      url: `/api/partners/${semVinculo}/contacts`,
      headers: { cookie },
      payload: corpo(),
    })
    expect(gravando.statusCode, gravando.body).toBe(404)
  })

  it('sem empresa ativa: LISTA vazia, escrita 409', async () => {
    const lendo = await app.inject({
      method: 'GET',
      url: `/api/partners/${parceiro}/contacts`,
      headers: { cookie: cookieSemEmpresa },
    })
    // O contrato não declara 409 no `GET` desta operação, só nas duas escritas.
    // O operador recém-criado, ainda sem vínculo, não é erro de cliente.
    expect(lendo.statusCode, lendo.body).toBe(200)
    expect(lendo.json()).toEqual({ rows: [], total: 0 })

    const gravando = await app.inject({
      method: 'POST',
      url: `/api/partners/${parceiro}/contacts`,
      headers: { cookie: cookieSemEmpresa },
      payload: corpo(),
    })
    expect(gravando.statusCode, gravando.body).toBe(409)
    expect(gravando.json().type).toBe('urn:cabinet:erro:sem-empresa-ativa')
  })

  it('`viewer` lê a grade e é recusado ao incluir', async () => {
    const lendo = await listar('', parceiro, cookieViewer)
    expect(lendo.total).toBeGreaterThan(0)

    const gravando = await app.inject({
      method: 'POST',
      url: `/api/partners/${parceiro}/contacts`,
      headers: { cookie: cookieViewer },
      payload: corpo({ name: 'Do Viewer' }),
    })
    // A família é `/api/partners`, `operator-sales` na matriz — e leitura não é
    // filtrada por papel, que é para isso que `viewer` existe.
    expect(gravando.statusCode, gravando.body).toBe(403)
    expect(gravando.json().type).toBe('urn:cabinet:erro:papel-insuficiente')
  })

  it('sem sessão é 401, antes de qualquer consulta', async () => {
    const r = await app.inject({ method: 'GET', url: `/api/partners/${parceiro}/contacts` })
    expect(r.statusCode, r.body).toBe(401)
  })
})
