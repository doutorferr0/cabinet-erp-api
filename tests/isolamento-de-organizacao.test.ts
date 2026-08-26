/**
 * NÍVEL 1: a organização. A bateria que impede a fraqueza de só trocar de nome.
 *
 * `isolamento.test.ts` prova o nível 2 — empresas do mesmo grupo, no mesmo banco,
 * separadas por RLS. Ali o recorte é do SERVIDOR: mesmo que a consulta erre o
 * `WHERE`, a política filtra.
 *
 * Aqui é outro andar. Organizações são CLIENTES diferentes, e desde 2026-08-26 o
 * que as separa é a CONEXÃO: cada uma no seu banco. Trocar RLS por roteamento só
 * vale se o roteamento errado for RECUSADO — senão o que se ganhou em fronteira
 * física se perdeu numa linha de código, e o sistema fica menos seguro do que
 * antes com a aparência de estar mais.
 *
 * Por isso esta bateria mede as DUAS travas, e nesta ordem de importância:
 *
 *   1. **O Postgres recusa** (`não depende do nosso código estar certo`): o
 *      usuário da organização A não tem `CONNECT` no banco da B.
 *   2. **A aplicação confere** (`pega o que a trava 1 não pega`): registry
 *      apontando para o banco errado com o usuário certo morre ao abrir o pool.
 *
 * E, por cima delas, o caminho de verdade: uma sessão de A pedindo dado de B
 * pela HTTP, que é como o vazamento apareceria se aparecesse.
 */

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { criarCredencial } from '../src/core/auth/credencial.ts'
import { protegerSenha } from '../src/core/auth/senha.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { criarRoteador } from '../src/core/tenancy/roteador.ts'
import { vincular } from './apoio/banco.ts'
import { type Instalacao, type OrganizacaoDeTeste, subirInstalacao } from './apoio/controle.ts'

const SEGREDO = 'segredo-de-teste-com-32-caracteres-ok'
const SENHA = 'senha-de-teste-123'

type Semeada = {
  organizacao: OrganizacaoDeTeste
  empresaId: string
  employeeId: string
  email: string
  /** Nome do parceiro desta organização — o dado que não pode atravessar. */
  parceiro: string
  parceiroId: string
}

let instalacao: Instalacao
let alfa: Semeada
let beta: Semeada

/**
 * Uma organização de ponta a ponta: empresa, pessoa com senha de verdade nos
 * DOIS bancos, vínculo e um parceiro com nome próprio.
 *
 * O nome do parceiro carrega o código da organização de propósito: no momento em
 * que uma asserção falhar, o valor errado DIZ de quem ele é, em vez de mostrar
 * dois uuids parecidos.
 */
async function semearOrganizacao(
  instalacao: Instalacao,
  organizacao: OrganizacaoDeTeste,
): Promise<Semeada> {
  const { dono } = organizacao
  const { rows: orgs } = await dono.query<{ id: string }>('SELECT id FROM organizations')
  const organizacaoId = orgs[0]?.id as string

  const { rows: empresas } = await dono.query<{ id: string }>(
    `INSERT INTO tenants (organization_id, code, name, cnpj)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [organizacaoId, organizacao.code, `Empresa ${organizacao.code}`, '11111111000191'],
  )
  const empresaId = empresas[0]?.id as string

  const email = `operador-${organizacao.code.toLowerCase()}@cabinet.test`
  const { rows: pessoas } = await dono.query<{ id: string }>(
    'INSERT INTO employees (email, name) VALUES ($1, $2) RETURNING id',
    [email, `Operador ${organizacao.code}`],
  )
  const employeeId = pessoas[0]?.id as string

  await criarCredencial(instalacao.donoDoControle, {
    employeeId,
    organizationId: organizacaoId,
    email,
    passwordHash: await protegerSenha(SENHA),
    mustChangePassword: false,
    active: true,
  })

  await comEmpresa(dono, empresaId, async (cliente) => {
    await vincular(cliente, empresaId, employeeId, 'admin')
  })

  const parceiro = `Parceiro da ${organizacao.code}`
  const { rows: parceiros } = await dono.query<{ id: string }>(
    'INSERT INTO partners (legal_name, is_customer) VALUES ($1, true) RETURNING id',
    [parceiro],
  )
  const parceiroId = parceiros[0]?.id as string
  await comEmpresa(dono, empresaId, async (cliente) => {
    await cliente.query(
      'INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)',
      [empresaId, parceiroId, organizacao.code],
    )
  })

  return { organizacao, empresaId, employeeId, email, parceiro, parceiroId }
}

beforeAll(async () => {
  instalacao = await subirInstalacao(['ALFA', 'BETA'])
  const [orgAlfa, orgBeta] = instalacao.organizacoes as [
    OrganizacaoDeTeste,
    OrganizacaoDeTeste,
  ]
  alfa = await semearOrganizacao(instalacao, orgAlfa)
  beta = await semearOrganizacao(instalacao, orgBeta)
}, 180_000)

afterAll(async () => {
  await instalacao?.encerrar()
})

describe('trava 1 — quem recusa é o Postgres, não o nosso código', () => {
  it('o usuário da ALFA não conecta no banco da BETA', async () => {
    const invasor = new Pool({
      host: instalacao.container.getHost(),
      port: instalacao.container.getMappedPort(5432),
      database: beta.organizacao.database,
      user: alfa.organizacao.username,
      password: alfa.organizacao.senha,
    })
    try {
      // Não é "a consulta volta vazia": é a CONEXÃO que não abre. Uma versão
      // desta bateria que aceitasse lista vazia como prova passaria contra um
      // banco onde o dado simplesmente ainda não existe.
      await expect(invasor.query('SELECT 1')).rejects.toThrow(
        /permission denied for database|no pg_hba|not permitted/i,
      )
    } finally {
      await invasor.end().catch(() => undefined)
    }
  })

  it('o usuário da BETA não conecta no banco da ALFA', async () => {
    const invasor = new Pool({
      host: instalacao.container.getHost(),
      port: instalacao.container.getMappedPort(5432),
      database: alfa.organizacao.database,
      user: beta.organizacao.username,
      password: beta.organizacao.senha,
    })
    try {
      await expect(invasor.query('SELECT 1')).rejects.toThrow(
        /permission denied for database|no pg_hba|not permitted/i,
      )
    } finally {
      await invasor.end().catch(() => undefined)
    }
  })

  it('cada uma conecta no seu — a trava não é "ninguém conecta"', async () => {
    // Sem este caso, os dois acima passariam com um cluster fora do ar.
    const daAlfa = await alfa.organizacao.runtime.query<{ ok: number }>('SELECT 1 AS ok')
    const daBeta = await beta.organizacao.runtime.query<{ ok: number }>('SELECT 1 AS ok')
    expect(daAlfa.rows[0]?.ok).toBe(1)
    expect(daBeta.rows[0]?.ok).toBe(1)
  })
})

describe('trava 2 — o destino se identifica, e o roteador confere', () => {
  it('registry apontando para o banco da outra organização é recusado ao abrir', async () => {
    // O caso que a trava 1 NÃO pega: provisionamento trocado, restore no lugar
    // errado, um `UPDATE` de madrugada. O usuário é legítimo, o banco existe, e
    // o dado que sairia dali seria de outro cliente.
    //
    // A BETA sai do registry primeiro: `uq_org_databases_alvo` recusa duas
    // organizações apontando para o mesmo banco — e essa recusa é a garantia
    // testada logo abaixo. O caso desta trava é o outro, o que a constraint NÃO
    // pega: um destino que ninguém mais reivindica e que, ainda assim, é de
    // outro. Restore no banco errado tem exatamente essa forma.
    await instalacao.donoDoControle.query('DELETE FROM org_databases WHERE organization_id = $1', [
      beta.organizacao.id,
    ])

    // O banco da BETA com o usuário da BETA: conecta. E é a organização errada.
    await instalacao.donoDoControle.query(
      `UPDATE org_databases
          SET database = $2, username = $3, password_env = $4
        WHERE organization_id = $1`,
      [
        alfa.organizacao.id,
        beta.organizacao.database,
        beta.organizacao.username,
        beta.organizacao.passwordEnv,
      ],
    )

    // Roteador NOVO: o cache é por processo e o pool da ALFA já foi aberto certo
    // antes. Reaproveitá-lo mediria o cache, não a conferência.
    const roteador = criarRoteador(new Pool({ connectionString: instalacao.urlControle }))
    try {
      await expect(roteador.daOrganizacao(alfa.organizacao.id)).rejects.toThrow(
        /diz ser da organização/,
      )
    } finally {
      await roteador.encerrar().catch(() => undefined)
      await instalacao.donoDoControle.query(
        `UPDATE org_databases
            SET database = $2, username = $3, password_env = $4
          WHERE organization_id = $1`,
        [
          alfa.organizacao.id,
          alfa.organizacao.database,
          alfa.organizacao.username,
          alfa.organizacao.passwordEnv,
        ],
      )
      await instalacao.donoDoControle.query(
        `INSERT INTO org_databases
           (organization_id, host, port, database, username, password_env,
            owner_username, owner_password_env)
         VALUES ($1, $2, $3, $4, $5, $6, 'cabinet_owner', 'CABINET_SENHA_DONO_DE_TESTE')
         ON CONFLICT DO NOTHING`,
        [
          beta.organizacao.id,
          instalacao.container.getHost(),
          instalacao.container.getMappedPort(5432),
          beta.organizacao.database,
          beta.organizacao.username,
          beta.organizacao.passwordEnv,
        ],
      )
    }
  })

  it('duas organizações não podem apontar para o MESMO banco', async () => {
    // A trava 2 pega o destino trocado; esta constraint pega o destino
    // COMPARTILHADO, que é o defeito que a promoção do nível 1 a banco existe
    // para tornar impossível. Recusar aqui é mais barato que descobrir pelo dado
    // de um cliente aparecendo na tela do outro.
    await expect(
      instalacao.donoDoControle.query(
        `UPDATE org_databases SET database = $2 WHERE organization_id = $1`,
        [alfa.organizacao.id, beta.organizacao.database],
      ),
    ).rejects.toThrow(/uq_org_databases_alvo/)
  })
})

describe('pela HTTP — o caminho por onde o vazamento apareceria', () => {
  async function entrar(quem: Semeada) {
    const app = await construirServidor({
      roteador: instalacao.roteador,
      segredoDeSessao: SEGREDO,
    })
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: quem.email, password: SENHA },
    })
    expect(login.statusCode).toBe(200)
    const cookie = login.headers['set-cookie'] as string | string[]
    const sessao = Array.isArray(cookie) ? (cookie[0] as string) : cookie
    return { app, cookie: sessao.split(';')[0] as string }
  }

  it('o login diz a organização certa, e o e-mail é único na instalação', async () => {
    const { app, cookie } = await entrar(alfa)
    try {
      const eu = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } })
      expect(eu.json().organizationId).toBe(alfa.organizacao.id)
      expect(eu.json().organizationId).not.toBe(beta.organizacao.id)
    } finally {
      await app.close()
    }
  })

  it('a listagem de parceiros da ALFA não traz o parceiro da BETA', async () => {
    const { app, cookie } = await entrar(alfa)
    try {
      const lista = await app.inject({
        method: 'GET',
        url: '/api/partners?pageSize=100',
        headers: { cookie },
      })
      expect(lista.statusCode).toBe(200)
      const nomes = (lista.json().rows as Array<{ legalName?: string }>).map((i) => i.legalName)
      expect(nomes).toContain(alfa.parceiro)
      expect(nomes).not.toContain(beta.parceiro)
    } finally {
      await app.close()
    }
  })

  it('o id do parceiro da BETA responde 404 para a sessão da ALFA', async () => {
    const { app, cookie } = await entrar(alfa)
    try {
      // 404 e não 403: para esta sessão o registro NÃO EXISTE — ele está noutro
      // banco. Um 403 diria que existe algo ali, que é justamente a informação
      // que a fronteira entre clientes não pode dar.
      const alheio = await app.inject({
        method: 'GET',
        url: `/api/partners/${beta.parceiroId}`,
        headers: { cookie },
      })
      expect(alheio.statusCode).toBe(404)

      const proprio = await app.inject({
        method: 'GET',
        url: `/api/partners/${alfa.parceiroId}`,
        headers: { cookie },
      })
      expect(proprio.statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('cada sessão enxerga o seu — as duas organizações funcionam ao mesmo tempo', async () => {
    // O par que impede a bateria de passar com um roteador que devolvesse sempre
    // o mesmo banco: aí a ALFA veria o dela e a BETA veria o dela TAMBÉM, e é
    // isso que este caso mede.
    const naAlfa = await entrar(alfa)
    const naBeta = await entrar(beta)
    try {
      const listaAlfa = await naAlfa.app.inject({
        method: 'GET',
        url: '/api/partners?pageSize=100',
        headers: { cookie: naAlfa.cookie },
      })
      const listaBeta = await naBeta.app.inject({
        method: 'GET',
        url: '/api/partners?pageSize=100',
        headers: { cookie: naBeta.cookie },
      })
      const nomesAlfa = (listaAlfa.json().rows as Array<{ legalName?: string }>).map(
        (i) => i.legalName,
      )
      const nomesBeta = (listaBeta.json().rows as Array<{ legalName?: string }>).map(
        (i) => i.legalName,
      )
      expect(nomesAlfa).toContain(alfa.parceiro)
      expect(nomesBeta).toContain(beta.parceiro)
      expect(nomesAlfa).not.toContain(beta.parceiro)
      expect(nomesBeta).not.toContain(alfa.parceiro)
    } finally {
      await naAlfa.app.close()
      await naBeta.app.close()
    }
  })
})
