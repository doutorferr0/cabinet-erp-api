/**
 * `/api/cost-profiles` pela borda HTTP — o cadastro e a simulação.
 *
 * Trilho G9 (Preço), issue #114, metade CUSTO. A aritmética já está provada
 * contra o legado em `tests/precos-custo.test.ts`, sem container; aqui se prova
 * a COSTURA — que o perfil é da empresa, que a política recorta, que o corpo é
 * conferido inteiro e que a simulação consome o perfil gravado.
 *
 * **Falsificado à mão** (2026-08-24): trocando `subirBanco('nenhuma')` por
 * `'rls-off'`, o caso 2.2 reprova — o perfil da uva aparece na lista da abacaxi.
 * A env `CABINET_SABOTAGEM` não alcança este arquivo (o modo é fixo no
 * argumento), como em `depositos.test.ts`.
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

type Perfil = {
  id: string
  supplierId: string
  supplierName: string
  name: string
  active: boolean
  discount1Percent: number
  discount2Percent: number
  ipiPercent: number
  freightInPurchase: boolean
  createdAt: string
}

type Simulacao = {
  costCents: number
  purchaseCents: number
  profitCents: number | null
  profitPercent: number | null
  ipiCents: number
  discount1Cents: number
  simplesCents: number
  excludesIcms: boolean
}

// --- 1. o cadastro ---------------------------------------------------------------

describe('1. o perfil nasce ligado a um fornecedor', () => {
  it('cria com 201, devolve o nome do fornecedor e zera o que não veio', async () => {
    const criado = await criar({
      supplierId: banco.cenario.parceiroAbacaxi,
      name: 'PADRÃO',
      ipiPercent: 97_500,
    })

    expect(criado.supplierId).toBe(banco.cenario.parceiroAbacaxi)
    expect(criado.supplierName).not.toBe('')
    expect(criado.ipiPercent).toBe(97_500)
    // Campo ausente é ZERO, não nulo: a cascata tem de somar sem ninguém
    // checar por `null` antes de multiplicar.
    expect(criado.discount1Percent).toBe(0)
    expect(criado.freightInPurchase).toBe(false)
    expect(criado.active).toBe(true)
  })

  it('o MESMO fornecedor tem mais de um perfil — é caso real, não duplicata', async () => {
    // "ILUMINAR", "ILUMINAR ESPECIAL" e "ILUMINAR PREÇO 2" convivem no cadastro
    // do legado, no mesmo fornecedor. A única é `(tenant, fornecedor, nome)`.
    const outro = await criar({
      supplierId: banco.cenario.parceiroAbacaxi,
      name: 'ESPECIAL',
      discount1Percent: 200_000,
    })
    expect(outro.name).toBe('ESPECIAL')
  })

  it('nome repetido NO FORNECEDOR é 409 com a URN do contrato', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/cost-profiles',
      headers: { cookie },
      payload: { supplierId: banco.cenario.parceiroAbacaxi, name: 'PADRÃO' },
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:codigo-ja-cadastrado' })
  })

  it('o mesmo nome em OUTRO fornecedor passa — a única não é só por nome', async () => {
    const outro = await criar({ supplierId: banco.cenario.parceiroUva, name: 'PADRÃO' })
    expect(outro.name).toBe('PADRÃO')
  })

  it('todos os problemas do corpo saem JUNTOS em `fields[]`', async () => {
    // O corpo passa pelo validador do contrato (uuid é uuid, inteiro é inteiro)
    // e cai na regra do HANDLER: nome vazio e dois percentuais fora da faixa de
    // 0 a 100%. É esta a fronteira que precisa somar os problemas — o 400 do
    // validador do Fastify não carrega `fields[]`, e um caso que o acionasse
    // mediria o glue.
    const r = await app.inject({
      method: 'POST',
      url: '/api/cost-profiles',
      headers: { cookie },
      payload: {
        supplierId: banco.cenario.parceiroAbacaxi,
        name: '   ',
        // Acima de 100%: `1000001` na escala de 4 casas.
        discount1Percent: 1_000_001,
        ipiPercent: -1,
      },
    })
    expect(r.statusCode, r.body).toBe(400)
    const corpo = r.json() as { fields: Array<{ path: string }> }
    // Um erro por requisição faria quem digitou descobrir os três em três
    // tentativas.
    expect(corpo.fields.map((f) => f.path).sort()).toEqual([
      'discount1Percent',
      'ipiPercent',
      'name',
    ])
  })

  it('parceiro que NÃO é fornecedor é 400 nomeado, não 201 nem 500', async () => {
    const cliente = await criarParceiroSemSerFornecedor()
    const r = await app.inject({
      method: 'POST',
      url: '/api/cost-profiles',
      headers: { cookie },
      payload: { supplierId: cliente, name: 'DE UM CLIENTE' },
    })
    expect(r.statusCode, r.body).toBe(400)
    const corpo = r.json() as { fields: Array<{ path: string }> }
    expect(corpo.fields[0]?.path).toBe('supplierId')
  })

  it('fornecedor inexistente é 400 apontando o campo, e não 500 de FK', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/cost-profiles',
      headers: { cookie },
      payload: { supplierId: UUID_QUE_NAO_EXISTE, name: 'FANTASMA' },
    })
    expect(r.statusCode, r.body).toBe(400)
  })
})

// --- 2. o recorte por empresa ----------------------------------------------------

describe('2. o perfil é da EMPRESA, e a margem da vizinha não vaza', () => {
  it('a listagem traz o que esta empresa cadastrou, ordenada por `name`', async () => {
    const lista = await listar()
    const nomes = lista.rows.map((p) => p.name)
    expect(nomes).toContain('PADRÃO')
    expect(nomes).toEqual([...nomes].sort())
  })

  it('o perfil da outra empresa não aparece — nem na lista, nem no PUT, nem na simulação', async () => {
    const daUva = await semearNaUva()

    const lista = await listar()
    expect(lista.rows.map((p) => p.id)).not.toContain(daUva)

    // 404 e não 403 nas três portas: distinguir "não existe" de "existe e não é
    // seu" contaria à abacaxi que a uva tem um perfil com aquele id.
    const lido = await app.inject({
      method: 'GET',
      url: `/api/cost-profiles/${daUva}`,
      headers: { cookie },
    })
    expect(lido.statusCode, lido.body).toBe(404)

    const escrito = await app.inject({
      method: 'PUT',
      url: `/api/cost-profiles/${daUva}`,
      headers: { cookie },
      payload: { supplierId: banco.cenario.parceiroAbacaxi, name: 'INVASÃO' },
    })
    expect(escrito.statusCode, escrito.body).toBe(404)

    const simulado = await app.inject({
      method: 'POST',
      url: `/api/cost-profiles/${daUva}/simulate`,
      headers: { cookie },
      payload: { tablePriceCents: 10_000 },
    })
    expect(simulado.statusCode, simulado.body).toBe(404)
  })

  it('`supplierId` filtra por fornecedor, que é a pergunta da tela dele', async () => {
    const lista = await listar(`?supplierId=${banco.cenario.parceiroUva}`)
    expect(lista.rows.length).toBeGreaterThan(0)
    expect(lista.rows.every((p) => p.supplierId === banco.cenario.parceiroUva)).toBe(true)
  })

  it('`sortBy` fora da whitelist é 400, e `pageSize` acima de 100 também', async () => {
    for (const qs of ['?sortBy=discount1Percent', '?sortBy=tenant_id', '?pageSize=101']) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/cost-profiles${qs}`,
        headers: { cookie },
      })
      // `discount1Percent` está FORA de propósito: ordenar pelo primeiro degrau
      // da cascata daria uma lista que parece ordenada por desconto e não é.
      expect(r.statusCode, `${qs}: ${r.body}`).toBe(400)
    }
  })
})

// --- 3. a escrita substitui, e a leitura sem empresa não é erro -------------------

describe('3. o PUT substitui o registro inteiro', () => {
  it('campo omitido volta a zero — não conserva o valor anterior', async () => {
    const criado = await criar({
      supplierId: banco.cenario.parceiroAbacaxi,
      name: 'PARA SUBSTITUIR',
      discount1Percent: 200_000,
      ipiPercent: 100_000,
      freightInPurchase: true,
    })

    const r = await app.inject({
      method: 'PUT',
      url: `/api/cost-profiles/${criado.id}`,
      headers: { cookie },
      payload: {
        supplierId: banco.cenario.parceiroAbacaxi,
        name: 'PARA SUBSTITUIR',
        ipiPercent: 50_000,
      },
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Perfil

    expect(depois.ipiPercent).toBe(50_000)
    expect(depois.discount1Percent).toBe(0)
    expect(depois.freightInPurchase).toBe(false)
  })

  it('perfil sai de circulação por `active: false`, e a rota de DELETE não existe', async () => {
    const criado = await criar({ supplierId: banco.cenario.parceiroAbacaxi, name: 'A DESATIVAR' })

    // O contrato não publica `DELETE` em caminho nenhum (§9, padrão 8), e o
    // `GRANT` da `0090` nem o concede ao papel de runtime. O glue registra o que
    // o contrato declara, então a rota simplesmente não existe.
    const apagar = await app.inject({
      method: 'DELETE',
      url: `/api/cost-profiles/${criado.id}`,
      headers: { cookie },
    })
    expect(apagar.statusCode, apagar.body).toBe(404)

    // A saída é o `PUT` com `active: false`, e o perfil continua LEGÍVEL — é o
    // que permite reler como um preço antigo foi formado.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/cost-profiles/${criado.id}`,
      headers: { cookie },
      payload: { supplierId: banco.cenario.parceiroAbacaxi, name: 'A DESATIVAR', active: false },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Perfil).active).toBe(false)

    const relido = await app.inject({
      method: 'GET',
      url: `/api/cost-profiles/${criado.id}`,
      headers: { cookie },
    })
    expect(relido.statusCode).toBe(200)
    expect((relido.json() as Perfil).active).toBe(false)
  })

  it('sem empresa ativa a LISTAGEM é vazia e o DETALHE é 409', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    const lista = await app.inject({
      method: 'GET',
      url: '/api/cost-profiles',
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/cost-profiles/${UUID_QUE_NAO_EXISTE}`,
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode, detalhe.body).toBe(409)
    expect(detalhe.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })
})

// --- 4. a simulação, que é o produto do trilho -----------------------------------

describe('4. a simulação roda a cascata do perfil gravado', () => {
  let perfil: string

  beforeAll(async () => {
    // O perfil `NEW LINE2` do legado, real: IPI de 9,75% e nada mais.
    const criado = await criar({
      supplierId: banco.cenario.parceiroAbacaxi,
      name: 'NEW LINE2',
      ipiPercent: 97_500,
    })
    perfil = criado.id
  })

  it('reproduz o caso de ouro através do HTTP, ao centavo', async () => {
    const r = await simular(perfil, { tablePriceCents: 14_044, netSaleCents: 37_181 })

    // Os mesmos números de `tests/precos-custo.test.ts`, agora com o perfil
    // vindo do banco: se a costura perdesse a escala do percentual em algum
    // lugar, é aqui que apareceria.
    expect(r.costCents).toBe(15_413)
    expect(r.profitCents).toBe(21_768)
    expect(r.profitPercent).toBe(585_460)
    expect(r.excludesIcms).toBe(true)
  })

  it('sem `netSaleCents` o lucro é `null`, e não zero', async () => {
    const r = await simular(perfil, { tablePriceCents: 14_044 })
    expect(r.profitCents).toBeNull()
    expect(r.profitPercent).toBeNull()
    expect(r.costCents).toBe(15_413)
  })

  it('as comissões entram sobre a venda líquida', async () => {
    const r = await simular(perfil, {
      tablePriceCents: 14_044,
      netSaleCents: 37_181,
      internalCommissionPercent: 40_000,
      externalCommissionPercent: 100_000,
    })
    // 4% e 10% de 371,81 → 14,87 e 37,18; o lucro cai exatamente isso.
    expect(r.profitCents).toBe(21_768 - 1_487 - 3_718)
  })

  it('preço de tabela zero, negativo ou fracionário é 400 — pelo CONTRATO', async () => {
    // `tablePriceCents` tem `minimum: 1` e `format: int64` no contrato, então
    // quem recusa é o validador do Fastify, ANTES do handler — e por isso a
    // resposta não traz `fields[]`. Os dois níveis concordam de propósito: o
    // handler repete a conferência porque ele é chamado por outro caminho no dia
    // em que o índice (o outro trilho) o chamar direto.
    for (const valor of [0, -1, 1.5]) {
      const r = await app.inject({
        method: 'POST',
        url: `/api/cost-profiles/${perfil}/simulate`,
        headers: { cookie },
        payload: { tablePriceCents: valor },
      })
      expect(r.statusCode, `${valor}: ${r.body}`).toBe(400)
    }
  })

  it('comissão acima de 100% é 400 do HANDLER, com `fields[]`', async () => {
    // O contrato não declara teto para a comissão — o vocabulário de percentual
    // dele não carrega `maximum`, e é decisão registrada lá. Quem recusa aqui é
    // a regra deste módulo, e ela nomeia o campo.
    const r = await app.inject({
      method: 'POST',
      url: `/api/cost-profiles/${perfil}/simulate`,
      headers: { cookie },
      payload: { tablePriceCents: 10_000, internalCommissionPercent: 1_000_001 },
    })
    expect(r.statusCode, r.body).toBe(400)
    const corpo = r.json() as { fields: Array<{ path: string }> }
    expect(corpo.fields.map((f) => f.path)).toContain('internalCommissionPercent')
  })

  it('a simulação NÃO grava perfil nenhum — o cadastro fica do mesmo tamanho', async () => {
    const antes = (await listar()).total
    await simular(perfil, { tablePriceCents: 10_000, netSaleCents: 20_000 })
    expect((await listar()).total).toBe(antes)
  })

  it('e mesmo assim deixa rastro, com o verbo VERDADEIRO', async () => {
    await simular(perfil, { tablePriceCents: 12_345, netSaleCents: 20_000 })

    const rastro = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ action: string; table_name: string; row_id: string }>(
        `SELECT action, table_name, row_id FROM audit_log
          WHERE table_name = 'cost_profiles' AND action = 'simulate'
          ORDER BY at DESC LIMIT 1`,
      )
      return rows[0]
    })

    // Sem o `auditar` explícito do handler, o verbo derivado de `POST` seria
    // `create`, e o log append-only diria que alguém CRIOU um perfil ao
    // consultar a margem. Rastro falso em tabela que não se corrige.
    expect(rastro?.action).toBe('simulate')
    expect(rastro?.row_id).toBe(perfil)
  })
})

// --- apoio ------------------------------------------------------------------------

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

async function criar(corpo: Record<string, unknown>): Promise<Perfil> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/cost-profiles',
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Perfil
}

async function listar(qs = ''): Promise<{ rows: Perfil[]; total: number }> {
  const r = await app.inject({ method: 'GET', url: `/api/cost-profiles${qs}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as { rows: Perfil[]; total: number }
}

async function simular(id: string, corpo: Record<string, unknown>): Promise<Simulacao> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/cost-profiles/${id}/simulate`,
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Simulacao
}

/**
 * Um perfil na UVA, escrito por fora da borda.
 *
 * Por fora de propósito: trocar a empresa da sessão e voltar mediria o
 * `switch-tenant` junto, e o que se quer provar aqui é que a POLÍTICA recorta —
 * mesmo para uma linha que a rota desta sessão nunca criou.
 */
async function semearNaUva(): Promise<string> {
  return await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO cost_profiles (tenant_id, supplier_id, name, ipi_percent)
       VALUES ($1, $2, 'SÓ DA UVA', 50000) RETURNING id`,
      [banco.cenario.uva, banco.cenario.parceiroUva],
    )
    return rows[0]?.id as string
  })
}

/** Um parceiro que é só CLIENTE — `partners` é do grupo, sem `tenant_id`. */
async function criarParceiroSemSerFornecedor(): Promise<string> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      // `partners_papel_check` exige ao menos um papel: este é CLIENTE, e é
      // justamente o ponto — existe, e não vende nada.
      `INSERT INTO partners (legal_name, is_customer, is_supplier)
       VALUES ('Só Cliente Ltda', true, false) RETURNING id`,
    )
    return rows[0]?.id as string
  })
}
