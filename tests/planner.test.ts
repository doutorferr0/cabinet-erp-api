/**
 * `/api/projects` — o seletor do Planner e o gantt que ele abre.
 *
 * Duas operações de leitura sobre TRÊS tabelas encadeadas por empresa
 * (`projects` → `plan_phases` → `plan_items`), e é o encadeamento que faz este
 * arquivo valer: o recorte tem de valer nos três degraus. Um plano montado a
 * partir de fases visíveis com itens de outra empresa passaria em qualquer teste
 * que olhasse só o projeto.
 *
 * A resposta de `ListProjects` é **array cru**, não `{rows,total}` — é a única
 * listagem do contrato assim, porque o seletor é combo e não grade. Há caso
 * fixando isso: envolver em `{rows,total}` seria servir forma que o cliente
 * gerado não sabe ler, e o defeito apareceria como seletor vazio, não como erro.
 *
 * **Falsificado à mão:** trocando `subirBanco('nenhuma')` por `'rls-off'`, os
 * casos de recorte reprovam — o projeto da uva aparece na lista da abacaxi.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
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

type Projeto = { id: string; name: string; status: string }
type Barra = {
  id: string
  label: string
  kind: string
  startsOn: string
  endsOn: string
  progressPercent: number
}
type Faixa = { id: string; name: string; startsOn: string; endsOn: string; items: Barra[] }
type Plano = { projectId: string; phases: Faixa[] }

async function chamar(url: string, comCookie = cookie) {
  return app.inject({ method: 'GET', url, headers: { cookie: comCookie } })
}

async function listar(consulta = '', comCookie = cookie): Promise<Projeto[]> {
  const r = await chamar(`/api/projects${consulta}`, comCookie)
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Projeto[]
}

/** Um projeto da empresa pedida, semeado pelo DONO e ainda assim sob a política. */
async function projetoDeTeste(empresa: string, nome: string, status = 'active'): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      'INSERT INTO projects (tenant_id, name, status) VALUES ($1,$2,$3) RETURNING id',
      [empresa, nome, status],
    )
    return rows[0]?.id as string
  })
}

async function faseDeTeste(
  empresa: string,
  projeto: string,
  nome: string,
  de: string,
  ate: string,
  sort: number,
): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO plan_phases (tenant_id, project_id, name, starts_on, ends_on, sort)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [empresa, projeto, nome, de, ate, sort],
    )
    return rows[0]?.id as string
  })
}

async function barraDeTeste(
  empresa: string,
  fase: string,
  rotulo: string,
  kind: string,
  de: string,
  ate: string,
  progresso = 0,
  sort = 0,
): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO plan_items (tenant_id, phase_id, label, kind, starts_on, ends_on,
                               progress_percent, sort)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [empresa, fase, rotulo, kind, de, ate, progresso, sort],
    )
    return rows[0]?.id as string
  })
}

// --- 1. o seletor -------------------------------------------------------------

describe('1. `GET /api/projects` — o seletor, e a forma que ele devolve', () => {
  it('devolve ARRAY CRU, não `{rows,total}`', async () => {
    // A única listagem do contrato assim. O caso existe porque a fronteira de
    // `src/core/listagem/` é o padrão da casa, e envolver esta resposta nela
    // seria o erro natural de quem copia o módulo do lado — com o defeito
    // aparecendo como seletor vazio na tela, não como erro no servidor.
    await trocarPara(banco.cenario.abacaxi)
    await projetoDeTeste(banco.cenario.abacaxi, 'Obra da Praia')

    const r = await chamar('/api/projects')
    expect(r.statusCode, r.body).toBe(200)
    const corpo = r.json()
    expect(Array.isArray(corpo), `veio ${JSON.stringify(corpo).slice(0, 80)}`).toBe(true)
  })

  it('o projeto da outra empresa não aparece aqui', async () => {
    const naAbacaxi = await projetoDeTeste(banco.cenario.abacaxi, 'Só da Abacaxi')
    const naUva = await projetoDeTeste(banco.cenario.uva, 'Só da Uva')

    await trocarPara(banco.cenario.abacaxi)
    const vistosLa = (await listar()).map((p) => p.id)
    expect(vistosLa).toContain(naAbacaxi)
    expect(vistosLa).not.toContain(naUva)

    await trocarPara(banco.cenario.uva)
    const vistosCa = (await listar()).map((p) => p.id)
    expect(vistosCa).toContain(naUva)
    expect(vistosCa).not.toContain(naAbacaxi)
  })

  it('`status` filtra por lista separada por vírgula, como o toggle manda', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const emAndamento = await projetoDeTeste(banco.cenario.abacaxi, 'Em Andamento', 'active')
    const proposto = await projetoDeTeste(banco.cenario.abacaxi, 'Proposto', 'proposed')
    const fechado = await projetoDeTeste(banco.cenario.abacaxi, 'Fechado', 'closed')

    const abertos = (await listar('?status=active,proposed')).map((p) => p.id)
    expect(abertos).toEqual(expect.arrayContaining([emAndamento, proposto]))
    expect(abertos).not.toContain(fechado)

    const fechados = (await listar('?status=closed')).map((p) => p.id)
    expect(fechados).toContain(fechado)
    expect(fechados).not.toContain(emAndamento)

    // Ausente = todos, como o contrato descreve.
    const todos = (await listar()).map((p) => p.id)
    expect(todos).toEqual(expect.arrayContaining([emAndamento, proposto, fechado]))
  })

  it('`status` fora do conjunto é 400, nunca filtro ignorado', async () => {
    // Ignorar faria a aba "Em andamento" mostrar também os fechados, com a tela
    // exibindo a condição que ninguém aplicou.
    await trocarPara(banco.cenario.abacaxi)
    for (const valor of ['arquivado', 'active,arquivado', 'ACTIVE']) {
      const r = await chamar(`/api/projects?status=${encodeURIComponent(valor)}`)
      expect(r.statusCode, `status=${valor}`).toBe(400)
      expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:filtro-invalido' })
      // A mensagem carrega os aceitos: recusar sem dizer o que vale faz quem
      // chamou adivinhar.
      expect(r.json().detail).toContain('proposed')
    }
  })

  it('`status` inválido é 400 mesmo SEM empresa ativa', async () => {
    // O pedido errado não pode responder 400 numa sessão e 200 vazio na outra —
    // seria um defeito que só aparece para quem já escolheu empresa.
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await chamar('/api/projects?status=arquivado', semEmpresa)
    expect(r.statusCode, r.body).toBe(400)
  })

  it('sem empresa ativa a leitura é `[]`, não erro e não `{rows:[],total:0}`', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    expect(await listar('', semEmpresa)).toEqual([])
  })

  it('sem cookie é 401, antes de qualquer consulta', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(r.statusCode).toBe(401)
  })
})

// --- 2. o gantt ---------------------------------------------------------------

describe('2. `GET /api/projects/{projectId}/plan` — a grade inteira de uma vez', () => {
  it('devolve fases na ordem, com as barras dentro de cada uma', async () => {
    const { abacaxi } = banco.cenario
    await trocarPara(abacaxi)
    const projeto = await projetoDeTeste(abacaxi, 'Cozinha Completa')
    // `sort` invertido em relação à criação de propósito: é ele que manda, não a
    // ordem física de inserção.
    const montagem = await faseDeTeste(abacaxi, projeto, 'Montagem', '2026-04-01', '2026-04-30', 2)
    const projetoFase = await faseDeTeste(
      abacaxi,
      projeto,
      'Projeto',
      '2026-03-01',
      '2026-03-20',
      1,
    )
    await barraDeTeste(abacaxi, projetoFase, 'Medição', 'task', '2026-03-01', '2026-03-05', 100)
    await barraDeTeste(abacaxi, projetoFase, 'Desenho', 'task', '2026-03-06', '2026-03-20', 40, 1)
    await barraDeTeste(abacaxi, montagem, 'Entrega', 'delivery', '2026-04-28', '2026-04-30', 0)

    const r = await chamar(`/api/projects/${projeto}/plan`)
    expect(r.statusCode, r.body).toBe(200)
    const plano = r.json() as Plano

    expect(plano.projectId).toBe(projeto)
    expect(plano.phases.map((f) => f.name)).toEqual(['Projeto', 'Montagem'])
    expect(plano.phases[0]?.items.map((i) => i.label)).toEqual(['Medição', 'Desenho'])
    expect(plano.phases[1]?.items.map((i) => i.label)).toEqual(['Entrega'])
    expect(plano.phases[1]?.items[0]?.kind).toBe('delivery')
    expect(plano.phases[0]?.items[1]?.progressPercent).toBe(40)
  })

  it('as datas saem como `YYYY-MM-DD`, sem hora e sem fuso', async () => {
    // `format: date` do contrato. Deixar o driver converter `date` para `Date`
    // faria o serializador devolver instante com fuso, e a barra andaria um dia
    // para quem abrisse a tela do outro lado do meridiano.
    const { abacaxi } = banco.cenario
    await trocarPara(abacaxi)
    const projeto = await projetoDeTeste(abacaxi, 'Datas Limpas')
    const fase = await faseDeTeste(abacaxi, projeto, 'Única', '2026-01-01', '2026-01-31', 1)
    await barraDeTeste(abacaxi, fase, 'Barra', 'order', '2026-01-05', '2026-01-09')

    const plano = (await chamar(`/api/projects/${projeto}/plan`)).json() as Plano
    expect(plano.phases[0]?.startsOn).toBe('2026-01-01')
    expect(plano.phases[0]?.endsOn).toBe('2026-01-31')
    expect(plano.phases[0]?.items[0]?.startsOn).toBe('2026-01-05')
    expect(plano.phases[0]?.items[0]?.endsOn).toBe('2026-01-09')
  })

  it('fase sem barra devolve `items: []`, nunca campo omitido', async () => {
    // Omitir faria a tela distinguir "sem itens" de "não sei" sem ter como.
    const { abacaxi } = banco.cenario
    await trocarPara(abacaxi)
    const projeto = await projetoDeTeste(abacaxi, 'Fase Vazia')
    await faseDeTeste(abacaxi, projeto, 'Nada Ainda', '2026-02-01', '2026-02-10', 1)

    const plano = (await chamar(`/api/projects/${projeto}/plan`)).json() as Plano
    expect(plano.phases).toHaveLength(1)
    expect(plano.phases[0]?.items).toEqual([])
  })

  it('projeto sem fase é plano vazio — e é 200, porque o projeto existe', async () => {
    const { abacaxi } = banco.cenario
    await trocarPara(abacaxi)
    const projeto = await projetoDeTeste(abacaxi, 'Recém-criado')
    const r = await chamar(`/api/projects/${projeto}/plan`)
    expect(r.statusCode).toBe(200)
    expect((r.json() as Plano).phases).toEqual([])
  })

  it('id que não existe é 404 — plano em branco esconderia o engano', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await chamar(`/api/projects/${randomUUID()}/plan`)
    expect(r.statusCode).toBe(404)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:nao-encontrado' })
  })

  it('o plano da OUTRA empresa é 404, e não um gantt alheio', async () => {
    // O caso que importa: o id existe no banco, e a política some com ele antes
    // de a consulta chegar. Se um dia isto virar 200, o Planner de uma empresa
    // passa a desenhar a obra da outra.
    const daUva = await projetoDeTeste(banco.cenario.uva, 'Obra da Uva Secreta')
    const fase = await faseDeTeste(
      banco.cenario.uva,
      daUva,
      'Sigilosa',
      '2026-05-01',
      '2026-05-10',
      1,
    )
    await barraDeTeste(banco.cenario.uva, fase, 'Barra da Uva', 'task', '2026-05-01', '2026-05-02')

    await trocarPara(banco.cenario.abacaxi)
    const r = await chamar(`/api/projects/${daUva}/plan`)
    expect(r.statusCode, r.body).toBe(404)
  })

  it('sem empresa ativa o DETALHE é 409 — diferente da lista, que é `[]`', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await chamar(`/api/projects/${randomUUID()}/plan`, semEmpresa)
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('mustChangePassword bloqueia com 403, nunca 401', async () => {
    const trava = await entrar(pessoas.trocaSenha.email)
    const r = await chamar('/api/projects', trava)
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:senha-precisa-trocar' })
  })
})
