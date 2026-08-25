/**
 * `/api/employees` — a lista e a ficha que MUDAM quando a empresa ativa muda.
 *
 * É o contraste com o catálogo, e por isso vale um arquivo: produto é da
 * organização e as empresas do grupo veem o mesmo; colaborador é vínculo, mora em
 * `employee_company` sob RLS + FORCE, e quem não trabalha aqui não aparece aqui.
 * A mesma pessoa, o mesmo cadastro, duas listas diferentes.
 *
 * As seis operações do contrato, nos sete blocos abaixo. **O caso que carrega a
 * modelagem inteira é o 6.2:** gravar a ficha na abacaxi não pode mexer no cargo
 * que a pessoa tem na uva. Se ele passar a falhar, alguém colapsou os dois níveis
 * de volta num só — e o defeito apareceria em produção como "mudaram meu cargo"
 * na empresa que ninguém editou.
 *
 * **Falsificado à mão:** trocando `subirBanco('nenhuma')` por `'rls-off'`, os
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
import { type Banco, type Pessoas, semearPessoas, subirBanco, vincular } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string
/** O papel que `vinculo()` atribui por padrão, resolvido uma vez só. */
let papelPadrao: { id: string; name: string }

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  papelPadrao = await papelPorSlug('operator-full')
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
    await vincular(cliente, empresa, id, 'operator-full')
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
      await vincular(cliente, banco.cenario.uva, pessoa, 'viewer')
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
      await vincular(cliente, banco.cenario.uva, pessoa, 'viewer')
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

  it('sortBy fora da whitelist é 400 — `email` está no banco e não no DTO', async () => {
    // `email` é coluna de `employees` e NÃO viaja no `EmployeeDto`: ordenar por
    // ele mudaria a lista por um critério que a tela não mostra. Fora da
    // whitelist é 400 com os aceitos na mensagem, nunca ordenação ignorada.
    for (const campo of ['email', 'document', 'role']) {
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

  it('`sector` e `jobTitle` ORDENAM desde a 0014 — antes eram 400 por falta de coluna', async () => {
    // O caso que muda de resposta com a migração. Enquanto não havia coluna, o
    // clique no cabeçalho de Setor tinha de ser 400 (a alternativa era erro de
    // SQL); agora é ordenação de verdade, sobre `catalog_lookups`.
    for (const campo of ['sector', 'jobTitle']) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/employees?sortBy=${campo}&pageSize=100`,
        headers: { cookie },
      })
      expect(r.statusCode, campo).toBe(200)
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

  it('vínculo sem cargo nem setor devolve os dois `null` — ausência é estado, não falta', async () => {
    // `criarColaborador` vincula sem preencher cargo/setor, que é o caminho de
    // quem foi cadastrado antes de a ficha existir. `null` é a resposta honesta;
    // o contrato o reserva para "não informado".
    await trocarPara(banco.cenario.abacaxi)
    const pessoa = await criarColaborador(banco.cenario.abacaxi, 'Sem Cargo Nenhum')
    const linha = (await listar('?pageSize=100')).rows.find((l) => l.id === pessoa)
    expect(linha?.sector).toBeNull()
    expect(linha?.jobTitle).toBeNull()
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

// --- a ficha: as cinco operações do cadastro de colaborador -------------------

type Ficha = {
  id: string
  name: string
  document: string | null
  email: string
  phone: string | null
  photoUrl: string | null
  active: boolean
  roleId: string | null
  roleName: string | null
  sectorId: string | null
  sector: string | null
  jobTitleId: string | null
  jobTitle: string | null
  hiredAt: string | null
  dismissedAt: string | null
  customerFacing: boolean | null
  linkActive: boolean | null
}

async function papelPorSlug(slug: string): Promise<{ id: string; name: string }> {
  const { rows } = await banco.dono.query<{ id: string; name: string }>(
    'SELECT id, name FROM org_roles WHERE slug = $1',
    [slug],
  )
  const papel = rows[0]
  if (!papel) throw new Error(`papel ${slug} não encontrado no cenário`)
  return papel
}

async function criarPapelInativo(): Promise<{ id: string; name: string }> {
  const sufixo = randomUUID().slice(0, 8)
  const { rows } = await banco.dono.query<{ id: string; name: string }>(
    `INSERT INTO org_roles (slug, name, description, kind, active)
     VALUES ($1, $2, 'Papel inativo para provar atribuição.', 'custom', false)
     RETURNING id, name`,
    [`inativo-${sufixo}`, `Inativo ${sufixo}`],
  )
  const papel = rows[0]
  if (!papel) throw new Error('papel inativo não foi criado')
  return papel
}

async function criarPapelCustomizadoAtivo(): Promise<{ id: string; name: string; slug: string }> {
  const sufixo = randomUUID().slice(0, 8)
  const { rows } = await banco.dono.query<{ id: string; name: string; slug: string }>(
    `INSERT INTO org_roles (slug, name, description, kind, active)
     VALUES ($1, $2, 'Papel customizado para provar a entrada do vínculo.', 'custom', true)
     RETURNING id, name, slug`,
    [`custom-${sufixo}`, `Custom ${sufixo}`],
  )
  const papel = rows[0]
  if (!papel) throw new Error('papel customizado ativo não foi criado')
  return papel
}

/**
 * Lookup do GRUPO — `catalog_lookups` é global, sem `tenant_id` e sem RLS, então
 * é semeado pelo dono fora de `comEmpresa`. Se um dia ganhar `tenant_id`, este
 * INSERT quebra na hora, que é o aviso certo.
 */
async function criarLookup(kind: string, nome: string): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    'INSERT INTO catalog_lookups (kind, code, name) VALUES ($1,$2,$3) RETURNING id',
    [kind, `${kind}-${randomUUID().slice(0, 8)}`, nome],
  )
  return rows[0]?.id as string
}

function emailNovo(): string {
  return `ficha-${randomUUID().slice(0, 8)}@cabinet.test`
}

/** O corpo mínimo que `EmployeeWriteRequest` exige — os cinco campos requeridos. */
function cadastro(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Pessoa da Ficha',
    document: null,
    email: emailNovo(),
    phone: null,
    active: true,
    ...extra,
  }
}

/**
 * O corpo mínimo de `EmployeeLinkRequest`.
 *
 * `roleId` e não `role`: o slug legado saiu do contrato na fase 3 da api#84, e o
 * papel do vínculo é sempre um `org_roles.id`. O padrão continua sendo a Operação
 * completa, o mesmo papel que estes casos usavam quando ele era texto.
 */
function vinculo(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { roleId: papelPadrao.id, active: true, ...extra }
}

/** O mesmo corpo, com o papel escolhido pelo slug — que só o TESTE conhece. */
async function vinculoComPapel(
  slug: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return vinculo({ roleId: (await papelPorSlug(slug)).id, ...extra })
}

async function chamar(
  method: 'POST' | 'PUT' | 'GET',
  url: string,
  payload?: unknown,
  comCookie = cookie,
) {
  return app.inject({ method, url, headers: { cookie: comCookie }, payload: payload as never })
}

/** Cria pela ROTA (não pelo seed) e devolve a ficha — é o caminho que a tela usa. */
async function criarPelaRota(extra: Record<string, unknown> = {}): Promise<Ficha> {
  const r = await chamar('POST', '/api/employees', cadastro(extra))
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Ficha
}

// --- 4. CreateEmployee --------------------------------------------------------

describe('4. `POST /api/employees` — a pessoa e o vínculo, no mesmo passo', () => {
  it('cria na ORGANIZAÇÃO e vincula à empresa ATIVA, com o menor privilégio', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const ficha = await criarPelaRota({ name: 'Nasce Vinculada', document: '12345678901' })
    const viewer = await papelPorSlug('viewer')

    expect(ficha.active).toBe(true)
    expect(ficha.document).toBe('12345678901')
    // O `EmployeeWriteRequest` não tem `role` e a coluna é NOT NULL: alguém tem
    // de escolher, e a escolha é `viewer`. Herdar `operator-full` daria escrita a
    // quem só foi cadastrado, e ninguém revisa a permissão que já veio por padrão.
    expect(ficha).toMatchObject({ roleId: viewer.id, roleName: viewer.name })
    expect(ficha.linkActive).toBe(true)
    expect(ficha.customerFacing).toBe(false)
  })

  /**
   * O papel inicial é um template de FÁBRICA, e o contrato diz que `template` é
   * marca de origem, não proteção — o admin pode desativar o Visualizador pela
   * tela de papéis, sem nada avisar que isso desliga o cadastro de colaborador.
   *
   * Antes da revisão do #135 isso saía como 500 `Erro interno`, e quem cadastra
   * ia caçar defeito de servidor. 409 é o código que este contrato reserva para
   * "o pedido está bem formado, falta uma escolha" — e a escolha é reativar o
   * papel. Está entre os status declarados de `CreateEmployee`.
   */
  it('recusa com 409, e não 500, quando o papel inicial está desativado', async () => {
    await trocarPara(banco.cenario.abacaxi)
    await banco.dono.query(`UPDATE org_roles SET active = false WHERE slug = 'viewer'`)
    try {
      const r = await chamar('POST', '/api/employees', cadastro({ name: 'Nasce Sem Papel' }))
      expect(r.statusCode, r.body).toBe(409)
      expect(r.json()).toMatchObject({ status: 409, type: 'about:blank' })
    } finally {
      // Os casos deste arquivo compartilham banco: deixar o papel desligado
      // reprovaria os de baixo por um motivo que não é o deles.
      await banco.dono.query(`UPDATE org_roles SET active = true WHERE slug = 'viewer'`)
    }
  })

  it('o vínculo é da empresa ATIVA e de mais nenhuma', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const ficha = await criarPelaRota({ name: 'Só na Abacaxi por Rota' })

    expect((await listar('?pageSize=100')).rows.map((l) => l.id)).toContain(ficha.id)
    await trocarPara(banco.cenario.uva)
    expect((await listar('?pageSize=100')).rows.map((l) => l.id)).not.toContain(ficha.id)
  })

  it('e-mail repetido é 409, e a caixa não muda a resposta', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const ficha = await criarPelaRota()

    // `uq_employees_email_lower` é índice FUNCIONAL: `Joao@x` e `joao@x` são a
    // mesma credencial. Perguntar antes é o que faz isso virar 409 com frase em
    // vez do 500 da violação de índice.
    const r = await chamar('POST', '/api/employees', cadastro({ email: ficha.email.toUpperCase() }))
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:email-ja-cadastrado', status: 409 })
  })

  it('nome vazio, e-mail torto e CPF curto são 400 com `fields[]` no campo certo', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await chamar(
      'POST',
      '/api/employees',
      cadastro({ name: '   ', email: 'nao-e-email', document: '123' }),
    )
    expect(r.statusCode, r.body).toBe(400)
    const corpo = r.json()
    expect(corpo.type).toBe('urn:cabinet:erro:campos-invalidos')
    // `fields[]` é o que leva o erro ao CONTROLE do formulário; frase solta no
    // topo faria o operador procurar qual dos ~10 campos está errado.
    expect(corpo.fields.map((f: { path: string }) => f.path).sort()).toEqual([
      'document',
      'email',
      'name',
    ])
  })

  it('nasce SEM poder entrar — o cadastro não inventa senha', async () => {
    // O contrato não tem campo de senha e a coluna é NOT NULL. O sentinela
    // gravado não é hash argon2 válido, então nenhuma senha o satisfaz. A
    // consequência é declarada: cadastrar não é dar acesso.
    await trocarPara(banco.cenario.abacaxi)
    const ficha = await criarPelaRota()
    for (const tentativa of ['', '!', 'senha-de-teste-123']) {
      const r = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: ficha.email, password: tentativa },
      })
      expect(r.statusCode, `senha "${tentativa}"`).toBe(401)
    }
  })

  it('sem empresa ativa a ESCRITA é 409, e a borda para antes do handler', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await chamar('POST', '/api/employees', cadastro(), semEmpresa)
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })
})

// --- 5. GetEmployee -----------------------------------------------------------

describe('5. `GET /api/employees/{id}` — a ficha, com o vínculo da empresa ativa', () => {
  it('devolve os dois níveis, e `active` separado de `linkActive`', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Ficha Completa', phone: '4899990000' })

    const r = await chamar('GET', `/api/employees/${criada.id}`)
    expect(r.statusCode, r.body).toBe(200)
    const ficha = r.json() as Ficha
    expect(ficha).toMatchObject({ name: 'Ficha Completa', phone: '4899990000', active: true })
    // Duas perguntas diferentes, e por isso dois campos: sair de uma empresa não
    // é sair do grupo. O `EmployeeDto` da listagem colapsa os dois num `AND`
    // porque tem um campo só; aqui a tela mostra os dois.
    expect(ficha.linkActive).toBe(true)
  })

  it('quem existe no grupo e não trabalha aqui é 200 com o vínculo em `null`', async () => {
    // **A divergência deliberada em relação a `/api/partners/{id}`**, que responde
    // 404 no mesmo caso. Lá confirmar a existência abriria o parceiro da vizinha;
    // aqui a pessoa é da ORGANIZAÇÃO e o `EmployeeDetailDto` manda por escrito —
    // é o que permite a tela de "vincular quem já trabalha no grupo" existir.
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Existe e Não Trabalha Aqui' })

    await trocarPara(banco.cenario.uva)
    const r = await chamar('GET', `/api/employees/${criada.id}`)
    expect(r.statusCode, r.body).toBe(200)
    const ficha = r.json() as Ficha
    expect(ficha.id).toBe(criada.id)
    expect(ficha.active).toBe(true)
    for (const campo of [
      ficha.roleId,
      ficha.roleName,
      ficha.sectorId,
      ficha.sector,
      ficha.jobTitleId,
      ficha.jobTitle,
      ficha.hiredAt,
      ficha.dismissedAt,
      ficha.customerFacing,
      ficha.linkActive,
    ]) {
      expect(campo).toBeNull()
    }
  })

  it('id que não existe na organização é 404', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await chamar('GET', `/api/employees/${randomUUID()}`)
    expect(r.statusCode).toBe(404)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:nao-encontrado' })
  })

  it('sem empresa ativa o DETALHE é 409 — diferente da lista, que é vazia', async () => {
    // A regra da borda: leitura de LISTA sem empresa é `{rows:[],total:0}`;
    // detalhe por id é 409. O contrato de `GetEmployee` não declara o 409, e
    // ainda assim é o certo — omitir um código de erro não é proibi-lo, e a
    // alternativa (200 com tudo `null`) mentiria: diria "não trabalha aqui"
    // quando a verdade é "ninguém escolheu empresa".
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await chamar('GET', `/api/employees/${pessoas.operador.id}`, undefined, semEmpresa)
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })
})

// --- 6. UpdateEmployee --------------------------------------------------------

describe('6. `PUT /api/employees/{id}` — substitui a ORGANIZAÇÃO, não o vínculo', () => {
  it('substitui o registro inteiro: campo omitido é campo apagado', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ document: '98765432100', phone: '4830000000' })

    const r = await chamar('PUT', `/api/employees/${criada.id}`, {
      name: 'Nome Trocado',
      document: null,
      email: criada.email,
      phone: null,
      active: true,
    })
    expect(r.statusCode, r.body).toBe(200)
    const ficha = r.json() as Ficha
    expect(ficha.name).toBe('Nome Trocado')
    // `PUT` substitui, não faz merge: o front devolve como veio o que a tela não
    // mostra, e fazer merge aqui tornaria "limpar o telefone" impossível.
    expect(ficha.document).toBeNull()
    expect(ficha.phone).toBeNull()
  })

  it('NÃO toca no cargo da outra empresa — é o motivo de as escritas serem duas', async () => {
    // A decisão do user (2026-08-18) posta à prova: a mesma pessoa é uma coisa
    // na abacaxi e outra na uva. Se cargo morasse em `employees`, gravar a ficha
    // aqui reescreveria em silêncio o cargo de lá, e ninguém procuraria o defeito
    // na empresa que não foi editada.
    const cargoUva = await criarLookup('CARGO', 'Gerente da Uva')
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Dois Cargos' })

    await trocarPara(banco.cenario.uva)
    expect(
      (await chamar('POST', `/api/employees/${criada.id}/link`, vinculo({ jobTitleId: cargoUva })))
        .statusCode,
    ).toBe(201)

    await trocarPara(banco.cenario.abacaxi)
    await chamar('PUT', `/api/employees/${criada.id}`, {
      name: 'Dois Cargos Renomeada',
      document: null,
      email: criada.email,
      phone: null,
      active: true,
    })

    await trocarPara(banco.cenario.uva)
    const naUva = (await chamar('GET', `/api/employees/${criada.id}`)).json() as Ficha
    const operacaoCompleta = await papelPorSlug('operator-full')
    expect(naUva.name).toBe('Dois Cargos Renomeada')
    expect(naUva.jobTitle).toBe('Gerente da Uva')
    expect(naUva).toMatchObject({
      roleId: operacaoCompleta.id,
      roleName: operacaoCompleta.name,
    })
  })

  it('e-mail de OUTRA pessoa é 409; o próprio e-mail passa', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const um = await criarPelaRota()
    const outro = await criarPelaRota()

    const conflito = await chamar('PUT', `/api/employees/${outro.id}`, {
      name: outro.name,
      document: null,
      email: um.email,
      phone: null,
      active: true,
    })
    expect(conflito.statusCode, conflito.body).toBe(409)
    expect(conflito.json()).toMatchObject({ type: 'urn:cabinet:erro:email-ja-cadastrado' })

    // O próprio e-mail não pode conflitar consigo mesmo — senão gravar a ficha
    // sem mexer no e-mail seria impossível.
    const mesmo = await chamar('PUT', `/api/employees/${outro.id}`, {
      name: 'Mesmo E-mail',
      document: null,
      email: outro.email,
      phone: null,
      active: true,
    })
    expect(mesmo.statusCode, mesmo.body).toBe(200)
  })

  it('id inexistente é 404, antes de qualquer escrita', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await chamar('PUT', `/api/employees/${randomUUID()}`, cadastro())
    expect(r.statusCode).toBe(404)
  })
})

// --- 7. LinkEmployee / UpdateEmployeeLink ------------------------------------

describe('7. `/link` — o que é da empresa e de mais ninguém', () => {
  it('aceita `roleId` e devolve a identidade e o nome do papel, nunca o slug legado', async () => {
    const vendedor = await papelPorSlug('operator-sales')
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Papel por Identidade' })

    const r = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ roleId: vendedor.id }),
    )

    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ roleId: vendedor.id, roleName: vendedor.name })
  })

  it('sem `roleId` é 400 no campo `roleId`', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Sem Papel no Corpo' })

    const r = await chamar('PUT', `/api/employees/${criada.id}/link`, { active: true })

    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({
      type: 'urn:cabinet:erro:campos-invalidos',
      fields: [{ path: 'roleId' }],
    })
  })

  it.each([
    ['inexistente', async () => randomUUID()],
    ['inativo', async () => (await criarPapelInativo()).id],
  ])('`roleId` %s é 400 `papel-invalido`', async (_caso, roleId) => {
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: `Papel ${_caso}` })

    const r = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ roleId: await roleId() }),
    )

    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:papel-invalido' })
  })

  /**
   * O caso que prova que o caminho legado morreu de VERDADE.
   *
   * Ele nasceu como "`roleId` vence quando os dois chegam", que era a regra
   * enquanto `role` estava no contrato. Trocar a asserção por nada deixaria a
   * remoção sem quem a defenda: o jeito de o slug voltar a ter efeito não é
   * alguém decidir voltar atrás, é um `resolverPapel` que volte a olhar o campo.
   * Aqui ele chega no corpo pedindo `owner` — o papel mais poderoso que existe —
   * e não pode acontecer nada.
   */
  it('o slug legado no corpo é IGNORADO — quem manda é `roleId`', async () => {
    const viewer = await papelPorSlug('viewer')
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Prioridade do Papel' })

    const r = await chamar('PUT', `/api/employees/${criada.id}/link`, {
      ...vinculo({ roleId: viewer.id }),
      role: 'owner',
    })

    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ roleId: viewer.id, roleName: viewer.name })
  })

  /**
   * `org_roles.id` é `uuid`, e texto que não é uuid faz o Postgres levantar
   * `22P02` — que sairia **500**. O contrato declara `format: uuid` e o glue o
   * valida, mas a rede por baixo mora em `resolverPapel` e é ela que este caso
   * exercita: a recusa certa para um papel que não existe é 400, com o mesmo
   * `type` de um uuid inexistente.
   */
  it('`roleId` que não é uuid é 400, e não 500', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Papel Que Nao E Uuid' })

    const r = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ roleId: 'operator-full' }),
    )

    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ status: 400 })
  })

  it('papel customizado ativo é atribuível, e pelo `roleId` dele', async () => {
    const customizado = await criarPapelCustomizadoAtivo()
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Papel Customizado por Identidade' })

    // O slug dele no corpo não atribui nada — mesmo desenho do caso acima, e
    // aqui ele importa mais: papel `custom` é criado pelo admin, então o slug é
    // gerado a partir de um nome que o CRUD deixa REESCREVER.
    const legado = await chamar('PUT', `/api/employees/${criada.id}/link`, {
      active: true,
      role: customizado.slug,
    })
    expect(legado.statusCode, legado.body).toBe(400)
    expect(legado.json()).toMatchObject({
      type: 'urn:cabinet:erro:campos-invalidos',
      fields: [{ path: 'roleId' }],
    })

    const porId = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ roleId: customizado.id }),
    )
    expect(porId.statusCode, porId.body).toBe(200)
    expect(porId.json()).toMatchObject({
      roleId: customizado.id,
      roleName: customizado.name,
    })
  })

  it('`POST` cria o vínculo e resolve cargo e setor por NOME', async () => {
    const setor = await criarLookup('SETOR', 'Marcenaria')
    const cargo = await criarLookup('CARGO', 'Projetista')
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Ganha Vínculo na Uva' })

    await trocarPara(banco.cenario.uva)
    const r = await chamar(
      'POST',
      `/api/employees/${criada.id}/link`,
      await vinculoComPapel('operator-sales', {
        sectorId: setor,
        jobTitleId: cargo,
        hiredAt: '2026-03-01',
        customerFacing: true,
      }),
    )
    expect(r.statusCode, r.body).toBe(201)
    const ficha = r.json() as Ficha
    const vendedor = await papelPorSlug('operator-sales')
    expect(ficha).toMatchObject({
      roleId: vendedor.id,
      roleName: vendedor.name,
      sectorId: setor,
      // O par id+nome que o contrato manda junto: a tela mostra "Marcenaria" sem
      // carregar a lista de apoio inteira para resolver duas colunas.
      sector: 'Marcenaria',
      jobTitleId: cargo,
      jobTitle: 'Projetista',
      customerFacing: true,
      linkActive: true,
    })
    // `format: date` — dia sem hora. `date::text` entrega `YYYY-MM-DD`; deixar o
    // driver converter para `Date` devolveria instante com fuso.
    expect(ficha.hiredAt).toBe('2026-03-01')

    // E o nome do cargo aparece na LISTAGEM, que é o que a coluna Cargo mostra.
    const linha = (await listar('?pageSize=100')).rows.find((l) => l.id === criada.id)
    expect(linha?.jobTitle).toBe('Projetista')
    expect(linha?.sector).toBe('Marcenaria')
  })

  it('`POST` sobre vínculo que já existe é 409 — não reescreve a permissão', async () => {
    // Diverge de `LinkPartner`, que faz upsert, e diverge porque o contrato
    // manda. O vínculo de colaborador carrega PERMISSÃO: repetir a criação com
    // outro corpo promoveria ou rebaixaria alguém sem a tela ter pedido.
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Já Vinculada Aqui' })

    const r = await chamar(
      'POST',
      `/api/employees/${criada.id}/link`,
      await vinculoComPapel('owner'),
    )
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:vinculo-ja-existe' })

    // E o papel continua o que era: o 409 recusou, não gravou pela metade.
    const depois = (await chamar('GET', `/api/employees/${criada.id}`)).json() as Ficha
    const viewer = await papelPorSlug('viewer')
    expect(depois).toMatchObject({ roleId: viewer.id, roleName: viewer.name })
  })

  it('`POST` em id que não existe na organização é 404', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await chamar('POST', `/api/employees/${randomUUID()}/link`, vinculo())
    expect(r.statusCode).toBe(404)
  })

  it('`PUT` sem vínculo é 404 — alterar o que não existe não vira criação', async () => {
    // Um uuid digitado errado não pode virar acesso concedido a uma empresa.
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Sem Vínculo na Uva' })

    await trocarPara(banco.cenario.uva)
    const r = await chamar('PUT', `/api/employees/${criada.id}/link`, vinculo())
    expect(r.statusCode, r.body).toBe(404)

    // E nada foi criado: a ficha continua sem vínculo aqui.
    const ficha = (await chamar('GET', `/api/employees/${criada.id}`)).json() as Ficha
    expect(ficha.roleId).toBeNull()
  })

  it('`PUT` substitui o vínculo daqui e não encosta no da outra empresa', async () => {
    const cargoAbacaxi = await criarLookup('CARGO', 'Vendedor da Abacaxi')
    const cargoUva = await criarLookup('CARGO', 'Gerente na Uva')

    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Vendedora Aqui, Gerente Lá' })
    expect(
      (
        await chamar(
          'PUT',
          `/api/employees/${criada.id}/link`,
          await vinculoComPapel('operator-sales', {
            jobTitleId: cargoAbacaxi,
            customerFacing: true,
          }),
        )
      ).statusCode,
    ).toBe(200)

    await trocarPara(banco.cenario.uva)
    await chamar(
      'POST',
      `/api/employees/${criada.id}/link`,
      await vinculoComPapel('admin', { jobTitleId: cargoUva }),
    )

    await trocarPara(banco.cenario.abacaxi)
    const aqui = (await chamar('GET', `/api/employees/${criada.id}`)).json() as Ficha
    const vendedor = await papelPorSlug('operator-sales')
    expect(aqui).toMatchObject({
      roleId: vendedor.id,
      roleName: vendedor.name,
      jobTitle: 'Vendedor da Abacaxi',
    })
    await trocarPara(banco.cenario.uva)
    const la = (await chamar('GET', `/api/employees/${criada.id}`)).json() as Ficha
    const admin = await papelPorSlug('admin')
    expect(la).toMatchObject({
      roleId: admin.id,
      roleName: admin.name,
      jobTitle: 'Gerente na Uva',
    })
  })

  it('`PUT` substitui o vínculo INTEIRO: omitir apaga cargo, setor e datas', async () => {
    const setor = await criarLookup('SETOR', 'Expedição')
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Vínculo Substituído' })
    await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ sectorId: setor, hiredAt: '2026-01-05', customerFacing: true }),
    )

    const r = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      await vinculoComPapel('viewer'),
    )
    expect(r.statusCode, r.body).toBe(200)
    const ficha = r.json() as Ficha
    expect(ficha.sectorId).toBeNull()
    expect(ficha.sector).toBeNull()
    expect(ficha.hiredAt).toBeNull()
    expect(ficha.customerFacing).toBe(false)
  })

  it('vínculo DESLIGADO ainda é vínculo — o `PUT` religa em vez de dar 404', async () => {
    // `linkActive: false` e "sem vínculo" são estados diferentes, e colapsá-los
    // faria o religamento responder 404 justamente para quem precisa dele.
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Desligada e Religada' })
    await chamar('PUT', `/api/employees/${criada.id}/link`, vinculo({ active: false }))
    expect(((await chamar('GET', `/api/employees/${criada.id}`)).json() as Ficha).linkActive).toBe(
      false,
    )

    const r = await chamar('PUT', `/api/employees/${criada.id}/link`, vinculo({ active: true }))
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Ficha).linkActive).toBe(true)
  })

  /**
   * Este caso media o slug inventado enquanto `role` existia — `super-admin` não
   * podia virar 500 da FK. O campo saiu, e ele passa a medir a mesma coisa pelo
   * outro lado: **corpo só com slug é corpo SEM papel**, e a recusa é a de campo
   * faltando, com o `path` que a tela precisa. O que não muda é o piso: nenhuma
   * dessas tentativas chega ao banco.
   */
  it('corpo que só traz o slug é 400 no campo `roleId`, nunca 500 da FK', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Papel Inventado' })
    for (const papel of ['super-admin', 'gerente', 'owner']) {
      const r = await chamar('PUT', `/api/employees/${criada.id}/link`, {
        role: papel,
        active: true,
      })
      expect(r.statusCode, `papel "${papel}"`).toBe(400)
      expect(r.json()).toMatchObject({
        type: 'urn:cabinet:erro:campos-invalidos',
        fields: [{ path: 'roleId' }],
      })
    }
  })

  it('lookup do `kind` errado é 400 — a FK só sabe que o uuid existe', async () => {
    // O CARGO passado como setor tem FK válida: `catalog_lookups` é uma tabela
    // só. Sem esta conferência, a ficha exibiria "Projetista" no campo Setor.
    const cargo = await criarLookup('CARGO', 'Cargo no Lugar do Setor')
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Kind Trocado' })

    const r = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ sectorId: cargo, jobTitleId: randomUUID() }),
    )
    expect(r.statusCode, r.body).toBe(400)
    expect(
      r
        .json()
        .fields.map((f: { path: string }) => f.path)
        .sort(),
    ).toEqual(['jobTitleId', 'sectorId'])
  })

  it('demissão antes da admissão é 400, e a data torta também', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criada = await criarPelaRota({ name: 'Datas Fora de Ordem' })

    const invertida = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ hiredAt: '2026-06-01', dismissedAt: '2026-01-01' }),
    )
    expect(invertida.statusCode, invertida.body).toBe(400)
    expect(invertida.json().fields[0].path).toBe('dismissedAt')

    // A data TORTA é 400 do SCHEMA, não do handler: o contrato declara
    // `format: date` e o ajv do Fastify valida `format` por padrão — o pedido
    // nem chega ao handler, então não há `fields[]`. Vale registrar a diferença:
    // forma é do contrato, ORDEM entre as duas datas é regra de negócio e é a
    // única das duas que este servidor escreve.
    const torta = await chamar(
      'PUT',
      `/api/employees/${criada.id}/link`,
      vinculo({ hiredAt: '31/12/2026' }),
    )
    expect(torta.statusCode, torta.body).toBe(400)
    expect(torta.json().fields).toBeUndefined()
    expect(torta.json().detail).toContain('hiredAt')
  })
})
