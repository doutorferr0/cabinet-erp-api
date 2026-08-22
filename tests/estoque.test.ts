/**
 * `/api/variants/{variantId}/stock-movements` — o kardex pela borda HTTP.
 *
 * O que a bateria de isolamento prova no banco, aqui se prova na costura: o
 * saldo anda na MESMA transação do movimento (ADR-009), o `balanceAfter` é o
 * que o `UPDATE ... RETURNING` devolveu, e o movimento de uma empresa não
 * aparece na outra — a variante é do grupo, o estoque não.
 *
 * **A decisão do user, provada:** movimento numa variante nunca precificada
 * CRIA a linha em `product_tenant` (antes ela só nascia com preço/mínimo). O
 * kardex não pode depender de a empresa ter lembrado de precificar antes —
 * estoque é fato físico, preço é decisão comercial.
 *
 * **Falsificado à mão** (2026-08-18): trocando `subirBanco('nenhuma')` por
 * `'rls-off'`, o caso 2 reprova — o movimento feito na abacaxi aparece na
 * lista da uva. A env `CABINET_SABOTAGEM` NÃO alcança este arquivo (o modo é
 * fixo no argumento); a sabotagem é a troca do argumento, como em
 * `catalogo.test.ts`. Este arquivo não entra na `pnpm test:prova-negativa`:
 * aquele job roda `isolamento.test.ts` e mede a política, não a borda HTTP.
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

type Movimento = {
  id: string
  variantId: string
  delta: number
  balanceAfter: number
  reason: string
  occurredAt: string
  employeeId: string | null
}

type Lista = { rows: Movimento[]; total: number }

async function movimentar(variante: string, delta: number, reason: string): Promise<Movimento> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/variants/${variante}/stock-movements`,
    headers: { cookie },
    payload: { delta, reason },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Movimento
}

async function listar(variante: string, qs = ''): Promise<Lista> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/variants/${variante}/stock-movements${qs}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Lista
}

async function estoqueDa(variante: string, produto: string): Promise<number | null> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/products/${produto}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  const detalhe = r.json() as { variants: Array<{ id: string; stockQty: number | null }> }
  return detalhe.variants.find((v) => v.id === variante)?.stockQty ?? null
}

// --- 1. saldo e kardex andam juntos --------------------------------------------

describe('1. o movimento move o saldo na mesma transação', () => {
  it('dois movimentos em sequência: balanceAfter é o saldo que ficou, e o detalhe reflete', async () => {
    // A variante da uva nasce no seed com estoque 10 NAS DUAS empresas.
    await trocarPara(banco.cenario.abacaxi)

    const entrada = await movimentar(banco.cenario.varianteUva, 5, 'entrada de teste')
    expect(entrada.variantId).toBe(banco.cenario.varianteUva)
    expect(entrada.delta).toBe(5)
    expect(entrada.balanceAfter).toBe(15)
    expect(entrada.employeeId).toBe(pessoas.operador.id)
    expect(typeof entrada.occurredAt).toBe('string')

    const saida = await movimentar(banco.cenario.varianteUva, -3, 'baixa de teste')
    expect(saida.balanceAfter).toBe(12)

    // O efeito colateral tem de aparecer onde o operador lê estoque.
    expect(await estoqueDa(banco.cenario.varianteUva, banco.cenario.produtoUva)).toBe(12)
  })

  it('movimento em variante NUNCA precificada cria a linha em product_tenant', async () => {
    // A decisão do user, declarada no cabeçalho. A `varianteAbacaxi` só foi
    // precificada na abacaxi: vista da uva, não há linha nenhuma em
    // `product_tenant` — o primeiro movimento é quem a cria.
    await trocarPara(banco.cenario.uva)

    const movimento = await movimentar(banco.cenario.varianteAbacaxi, 4, 'primeiro movimento')
    expect(movimento.balanceAfter).toBe(4)

    // A linha nasceu com estoque e SEM preço: uma coisa não espera a outra.
    expect(await estoqueDa(banco.cenario.varianteAbacaxi, banco.cenario.produtoAbacaxi)).toBe(4)
  })
})

// --- 2. o recorte, na borda -----------------------------------------------------

describe('2. o movimento de uma empresa não aparece na outra', () => {
  it('a mesma variante tem kardex e saldo independentes nas duas empresas', async () => {
    // A abacaxi já movimentou a variante da uva duas vezes (caso 1: saldo 12).
    // A uva não fez nenhum — a lista dela começa vazia MESMO com a variante
    // sendo a mesma. Com `rls-off` este caso reprova: o kardex vaza.
    await trocarPara(banco.cenario.uva)
    expect(await listar(banco.cenario.varianteUva)).toEqual({ rows: [], total: 0 })

    // E quando a uva movimenta, o saldo parte do DELA (10 do seed), não do da
    // abacaxi (12 depois dos dois movimentos).
    const daUva = await movimentar(banco.cenario.varianteUva, 1, 'movimento da uva')
    expect(daUva.balanceAfter).toBe(11)

    await trocarPara(banco.cenario.abacaxi)
    const daAbacaxi = await listar(banco.cenario.varianteUva)
    expect(daAbacaxi.total).toBe(2)
    expect(daAbacaxi.rows.map((m) => m.reason)).toEqual(['entrada de teste', 'baixa de teste'])
  })
})

// --- 3. a listagem --------------------------------------------------------------

describe('3. a listagem é a fronteira de sempre', () => {
  it('pagina corta e o total continua inteiro', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // A variante da uva tem 2 movimentos na abacaxi (caso 1).
    const pagina = await listar(banco.cenario.varianteUva, '?pageSize=1&page=2')
    expect(pagina.rows).toHaveLength(1)
    expect(pagina.total).toBe(2)
  })

  it('ordem padrão é cronológica; `sortDesc` inverte', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const cronologica = await listar(banco.cenario.varianteUva)
    const invertida = await listar(banco.cenario.varianteUva, '?sortDesc=true')
    expect(cronologica.rows.map((m) => m.id)).toEqual(invertida.rows.map((m) => m.id).reverse())
  })

  it('`sortBy` fora da whitelist é 400', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements?sortBy=tenant_id`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('`pageSize` acima de 100 é 400, não aparado', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements?pageSize=101`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('variante inexistente na LISTA é 200 vazio — o contrato não declara 404 nela', async () => {
    await trocarPara(banco.cenario.abacaxi)
    expect(await listar(UUID_QUE_NAO_EXISTE)).toEqual({ rows: [], total: 0 })
  })
})

// --- 4. as recusas ---------------------------------------------------------------

describe('4. o que o movimento recusa, e com que código', () => {
  it('variante inexistente no CREATE é 404', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${UUID_QUE_NAO_EXISTE}/stock-movements`,
      headers: { cookie },
      payload: { delta: 1, reason: 'tanto faz' },
    })
    expect(r.statusCode).toBe(404)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:nao-encontrado' })
  })

  it('delta null e reason vazio são 400 com fields[]', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: null, reason: '  ' },
    })
    expect(r.statusCode).toBe(400)
    const corpo = r.json() as { fields: Array<{ path: string }> }
    expect(corpo.fields.map((f) => f.path).sort()).toEqual(['delta', 'reason'])
  })

  it('sem empresa ativa: lista vazia na leitura, 409 na escrita', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    const lista = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const escrita = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie: semEmpresa },
      payload: { delta: 1, reason: 'tanto faz' },
    })
    expect(escrita.statusCode).toBe(409)
    expect(escrita.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('sem cookie é 401; precisando trocar a senha é 403', async () => {
    const semSessao = await app.inject({
      method: 'GET',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
    })
    expect(semSessao.statusCode).toBe(401)

    const bloqueado = await entrar(pessoas.trocaSenha.email)
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie: bloqueado },
      payload: { delta: 1, reason: 'tanto faz' },
    })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:senha-precisa-trocar' })
  })
})

// --- 5. a dimensão DEPÓSITO (0030) ----------------------------------------------

/**
 * Uma empresa NOVA, criada depois da migração e sem depósito nenhum.
 *
 * É esse o estado que o backfill da `0030` não alcança — ele cria o `PRINCIPAL`
 * de quem já existia — e é exatamente por isso que a criação sob demanda existe
 * (decisão do user, item 3). Semear o depósito aqui esconderia o caso.
 */
async function empresaSemDeposito(): Promise<string> {
  const { rows: orgs } = await banco.dono.query<{ id: string }>('SELECT id FROM organizations')
  const marca = Math.random().toString(36).slice(2, 8)
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO tenants (organization_id, code, name, cnpj, features)
     VALUES ($1, $2, 'Figo Iluminação', $3, ARRAY[]::text[]) RETURNING id`,
    [orgs[0]?.id, `FIG-${marca}`, `33${marca.padEnd(12, '0').slice(0, 12)}`],
  )
  const figo = rows[0]?.id as string
  await comEmpresa(banco.dono, figo, async (cliente) => {
    await cliente.query(
      `INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1, $2, 'admin')`,
      [figo, pessoas.operador.id],
    )
  })
  return figo
}

type Deposito = { id: string; code: string; is_default: boolean }

async function depositosDe(empresa: string): Promise<Deposito[]> {
  return comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<Deposito>(
      'SELECT id, code, is_default FROM stock_locations ORDER BY code',
    )
    return rows
  })
}

async function somaDosDepositos(empresa: string, variante: string): Promise<number> {
  return comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ soma: string | null }>(
      'SELECT sum(qty) AS soma FROM stock_balances WHERE variant_id = $1',
      [variante],
    )
    return Number(rows[0]?.soma ?? 0)
  })
}

describe('5. o saldo é do DEPÓSITO, e o depósito nasce sozinho', () => {
  let figo: string

  it('empresa sem depósito nenhum: o PRIMEIRO movimento cria o PRINCIPAL', async () => {
    // A `0030` dá `PRINCIPAL` a quem já existia; esta empresa nasceu depois.
    // Sem a criação sob demanda, o movimento morreria em violação de NOT NULL —
    // e o operador veria 500 num caminho que ele não tem como destravar, porque
    // não existe rota de depósito no contrato.
    figo = await empresaSemDeposito()
    expect(await depositosDe(figo)).toEqual([])

    await trocarPara(figo)
    const primeiro = await movimentar(banco.cenario.varianteUva, 7, 'primeiro da figo')

    const depositos = await depositosDe(figo)
    expect(depositos).toHaveLength(1)
    expect(depositos[0]?.code).toBe('PRINCIPAL')
    expect(depositos[0]?.is_default).toBe(true)
    // Saldo do depósito recém-criado: parte de zero, não do saldo de ninguém.
    expect(primeiro.balanceAfter).toBe(7)
  })

  it('`balanceAfter` é o saldo do DEPÓSITO, não o total da empresa', async () => {
    // O caso que mede a decisão 2 do user, e ele só é possível com DOIS
    // depósitos: enquanto houver um só, "saldo do local" e "total" são o mesmo
    // número, e um teste sobre eles passaria com qualquer das duas semânticas.
    //
    // O SHOWROOM entra pelo banco porque `/api/stock-locations` ainda não existe
    // no contrato (web#291 aberta) — o que se mede aqui é a conta do kardex, não
    // uma rota.
    await comEmpresa(banco.runtime, figo, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO stock_locations (tenant_id, code, name)
         VALUES ($1, 'SHOWROOM', 'Showroom') RETURNING id`,
        [figo],
      )
      await cliente.query(
        `INSERT INTO stock_balances (tenant_id, location_id, variant_id, qty)
         VALUES ($1, $2, $3, 100)`,
        [figo, rows[0]?.id, banco.cenario.varianteUva],
      )
      // O total da empresa acompanha — é o que teria acontecido se as 100 peças
      // tivessem entrado pelo kardex daquele local.
      await cliente.query(
        'UPDATE product_tenant SET stock_qty = stock_qty + 100 WHERE variant_id = $1',
        [banco.cenario.varianteUva],
      )
    })

    await trocarPara(figo)
    const movimento = await movimentar(banco.cenario.varianteUva, 3, 'entrada no principal')

    // 7 + 3 no PRINCIPAL. Se `balanceAfter` fosse o total, seria 110.
    expect(movimento.balanceAfter).toBe(10)
    // E o total da empresa É 110 — os dois números existem e são diferentes.
    expect(await estoqueDa(banco.cenario.varianteUva, banco.cenario.produtoUva)).toBe(110)
  })

  it('a soma dos depósitos bate com o total do produto — a reconciliação do ADR-009', async () => {
    // Os dois caches, conferidos um contra o outro. Divergiu = fraude ou bug,
    // nunca rotina: é a frase do ADR-009 virando asserção.
    const soma = await somaDosDepositos(figo, banco.cenario.varianteUva)
    const total = await estoqueDa(banco.cenario.varianteUva, banco.cenario.produtoUva)

    expect(soma).toBe(110)
    expect(soma).toBe(total)
  })

  it('`occurredAt` do 201 é ISO 8601 — o Drizzle devolve texto do Postgres', async () => {
    // A escrita passou para o Drizzle, e o schema gerado declara `timestamptz`
    // com `mode: 'string'`: o valor chega como `2026-08-22 13:20:00+00`, com
    // ESPAÇO no lugar do `T`. Sem a normalização de `paraIso`, o 201 responderia
    // num formato que o contrato não declara — e o front que faz `new Date()`
    // sobre ele só descobriria em runtime.
    await trocarPara(banco.cenario.abacaxi)
    const movimento = await movimentar(banco.cenario.varianteUva, 1, 'formato da data')

    expect(movimento.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(Number.isNaN(new Date(movimento.occurredAt).getTime())).toBe(false)
  })
})
