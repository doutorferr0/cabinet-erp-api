/**
 * `/api/dashboard` — resumo dos KPIs e agenda do calendário.
 *
 * O que este arquivo mede, e que nenhum outro exercita de ponta a ponta:
 *
 * 1. **O resumo é recorte, não projeção.** Cada número é conferido contra um
 *    cenário semeado nas DUAS empresas: os da abacaxi têm de bater exatos, e os
 *    da uva não podem vazar nem somando. Com `subirBanco('rls-off')` os casos de
 *    exato reprovam — a uva entraria na conta da abacaxi.
 * 2. **Sem empresa ativa é vazio, não erro** — zero em todo número do resumo,
 *    `[]` na agenda, e nenhum 409 no painel do operador sem vínculo.
 * 3. **A agenda só mostra o que tem fonte no schema:** vencimento de orçamento
 *    vira `quote`, atividade `meeting` vira `meeting`; `call` NÃO vira evento,
 *    e o que está fora do intervalo ou em outra empresa não aparece.
 * 4. **Intervalo invertido é 400**, inclusive sem empresa ativa — o pedido
 *    malformado erra igual nos dois estados de sessão.
 *
 * `incomingOrders`/`incomingOrdersToday` são conferidos como **0** sempre: não
 * há domínio de compras no contrato, e o zero é dívida declarada no cabeçalho
 * de `src/modules/dashboard/rotas.ts`, não medição.
 *
 * As datas do cenário vêm do `CURRENT_DATE` DO BANCO, não do relógio do
 * processo: o container roda em UTC e o runner não necessariamente — derivar de
 * um só relógio é o que impede o teste de flakuar na virada do dia ou do mês.
 */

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
let cenario: Cenario

type Cenario = {
  hoje: string
  diaAte: string
  orcamentoDaSemana: { id: string; number: string }
  reuniaoComParceiro: string
  reuniaoNoOrcamento: string
  parceiroDaAgenda: string
}

function deslocar(diaISO: string, dias: number): string {
  const d = new Date(`${diaISO}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + dias)
  return d.toISOString().slice(0, 10)
}

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
  cenario = await semearCenario()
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

/**
 * O cenário nasce pelas DUAS empresas, sempre pelo dono e sempre dentro de
 * `comEmpresa`: com `FORCE` valendo, nem o dono escreve fora do recorte — o
 * próprio seed é a primeira prova de que a política segura o INSERT.
 */
async function semearCenario(): Promise<Cenario> {
  const { rows: h } = await banco.dono.query<{ hoje: string }>('SELECT CURRENT_DATE::text AS hoje')
  const hoje = h[0]?.hoje as string
  const diaAte = deslocar(hoje, 7)
  const primeiroDoMes = `${hoje.slice(0, 7)}-01`
  const mesPassado = deslocar(primeiroDoMes, -15)

  const abacaxi = banco.cenario.abacaxi
  const uva = banco.cenario.uva

  // Parceiro próprio da agenda: o nome é de quem semeia, então o `context` do
  // evento tem valor conhecido para conferir.
  const parceiroDaAgenda = await comEmpresa(banco.dono, abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO partners (legal_name, is_supplier) VALUES ('Fornecedor da Agenda', true)
       RETURNING id`,
    )
    const id = rows[0]?.id as string
    await cliente.query(
      'INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)',
      [abacaxi, id, 'FOR-AGENDA'],
    )
    return id
  })

  // Orçamentos da abacaxi: um vencendo na semana, um depois dela, um sem
  // validade, um CANCELADO vencendo amanhã (não pode contar). Na uva, um
  // vencendo na semana — a isca do recorte.
  const orcamentoDaSemana = await comEmpresa(banco.dono, abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string; number: string }>(
      `INSERT INTO quotes (tenant_id, customer_id, customer_name, expires_at)
       VALUES ($1, $2, 'Cliente da Semana', $3) RETURNING id, number`,
      [abacaxi, parceiroDaAgenda, deslocar(hoje, 3)],
    )
    await cliente.query(
      `INSERT INTO quotes (tenant_id, customer_id, customer_name, expires_at) VALUES
         ($1, $2, 'Cliente Longe', $3),
         ($1, $2, 'Cliente Sem Validade', NULL),
         ($1, $2, 'Cliente Cancelado', $4)`,
      [abacaxi, parceiroDaAgenda, deslocar(hoje, 10), deslocar(hoje, 1)],
    )
    await cliente.query(
      `UPDATE quotes SET status = 'cancelled' WHERE customer_name = 'Cliente Cancelado'`,
    )
    return { id: rows[0]?.id as string, number: rows[0]?.number as string }
  })
  await comEmpresa(banco.dono, uva, async (cliente) => {
    await cliente.query(
      `INSERT INTO quotes (tenant_id, customer_id, customer_name, expires_at)
       VALUES ($1, $2, 'Cliente da Uva', $3)`,
      [uva, banco.cenario.parceiroUva, deslocar(hoje, 2)],
    )
  })

  // Pedidos da abacaxi: dois ativos no mês corrente (somam 350_00), um
  // cancelado no mês (não soma), um ativo no mês anterior (400_00). Na uva, um
  // ativo no mês corrente — outra isca.
  await comEmpresa(banco.dono, abacaxi, async (cliente) => {
    await cliente.query(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, total_cents, issued_at, status) VALUES
         ($1, $2, 'Venda de Hoje',      10000, $3, 'active'),
         ($1, $2, 'Venda do Dia Um',    25000, $4, 'active'),
         ($1, $2, 'Venda Cancelada',    99900, $3, 'cancelled'),
         ($1, $2, 'Venda do Mes Passado', 40000, $5, 'active')`,
      [abacaxi, parceiroDaAgenda, hoje, primeiroDoMes, mesPassado],
    )
  })
  await comEmpresa(banco.dono, uva, async (cliente) => {
    await cliente.query(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, total_cents, issued_at)
       VALUES ($1, $2, 'Venda da Uva', 77700, $3)`,
      [uva, banco.cenario.parceiroUva, hoje],
    )
  })

  // Estoque: a variante da abacaxi desce abaixo do mínimo (crítica); a da uva
  // também (isca); e uma variante INATIVA abaixo do mínimo não conta — ninguém
  // vende mais, ninguém quer o alerta.
  await comEmpresa(banco.dono, abacaxi, async (cliente) => {
    await cliente.query('UPDATE product_tenant SET stock_qty = 1 WHERE variant_id = $1', [
      banco.cenario.varianteAbacaxi,
    ])
  })
  await comEmpresa(banco.dono, uva, async (cliente) => {
    await cliente.query('UPDATE product_tenant SET stock_qty = 0 WHERE variant_id = $1', [
      banco.cenario.varianteUva,
    ])
  })
  const varianteInativa = await banco.dono.query<{ id: string }>(
    `INSERT INTO product_variants (product_id, finish, size, active)
     VALUES ($1, 'Cromado', 'G', false) RETURNING id`,
    [banco.cenario.produtoAbacaxi],
  )
  await comEmpresa(banco.dono, abacaxi, async (cliente) => {
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
       VALUES ($1, $2, 100, 0, 5)`,
      [abacaxi, varianteInativa.rows[0]?.id as string],
    )
  })

  // Agenda: duas reuniões da abacaxi dentro do intervalo (uma com parceiro, uma
  // no orçamento), um telefonema dentro do intervalo (não vira evento), uma
  // reunião fora do intervalo e uma reunião DA UVA dentro dele (iscas).
  const reuniaoComParceiro = await comEmpresa(banco.dono, abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO activities (tenant_id, entity_type, entity_id, kind, title, due_date)
       VALUES ($1, 'partner', $2, 'meeting', 'Reunião com o fornecedor', $3)
       RETURNING id`,
      [abacaxi, parceiroDaAgenda, deslocar(hoje, 1)],
    )
    await cliente.query(
      `INSERT INTO activities (tenant_id, entity_type, entity_id, kind, title, due_date) VALUES
         ($1, 'partner', $2, 'call', 'Ligar para o cliente', $3),
         ($1, 'partner', $2, 'meeting', 'Reunião fora do período', $4)`,
      [abacaxi, parceiroDaAgenda, deslocar(hoje, 2), deslocar(hoje, 30)],
    )
    return rows[0]?.id as string
  })
  const reuniaoNoOrcamento = await comEmpresa(banco.dono, abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO activities (tenant_id, entity_type, entity_id, kind, title, due_date)
       VALUES ($1, 'quote', $2, 'meeting', 'Revisar a proposta com o cliente', $3)
       RETURNING id`,
      [abacaxi, orcamentoDaSemana.id, deslocar(hoje, 5)],
    )
    return rows[0]?.id as string
  })
  await comEmpresa(banco.dono, uva, async (cliente) => {
    await cliente.query(
      `INSERT INTO activities (tenant_id, entity_type, entity_id, kind, title, due_date)
       VALUES ($1, 'partner', $2, 'meeting', 'Reunião da uva', $3)`,
      [uva, banco.cenario.parceiroUva, deslocar(hoje, 1)],
    )
  })

  return {
    hoje,
    diaAte,
    orcamentoDaSemana,
    reuniaoComParceiro,
    reuniaoNoOrcamento,
    parceiroDaAgenda,
  }
}

async function resumo(): Promise<Record<string, number>> {
  const r = await app.inject({ method: 'GET', url: '/api/dashboard/summary', headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Record<string, number>
}

async function agenda(de: string, ate: string): Promise<Record<string, unknown>[]> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/dashboard/agenda?from=${de}&to=${ate}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Record<string, unknown>[]
}

describe('GET /api/dashboard/summary', () => {
  it('exige sessão', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/dashboard/summary' })
    expect(r.statusCode).toBe(401)
  })

  it('sem empresa ativa devolve zero em todo número, não erro', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'GET',
      url: '/api/dashboard/summary',
      headers: { cookie: semEmpresa },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toEqual({
      openQuotes: 0,
      openQuotesDueThisWeek: 0,
      incomingOrders: 0,
      incomingOrdersToday: 0,
      criticalStockItems: 0,
      monthSalesCents: 0,
      previousMonthSalesCents: 0,
    })
  })

  it('apura os números da empresa ativa, e só os dela', async () => {
    const r = await resumo()
    // 3 abertos: semana, depois da semana e sem validade. O cancelado não entra.
    expect(r.openQuotes).toBe(3)
    expect(r.openQuotesDueThisWeek).toBe(1)
    // Sem domínio de compras: zero declarado, não medido — ver o cabeçalho.
    expect(r.incomingOrders).toBe(0)
    expect(r.incomingOrdersToday).toBe(0)
    // A abaixo do mínimo e ativa; a inativa e a da uva ficam de fora.
    expect(r.criticalStockItems).toBe(1)
    // 100_00 + 250_00 do mês; o cancelado e o da uva não somam.
    expect(r.monthSalesCents).toBe(35000)
    expect(r.previousMonthSalesCents).toBe(40000)
  })

  it('trocando de empresa, os números trocam junto', async () => {
    await trocarPara(banco.cenario.uva)
    const r = await resumo()
    expect(r.openQuotes).toBe(1)
    expect(r.openQuotesDueThisWeek).toBe(1)
    expect(r.criticalStockItems).toBe(1)
    expect(r.monthSalesCents).toBe(77700)
    expect(r.previousMonthSalesCents).toBe(0)
    await trocarPara(banco.cenario.abacaxi)
  })
})

describe('GET /api/dashboard/agenda', () => {
  it('exige sessão', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/dashboard/agenda?from=${cenario.hoje}&to=${cenario.diaAte}`,
    })
    expect(r.statusCode).toBe(401)
  })

  it('sem from/to é 400 — o contrato os declara obrigatórios', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/dashboard/agenda', headers: { cookie } })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('intervalo invertido é 400, não lista vazia', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/dashboard/agenda?from=${cenario.diaAte}&to=${cenario.hoje}`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('intervalo invertido é 400 também SEM empresa ativa', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'GET',
      url: `/api/dashboard/agenda?from=${cenario.diaAte}&to=${cenario.hoje}`,
      headers: { cookie: semEmpresa },
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('sem empresa ativa devolve [], não erro', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'GET',
      url: `/api/dashboard/agenda?from=${cenario.hoje}&to=${cenario.diaAte}`,
      headers: { cookie: semEmpresa },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toEqual([])
  })

  it('devolve vencimento de orçamento e reunião, em ordem, com contexto', async () => {
    const eventos = await agenda(cenario.hoje, cenario.diaAte)
    // Fora ficam: o telefonema (kind sem cor na agenda), a reunião fora do
    // período, a reunião da uva e o orçamento da uva.
    expect(eventos.map((e) => e.id)).toEqual([
      cenario.reuniaoComParceiro,
      cenario.orcamentoDaSemana.id,
      cenario.reuniaoNoOrcamento,
    ])

    const [reuniao, vencimento, revisao] = eventos as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ]
    expect(reuniao.kind).toBe('meeting')
    expect(reuniao.title).toBe('Reunião com o fornecedor')
    expect(reuniao.context).toBe('Fornecedor da Agenda')
    expect(reuniao.startsAt).toBe(`${deslocar(cenario.hoje, 1)}T12:00:00.000Z`)

    expect(vencimento.kind).toBe('quote')
    expect(vencimento.title).toBe(`Orçamento ${cenario.orcamentoDaSemana.number}`)
    expect(vencimento.context).toBe('Cliente da Semana')
    expect(vencimento.startsAt).toBe(`${deslocar(cenario.hoje, 3)}T12:00:00.000Z`)

    expect(revisao.kind).toBe('meeting')
    expect(revisao.context).toBe('Cliente da Semana')
  })

  it('trocando de empresa, a agenda troca junto', async () => {
    await trocarPara(banco.cenario.uva)
    const eventos = await agenda(cenario.hoje, cenario.diaAte)
    expect(eventos.map((e) => e.kind)).toEqual(['meeting', 'quote'])
    expect(eventos.map((e) => e.title)).toEqual([
      'Reunião da uva',
      expect.stringMatching(/^Orçamento /),
    ])
    await trocarPara(banco.cenario.abacaxi)
  })
})
