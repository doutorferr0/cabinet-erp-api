/**
 * `GET /api/employees` — a lista que MUDA quando a empresa ativa muda.
 *
 * É o contraste com o catálogo, e por isso vale um arquivo: produto é da
 * organização e as empresas do grupo veem o mesmo; colaborador é vínculo, mora em
 * `employee_company` sob RLS + FORCE, e quem não trabalha aqui não aparece aqui.
 * A mesma pessoa, o mesmo cadastro, duas listas diferentes.
 *
 * **Falsificado à mão:** trocando `subirBanco('nenhuma')` por `'rls-off'`, os dois
 * casos de recorte reprovam — a lista da uva passa a mostrar quem só tem vínculo
 * com a abacaxi. Este arquivo não entra na `pnpm test:prova-negativa` de
 * propósito: aquele job roda `isolamento.test.ts` e mede a política, não a borda.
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

type Colaborador = {
  id: string
  name: string
  active: boolean
  sector: string | null
  jobTitle: string | null
}

type Pagina = { rows: Colaborador[]; total: number }

async function listar(consulta = '', comCookie = cookie): Promise<Pagina> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/employees${consulta}`,
    headers: { cookie: comCookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Pagina
}

/**
 * Uma pessoa nova, vinculada só à empresa pedida. Cada caso cria a sua: os casos
 * compartilham banco, e mexer no vínculo de alguém do seed faria um caso decidir
 * o resultado do outro.
 */
async function criarColaborador(empresa: string, nome: string): Promise<string> {
  const sufixo = randomUUID().slice(0, 8)
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO employees (email, name, password_hash)
     VALUES ($1, $2, 'nao-e-hash-de-verdade') RETURNING id`,
    [`${sufixo}@cabinet.test`, nome],
  )
  const id = rows[0]?.id as string
  await comEmpresa(banco.dono, empresa, async (cliente) => {
    await cliente.query(
      `INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1,$2,'operator-full')`,
      [empresa, id],
    )
  })
  return id
}

// --- 1. o vínculo é o recorte -------------------------------------------------

describe('1. a lista é da EMPRESA ATIVA, não do grupo', () => {
  it('quem só tem vínculo com a outra empresa não aparece aqui', async () => {
    const soNaAbacaxi = await criarColaborador(banco.cenario.abacaxi, 'Só Abacaxi')
    const soNaUva = await criarColaborador(banco.cenario.uva, 'Só Uva')

    await trocarPara(banco.cenario.abacaxi)
    const naAbacaxi = (await listar()).rows.map((l) => l.id)
    expect(naAbacaxi).toContain(soNaAbacaxi)
    expect(naAbacaxi).not.toContain(soNaUva)

    await trocarPara(banco.cenario.uva)
    const naUva = (await listar()).rows.map((l) => l.id)
    expect(naUva).toContain(soNaUva)
    expect(naUva).not.toContain(soNaAbacaxi)
  })

  it('o operador das DUAS empresas aparece nas duas — o cadastro é um só', async () => {
    // O contraste com o caso acima: a pessoa não é duplicada por empresa. O que
    // é plural é o vínculo, e é ele que decide a visibilidade.
    await trocarPara(banco.cenario.abacaxi)
    const naAbacaxi = await listar()
    await trocarPara(banco.cenario.uva)
    const naUva = await listar()

    for (const pagina of [naAbacaxi, naUva]) {
      expect(pagina.rows.map((l) => l.id)).toContain(pessoas.operador.id)
      expect(pagina.rows.filter((l) => l.id === pessoas.operador.id)).toHaveLength(1)
    }
  })

  it('`total` conta o que a empresa ativa enxerga', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const pagina = await listar('?pageSize=100')
    expect(pagina.total).toBe(pagina.rows.length)
  })

  it('sem empresa ativa a leitura é lista VAZIA, não erro', async () => {
    // Semântica do contrato — e aqui também mecânica: sem empresa não há
    // vínculo, e é do vínculo que a lista parte. `ListEmployees` nem declara 409.
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    expect(await listar('', semEmpresa)).toEqual({ rows: [], total: 0 })
  })
})

// --- 2. ativo é a conjunção dos dois níveis -----------------------------------

describe('2. `active` responde pelos DOIS níveis', () => {
  it('vínculo desligado numa empresa não desliga na outra', async () => {
    const pessoa = await criarColaborador(banco.cenario.abacaxi, 'Nos Dois Lugares')
    await comEmpresa(banco.dono, banco.cenario.uva, async (cliente) => {
      await cliente.query(
        `INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1,$2,'viewer')`,
        [banco.cenario.uva, pessoa],
      )
    })
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query(
        'UPDATE employee_company SET active = false WHERE tenant_id = $1 AND employee_id = $2',
        [banco.cenario.abacaxi, pessoa],
      )
    })

    await trocarPara(banco.cenario.abacaxi)
    expect((await listar('?pageSize=100')).rows.find((l) => l.id === pessoa)?.active).toBe(false)

    await trocarPara(banco.cenario.uva)
    expect((await listar('?pageSize=100')).rows.find((l) => l.id === pessoa)?.active).toBe(true)
  })

  it('quem saiu da ORGANIZAÇÃO fica inativo nas duas, com o vínculo ligado', async () => {
    // O caso que justifica o `AND`. Só o vínculo diria "ativo" para alguém que
    // não está mais na organização — e a tela o ofereceria como Consultor(a).
    const pessoa = await criarColaborador(banco.cenario.abacaxi, 'Saiu do Grupo')
    await comEmpresa(banco.dono, banco.cenario.uva, async (cliente) => {
      await cliente.query(
        `INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1,$2,'viewer')`,
        [banco.cenario.uva, pessoa],
      )
    })
    await banco.dono.query('UPDATE employees SET active = false WHERE id = $1', [pessoa])

    for (const empresa of [banco.cenario.abacaxi, banco.cenario.uva]) {
      await trocarPara(empresa)
      const linha = (await listar('?pageSize=100')).rows.find((l) => l.id === pessoa)
      expect(linha, `empresa ${empresa}`).toBeDefined()
      expect(linha?.active).toBe(false)
    }
  })
})

// --- 3. o que o contrato declara, e o que ele não declara ---------------------

describe('3. a fronteira da listagem', () => {
  it('`q` procura no nome, ignorando caixa e acento', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const pessoa = await criarColaborador(banco.cenario.abacaxi, 'Antônio Vendedor')

    const achou = await listar('?q=antonio')
    expect(achou.rows.map((l) => l.id)).toContain(pessoa)
  })

  it('`%` digitado é texto procurado, não curinga', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const pagina = await listar('?q=%25')
    expect(pagina.rows).toHaveLength(0)
    expect(pagina.total).toBe(0)
  })

  it('sortBy fora da whitelist é 400 — inclusive `sector`, que o DTO tem e o banco não', async () => {
    // `sector` está no `EmployeeDto` e NÃO existe como coluna. 400 com a
    // whitelist na mensagem é o defeito visível; publicá-lo seria erro de SQL.
    for (const campo of ['sector', 'jobTitle', 'email']) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/employees?sortBy=${campo}`,
        headers: { cookie },
      })
      expect(r.statusCode, campo).toBe(400)
      expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
      expect(r.json().detail).toContain('name')
    }
  })

  it('ordena por name e por active, que é o que a whitelist publica', async () => {
    // A asserção é `sortDesc` invertendo a MESMA lista, e não a comparação com
    // um `sort` de JavaScript: a ordem sai do collation do Postgres, e comparar
    // com `localeCompare` faria o teste medir a biblioteca de quem roda em vez
    // do que o servidor devolveu — vermelho por locale de container.
    await trocarPara(banco.cenario.abacaxi)
    const subindo = (await listar('?sortBy=name&pageSize=100')).rows.map((l) => l.name)
    const descendo = (await listar('?sortBy=name&sortDesc=true&pageSize=100')).rows.map(
      (l) => l.name,
    )
    expect(subindo.length).toBeGreaterThan(1)
    expect(descendo).toEqual([...subindo].reverse())

    const porAtivo = await listar('?sortBy=active&sortDesc=true&pageSize=100')
    expect(porAtivo.rows[0]?.active).toBe(true)
  })

  it('pageSize acima do teto é 400, não aparado em silêncio', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/employees?pageSize=500',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:paginacao-invalida' })
  })

  it('`filters` é 400: esta operação NÃO o publica no contrato', async () => {
    // `/api/partners` e `/api/products` declaram `filters`; este caminho declara
    // só q/sortBy/sortDesc/page/pageSize. Servir o que o contrato não descreve é
    // criar fronteira que o front não conhece; ignorar seria pior — a lista
    // voltaria inteira com a tela exibindo a condição.
    const r = await app.inject({
      method: 'GET',
      url: `/api/employees?filters=${encodeURIComponent('[{"id":"name","value":"x","operator":"iLike"}]')}`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:filtro-invalido' })
  })

  it('`sector` e `jobTitle` vêm null — o contrato os tem, o banco ainda não', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const pagina = await listar('?pageSize=100')
    expect(pagina.rows.length).toBeGreaterThan(0)
    for (const linha of pagina.rows) {
      expect(linha.sector).toBeNull()
      expect(linha.jobTitle).toBeNull()
    }
  })

  it('sem cookie é 401, antes de qualquer consulta', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/employees' })
    expect(r.statusCode).toBe(401)
    expect(r.json()).toMatchObject({ status: 401 })
  })

  it('mustChangePassword bloqueia com 403, nunca 401', async () => {
    const trava = await entrar(pessoas.trocaSenha.email)
    const r = await app.inject({ method: 'GET', url: '/api/employees', headers: { cookie: trava } })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:senha-precisa-trocar' })
  })
})
