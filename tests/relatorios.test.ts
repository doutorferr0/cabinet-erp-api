/**
 * `/api/reports/*` — os dez relatórios de gestão, conferidos contra CONTA FEITA
 * À MÃO sobre um cenário semeado.
 *
 * ## Por que o cenário tem números feios de propósito
 *
 * Todo valor daqui foi escolhido para que a conta certa e a conta errada dessem
 * resultados DIFERENTES. Se a chapa e o puxador vendessem o mesmo, trocar um
 * pelo outro na curva ABC passaria verde; se os dois pedidos de março tivessem
 * um item cada, o `count(DISTINCT order_id)` do produto vendido seria
 * indistinguível de `count(*)`. Os números estão escritos no cabeçalho de cada
 * caso, na forma em que foram somados — quem alterar o seed tem de refazer a
 * soma ali, e é isso que impede o teste de virar "o que o código devolve".
 *
 * ## O cenário (empresa ABACAXI)
 *
 * | pedido | emissão    | atendente | profissional | itens                                    |
 * |--------|------------|-----------|--------------|------------------------------------------|
 * | #1     | 2026-03-10 | Ana       | Studio P     | Chapa 10 × R$100 · Puxador 20 × R$10      |
 * | #2     | 2026-03-20 | Ana       | —            | Chapa 5 × R$100                           |
 * | #3     | 2026-04-05 | Bruno     | Studio P     | Dobradiça 100 × R$3                       |
 * | #4     | 2026-03-15 | Ana       | —            | CANCELADO — não entra em conta nenhuma     |
 *
 * Mais 4 orçamentos ativos de Ana em março (o denominador da conversão) e 1
 * orçamento com 25 chapas (o confronto com o estoque).
 *
 * ## O que cada caso mede, além do número
 *
 * O caso da UVA prova o isolamento onde ele é mais fácil de perder: o relatório
 * agrega, e agregação vazada não aparece como linha estranha — aparece como
 * número maior, que ninguém confere. Com `subirBanco('rls-off')` esses casos
 * reprovam.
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
  ana: string
  bruno: string
  studio: string
  fornecedor: string
  chapa: string
  puxador: string
  dobradica: string
  parada: string
  aniversariante: string
}

/** O mês inteiro de março de 2026, que é o recorte da maioria dos casos. */
const MARCO = { from: '2026-03-01', to: '2026-03-31' }

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
  cenario = await semearCenario()
}, 180_000)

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

/** GET num relatório, já com a sessão e a empresa ativa. */
async function ler(caminho: string, params: Record<string, string | number | boolean> = {}) {
  const busca = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string]),
  ).toString()
  const r = await app.inject({
    method: 'GET',
    url: `/api/reports/${caminho}${busca ? `?${busca}` : ''}`,
    headers: { cookie },
  })
  return { status: r.statusCode, corpo: JSON.parse(r.body || '{}'), cru: r.body }
}

async function semearCenario(): Promise<Cenario> {
  const abacaxi = banco.cenario.abacaxi
  const uva = banco.cenario.uva

  // Os dois atendentes. `employees` é da ORGANIZAÇÃO — sem `tenant_id` — e é por
  // isso que o vínculo é que decide onde eles aparecem.
  const criarPessoa = async (nome: string, email: string) => {
    const { rows } = await banco.dono.query<{ id: string }>(
      `INSERT INTO employees (email, name, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [email, nome],
    )
    return rows[0]?.id as string
  }
  const ana = await criarPessoa('Ana Vendas', 'ana@relatorios.test')
  const bruno = await criarPessoa('Bruno Vendas', 'bruno@relatorios.test')

  const criarParceiro = async (
    nome: string,
    papeis: { cliente?: boolean; fornecedor?: boolean; profissional?: boolean },
    nascimento: string | null,
    fone: string | null,
  ) => {
    const { rows } = await banco.dono.query<{ id: string }>(
      `INSERT INTO partners (legal_name, is_customer, is_supplier, is_professional, birth_date, mobile_phone)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        nome,
        papeis.cliente ?? false,
        papeis.fornecedor ?? false,
        papeis.profissional ?? false,
        nascimento,
        fone,
      ],
    )
    const id = rows[0]?.id as string
    await comEmpresa(banco.dono, abacaxi, async (c) => {
      await c.query('INSERT INTO partner_tenant (tenant_id, partner_id) VALUES ($1, $2)', [
        abacaxi,
        id,
      ])
    })
    return id
  }

  const cliente = await criarParceiro('Cliente do Relatório', { cliente: true }, null, null)
  const studio = await criarParceiro('Studio P Arquitetura', { profissional: true }, null, null)
  const fornecedor = await criarParceiro('Fornecedor Chapas', { fornecedor: true }, null, null)
  // O aniversariante: 12 de MAIO de 1990. A idade conferida é a que ele COMPLETA
  // em 2026 — 36 —, e não a de hoje.
  const aniversariante = await criarParceiro(
    'Cliente Aniversariante',
    { cliente: true },
    '1990-05-12',
    '11999990000',
  )
  // Aniversariante da UVA: mesmo mês, e não pode aparecer na lista da abacaxi.
  const { rows: daUva } = await banco.dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_customer, birth_date) VALUES ($1, true, '1990-05-20') RETURNING id`,
    ['Cliente da Uva'],
  )
  await comEmpresa(banco.dono, uva, async (c) => {
    await c.query('INSERT INTO partner_tenant (tenant_id, partner_id) VALUES ($1, $2)', [
      uva,
      daUva[0]?.id,
    ])
  })

  // Produtos e variantes: da ORGANIZAÇÃO. O saldo e o preço é que são por empresa.
  const criarVariante = async (codigo: string, descricao: string) => {
    const { rows: p } = await banco.dono.query<{ id: string }>(
      `INSERT INTO products (code, description) VALUES ($1, $2) RETURNING id`,
      [codigo, descricao],
    )
    const { rows: v } = await banco.dono.query<{ id: string }>(
      `INSERT INTO product_variants (product_id, finish, size) VALUES ($1, '', '') RETURNING id`,
      [p[0]?.id],
    )
    return v[0]?.id as string
  }
  const chapa = await criarVariante('REL-CHAPA', 'Chapa MDF')
  const puxador = await criarVariante('REL-PUX', 'Puxador Alumínio')
  const dobradica = await criarVariante('REL-DOB', 'Dobradiça')
  const parada = await criarVariante('REL-PARADA', 'Peça Encalhada')

  await comEmpresa(banco.dono, abacaxi, async (c) => {
    // **O estoque da abacaxi passa a ser SÓ o deste cenário.** O `subirBanco`
    // semeia um produto por empresa para as baterias de isolamento, e ele
    // entraria em toda soma daqui — o total valorizado subiria de 52.000 para
    // 1.070.000 e a conta feita à mão deixaria de poder ser conferida. Apagar é
    // seguro porque o container é desta bateria e de mais ninguém, e o DELETE
    // roda DENTRO de `comEmpresa`: a política garante que ele não alcança a uva,
    // que continua com o dela para o caso de isolamento.
    await c.query('DELETE FROM product_tenant WHERE tenant_id = $1', [abacaxi])

    // Estoque: chapa 10 a R$50 · dobradiça 4 SEM PREÇO · parada 2 a R$10 com
    // mínimo 5 (abaixo do mínimo) · puxador ZERO (só aparece com includeZero).
    const saldo = async (variante: string, qtd: string, preco: number | null, minimo: string) => {
      await c.query(
        `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
         VALUES ($1, $2, $3, $4, $5)`,
        [abacaxi, variante, preco, qtd, minimo],
      )
    }
    await saldo(chapa, '10', 5000, '0')
    await saldo(dobradica, '4', null, '0')
    await saldo(parada, '2', 1000, '5')
    await saldo(puxador, '0', 500, '0')

    const criarPedido = async (
      emissao: string | null,
      atendente: string | null,
      profissional: string | null,
      situacao: string,
      total: number,
    ) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO orders (tenant_id, customer_id, customer_name, issued_at,
                             salesperson_id, professional_id, status, total_cents)
         VALUES ($1, $2, 'Cliente do Relatório', $3, $4, $5, $6, $7) RETURNING id`,
        [abacaxi, cliente, emissao, atendente, profissional, situacao, total],
      )
      return rows[0]?.id as string
    }
    const item = async (
      pedido: string,
      linha: number,
      variante: string | null,
      descricao: string,
      qtd: string,
      unitario: number,
      total: number,
      forn: string | null,
      grupo: string | null,
      tipoDePeca: string | null,
    ) => {
      await c.query(
        `INSERT INTO order_items (tenant_id, order_id, line_number, variant_id, description,
                                  quantity, unit_price_cents, total_cents,
                                  supplier_id, supplier_name, product_group, piece_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          abacaxi,
          pedido,
          linha,
          variante,
          descricao,
          qtd,
          unitario,
          total,
          forn,
          forn === null ? null : 'Fornecedor Chapas',
          grupo,
          tipoDePeca,
        ],
      )
    }

    const p1 = await criarPedido('2026-03-10', ana, studio, 'active', 120_000)
    await item(p1, 1, chapa, 'Chapa MDF', '10', 10_000, 100_000, fornecedor, 'PAINEL', 'CHAPA')
    await item(p1, 2, puxador, 'Puxador Alumínio', '20', 1_000, 20_000, null, 'FERRAGEM', 'PUXADOR')

    const p2 = await criarPedido('2026-03-20', ana, null, 'active', 50_000)
    await item(p2, 1, chapa, 'Chapa MDF', '5', 10_000, 50_000, fornecedor, 'PAINEL', 'CHAPA')

    const p3 = await criarPedido('2026-04-05', bruno, studio, 'active', 30_000)
    await item(p3, 1, dobradica, 'Dobradiça', '100', 300, 30_000, fornecedor, 'FERRAGEM', 'DOBRA')

    // CANCELADO, e com valor grande: se entrar em qualquer conta, o número
    // estoura de um jeito impossível de confundir com arredondamento.
    const p4 = await criarPedido('2026-03-15', ana, studio, 'cancelled', 999_000)
    await item(p4, 1, chapa, 'Chapa MDF', '99', 10_000, 999_000, fornecedor, 'PAINEL', 'CHAPA')

    // Sem data de emissão: fica de fora de todo período, por decisão declarada.
    const p5 = await criarPedido(null, ana, null, 'active', 777_000)
    await item(p5, 1, chapa, 'Chapa MDF', '77', 10_000, 777_000, fornecedor, 'PAINEL', 'CHAPA')

    // Quatro orçamentos ATIVOS de Ana em março — o denominador da conversão.
    for (let i = 0; i < 4; i++) {
      await c.query(
        `INSERT INTO quotes (tenant_id, customer_id, customer_name, issued_at,
                             salesperson_id, status, total_cents)
         VALUES ($1, $2, 'Cliente do Relatório', '2026-03-05', $3, 'active', 10000)`,
        [abacaxi, cliente, ana],
      )
    }
    // O orçamento do confronto com o estoque: 25 chapas contra 10 em casa.
    const { rows: orc } = await c.query<{ id: string }>(
      `INSERT INTO quotes (tenant_id, customer_id, customer_name, issued_at, status, total_cents)
       VALUES ($1, $2, 'Cliente do Relatório', '2026-03-08', 'active', 250000) RETURNING id`,
      [abacaxi, cliente],
    )
    await c.query(
      `INSERT INTO quote_items (tenant_id, quote_id, line_number, variant_id, description,
                                quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Chapa MDF', '25', 10000, 250000)`,
      [abacaxi, orc[0]?.id, chapa],
    )
  })

  // A UVA vende MUITO no mesmo período. Nenhum número da abacaxi pode senti-la.
  await comEmpresa(banco.dono, uva, async (c) => {
    const { rows: pv } = await c.query<{ id: string }>(
      `INSERT INTO partners (legal_name, is_customer) VALUES ('Cliente da Uva 2', true) RETURNING id`,
    )
    await c.query('INSERT INTO partner_tenant (tenant_id, partner_id) VALUES ($1, $2)', [
      uva,
      pv[0]?.id,
    ])
    const { rows: o } = await c.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, issued_at, status, total_cents)
       VALUES ($1, $2, 'Cliente da Uva 2', '2026-03-12', 'active', 5000000) RETURNING id`,
      [uva, pv[0]?.id],
    )
    await c.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, description,
                                quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, 'Chapa MDF', '500', 10000, 5000000)`,
      [uva, o[0]?.id],
    )
  })

  return { ana, bruno, studio, fornecedor, chapa, puxador, dobradica, parada, aniversariante }
}

// ============================================================ curva ABC =====

describe('curva ABC', () => {
  /**
   * MARÇO, somado à mão:
   *   Chapa    = 100.000 + 50.000 = 150.000 centavos, 15 unidades
   *   Puxador  =            20.000 centavos, 20 unidades
   *   TOTAL    = 170.000
   *
   * Fatias: chapa 150000/170000 = 88,2353% · puxador 20000/170000 = 11,7647%.
   * Acumulados (ordem canônica, faturamento desc): 88,2353% e 100,0000%.
   *
   * Classes, pelo acumulado EXCLUSIVO contra 80% de 170.000 = 136.000:
   *   Chapa   → exclusivo 0        < 136.000  → A
   *   Puxador → exclusivo 150.000 ≥ 136.000, e < 161.500 (95%) → B
   */
  it('classifica pelo acumulado, e o item que CRUZA o corte fecha a classe', async () => {
    const { status, corpo, cru } = await ler('abc-curve', MARCO)
    expect(status, cru).toBe(200)

    expect(corpo.total).toBe(2)
    expect(corpo.summary).toEqual({
      revenueCents: 170_000,
      classACount: 1,
      classBCount: 1,
      classCCount: 0,
    })

    const [chapa, puxador] = corpo.rows
    expect(chapa.description).toBe('Chapa MDF')
    expect(chapa.revenueCents).toBe(150_000)
    expect(chapa.quantity).toBe('15.000')
    expect(chapa.sharePercent).toBe('88.2353')
    expect(chapa.cumulativePercent).toBe('88.2353')
    expect(chapa.abcClass).toBe('A')

    expect(puxador.revenueCents).toBe(20_000)
    expect(puxador.cumulativePercent).toBe('100.0000')
    // O puxador CRUZA o corte de 80% — e é B, não A: quem fecha a classe é o
    // item cujo acumulado ANTERIOR ainda não a tinha alcançado.
    expect(puxador.abcClass).toBe('B')
  })

  it('o cancelado e o sem emissão ficam de fora — os dois valem mais que o cenário todo', async () => {
    const { corpo } = await ler('abc-curve', MARCO)
    // 999.000 do cancelado e 777.000 do sem-emissão contra 170.000 do total: se
    // qualquer um entrasse, não haveria como confundir com erro de soma.
    expect(corpo.summary.revenueCents).toBe(170_000)
  })

  it('o acumulado NÃO muda quando a página é reordenada', async () => {
    // A curva é calculada sobre o período inteiro, antes de paginar. Ordenar por
    // descrição não pode transformá-la num acumulado alfabético.
    const { corpo } = await ler('abc-curve', { ...MARCO, sortBy: 'description' })
    const porNome = Object.fromEntries(
      corpo.rows.map((l: { description: string; cumulativePercent: string; abcClass: string }) => [
        l.description,
        [l.cumulativePercent, l.abcClass],
      ]),
    )
    expect(porNome['Chapa MDF']).toEqual(['88.2353', 'A'])
    expect(porNome['Puxador Alumínio']).toEqual(['100.0000', 'B'])
  })

  it('a UVA vendeu 5.000.000 no mesmo mês e não entra em nada', async () => {
    const { corpo } = await ler('abc-curve', MARCO)
    expect(corpo.summary.revenueCents).toBe(170_000)
    expect(corpo.rows.map((l: { description: string }) => l.description)).not.toContain(
      'Chapa MDF da Uva',
    )
  })
})

// ====================================================== produto vendido =====

describe('produto vendido', () => {
  /**
   * MARÇO: chapa 15 un / 150.000 em DOIS pedidos · puxador 20 un / 20.000 em UM.
   * Somas: quantidade 35, faturamento 170.000.
   */
  it('soma quantidade, valor e em quantos PEDIDOS distintos o item apareceu', async () => {
    const { status, corpo, cru } = await ler('products-sold', MARCO)
    expect(status, cru).toBe(200)

    expect(corpo.summary).toEqual({ quantity: '35.000', revenueCents: 170_000 })
    const [chapa, puxador] = corpo.rows
    expect([chapa.description, chapa.quantity, chapa.revenueCents, chapa.orderCount]).toEqual([
      'Chapa MDF',
      '15.000',
      150_000,
      2,
    ])
    expect(puxador.orderCount).toBe(1)
    expect(chapa.pieceType).toBe('CHAPA')
  })

  it('trocar o eixo troca o pódio — é a pergunta mudando, não a apresentação', async () => {
    const porValor = await ler('products-sold', {
      ...MARCO,
      sortBy: 'revenueCents',
      sortDesc: true,
    })
    const porQtd = await ler('products-sold', { ...MARCO, sortBy: 'quantity', sortDesc: true })
    expect(porValor.corpo.rows[0].description).toBe('Chapa MDF')
    // 20 puxadores contra 15 chapas: quem lidera em quantidade não é quem paga a
    // conta, e é exatamente por isso que o relatório publica os dois eixos.
    expect(porQtd.corpo.rows[0].description).toBe('Puxador Alumínio')
  })

  it('filtra por fornecedor e por grupo pelo valor CONGELADO na linha', async () => {
    const porGrupo = await ler('products-sold', { ...MARCO, productGroup: 'FERRAGEM' })
    expect(porGrupo.corpo.rows).toHaveLength(1)
    expect(porGrupo.corpo.rows[0].description).toBe('Puxador Alumínio')
    expect(porGrupo.corpo.summary.revenueCents).toBe(20_000)

    const porFornecedor = await ler('products-sold', { ...MARCO, supplierId: cenario.fornecedor })
    expect(porFornecedor.corpo.rows).toHaveLength(1)
    expect(porFornecedor.corpo.summary.revenueCents).toBe(150_000)
  })
})

// ================================================ comparativo de vendas =====

describe('comparativo de vendas', () => {
  /**
   * Março a maio, por MÊS:
   *   2026-03 → 2 pedidos, 170.000, sem anterior DENTRO do recorte
   *   2026-04 → 1 pedido,   30.000, anterior 170.000 → delta −140.000 (−82,3529%)
   *   2026-05 → 0 pedidos,       0, anterior  30.000 → delta  −30.000 (−100,0000%)
   */
  it('a série vem preenchida, e o mês SEM venda aparece com zero', async () => {
    const { status, corpo, cru } = await ler('sales-comparison', {
      from: '2026-03-01',
      to: '2026-05-31',
      granularity: 'month',
    })
    expect(status, cru).toBe(200)

    expect(corpo.total).toBe(3)
    expect(corpo.summary).toEqual({ revenueCents: 200_000, orderCount: 3 })

    const [marco, abril, maio] = corpo.rows
    expect([marco.bucket, marco.label, marco.orderCount, marco.revenueCents]).toEqual([
      '2026-03',
      'março/2026',
      2,
      170_000,
    ])
    expect(marco.previousRevenueCents).toBeNull()
    expect(marco.deltaPercent).toBeNull()

    expect([abril.revenueCents, abril.previousRevenueCents, abril.deltaCents]).toEqual([
      30_000, 170_000, -140_000,
    ])
    expect(abril.deltaPercent).toBe('-82.3529')

    // Maio não teve venda e AINDA ASSIM tem linha: buraco na série é informação,
    // e omiti-lo faria o gráfico ligar abril em junho.
    expect([maio.bucket, maio.revenueCents, maio.previousRevenueCents]).toEqual([
      '2026-05',
      0,
      30_000,
    ])
  })

  it('trimestre e semestre existem, e o semestre não é `quarter / 2`', async () => {
    const tri = await ler('sales-comparison', {
      from: '2026-01-01',
      to: '2026-12-31',
      granularity: 'quarter',
    })
    expect(tri.corpo.rows[0].bucket).toBe('2026-Q1')
    expect(tri.corpo.rows.map((l: { bucket: string }) => l.bucket)).toEqual([
      '2026-Q1',
      '2026-Q2',
      '2026-Q3',
      '2026-Q4',
    ])

    const sem = await ler('sales-comparison', {
      from: '2026-01-01',
      to: '2026-12-31',
      granularity: 'semester',
    })
    expect(
      sem.corpo.rows.map((l: { bucket: string; label: string }) => [l.bucket, l.label]),
    ).toEqual([
      ['2026-S1', '1º semestre de 2026'],
      ['2026-S2', '2º semestre de 2026'],
    ])
    // Todo o faturamento é do primeiro semestre.
    expect(sem.corpo.rows[0].revenueCents).toBe(200_000)
    expect(sem.corpo.rows[1].revenueCents).toBe(0)
  })
})

// =========================================== demonstrativo por atendente ====

describe('demonstrativo por atendente', () => {
  /**
   * Março: Ana emitiu 4 orçamentos ativos e fechou 2 pedidos, 170.000 →
   * conversão 2/4 = 50,0000%, ticket 170.000/2 = 85.000.
   * Abril: Bruno, 1 pedido de 30.000 e NENHUM orçamento → conversão NULA.
   *
   * O QUINTO orçamento de março — o do confronto com o estoque — nasce SEM
   * atendente, e por isso vira uma linha PRÓPRIA ("Sem atendente"), não uma
   * quinta unidade na conta da Ana. São três linhas no período, e a linha sem
   * atendente existe de propósito: sem ela, a soma das linhas não bateria com o
   * `summary`, que conta os cinco.
   */
  it('orçamento e pedido na mesma linha; sem orçamento a conversão é NULA, não 0%', async () => {
    const { status, corpo, cru } = await ler('salesperson-performance', {
      from: '2026-03-01',
      to: '2026-04-30',
      granularity: 'month',
    })
    expect(status, cru).toBe(200)

    const ana = corpo.rows.find(
      (l: { salespersonName: string }) => l.salespersonName === 'Ana Vendas',
    )
    expect([ana.bucket, ana.quoteCount, ana.orderCount, ana.revenueCents]).toEqual([
      '2026-03',
      4,
      2,
      170_000,
    ])
    expect(ana.conversionPercent).toBe('50.0000')
    expect(ana.averageTicketCents).toBe(85_000)

    const bruno = corpo.rows.find(
      (l: { salespersonName: string }) => l.salespersonName === 'Bruno Vendas',
    )
    expect([bruno.bucket, bruno.orderCount, bruno.revenueCents]).toEqual(['2026-04', 1, 30_000])
    // Nulo, e não `0`: 0% diria "não converteu nada" a quem não tentou nada.
    expect(bruno.conversionPercent).toBeNull()

    // O orçamento sem atendente não some, nem é somado à Ana: vira linha própria,
    // com o rótulo escolhido pelo SERVIDOR.
    const sem = corpo.rows.find((l: { salespersonId: string | null }) => l.salespersonId === null)
    expect([sem.salespersonName, sem.quoteCount, sem.orderCount]).toEqual(['Sem atendente', 1, 0])
    expect(corpo.total).toBe(3)
  })

  it('o `summary` é do período e não da página', async () => {
    const { corpo } = await ler('salesperson-performance', {
      from: '2026-03-01',
      to: '2026-04-30',
      granularity: 'month',
      pageSize: 1,
    })
    expect(corpo.rows).toHaveLength(1)
    // Uma linha na página, o período inteiro no resumo: 5 orçamentos (os 4 da Ana
    // mais o sem atendente), 3 pedidos, 200.000 — conversão 3/5 = 60%.
    expect(corpo.summary).toEqual({
      revenueCents: 200_000,
      orderCount: 3,
      quoteCount: 5,
      conversionPercent: '60.0000',
    })
    // Três linhas no período: Ana/março, Bruno/abril e a sem atendente/março.
    expect(corpo.total).toBe(3)
  })
})

// ================================================ ranking de profissional ===

describe('ranking de profissional', () => {
  /**
   * Studio P indicou o pedido #1 (120.000, março) e o #3 (30.000, abril):
   * 2 pedidos, 150.000, ticket 75.000, última venda 2026-04-05.
   * O pedido #2 não tem profissional e não entra — nem na linha, nem no resumo.
   */
  it('soma só o que foi indicado, e o resumo diz isso', async () => {
    const { status, corpo, cru } = await ler('professional-ranking', {
      from: '2026-03-01',
      to: '2026-04-30',
    })
    expect(status, cru).toBe(200)

    expect(corpo.rows).toHaveLength(1)
    const [studio] = corpo.rows
    expect([studio.professionalName, studio.orderCount, studio.revenueCents]).toEqual([
      'Studio P Arquitetura',
      2,
      150_000,
    ])
    expect(studio.averageTicketCents).toBe(75_000)
    expect(studio.lastSaleAt).toBe('2026-04-05')

    // 150.000 e não 200.000: o pedido sem profissional está fora dos dois.
    expect(corpo.summary).toEqual({ revenueCents: 150_000, orderCount: 2 })
  })
})

// ========================================= movimentação por fornecedor ======

describe('movimentação por fornecedor', () => {
  /**
   * Março: o fornecedor tem as duas linhas de chapa — 15 un, 150.000, 2 linhas,
   * 2 pedidos, 1 produto. O puxador não tem fornecedor e vira a linha "sem".
   */
  it('agrega pelo fornecedor congelado na linha, e a linha SEM fornecedor aparece', async () => {
    const { status, corpo, cru } = await ler('supplier-movement', MARCO)
    expect(status, cru).toBe(200)

    expect(corpo.summary).toEqual({ quantity: '35.000', revenueCents: 170_000 })
    const forn = corpo.rows.find(
      (l: { supplierName: string }) => l.supplierName === 'Fornecedor Chapas',
    )
    expect([
      forn.quantity,
      forn.revenueCents,
      forn.lineCount,
      forn.orderCount,
      forn.productCount,
    ]).toEqual(['15.000', 150_000, 2, 2, 1])

    const sem = corpo.rows.find((l: { supplierId: string | null }) => l.supplierId === null)
    // O servidor escolhe o rótulo: nulo faria cada tela inventar o seu, e omitir
    // a linha faria a soma das linhas não bater com o resumo.
    expect(sem.supplierName).toBe('Sem fornecedor informado')
    expect(sem.revenueCents).toBe(20_000)
  })
})

// ============================================== estoque atual valorizado ====

describe('estoque atual valorizado', () => {
  /**
   * Saldo da abacaxi: chapa 10 × R$50 = 50.000 · parada 2 × R$10 = 2.000 (abaixo
   * do mínimo 5) · dobradiça 4 SEM PREÇO · puxador ZERO (fora por padrão).
   * Total valorizado = 52.000 sobre 3 itens, 1 abaixo do mínimo, 1 sem preço.
   */
  it('item SEM preço vale desconhecido, fica fora do total, e o resumo o conta', async () => {
    const { status, corpo, cru } = await ler('stock-valuation')
    expect(status, cru).toBe(200)

    expect(corpo.valuationBasis).toBe('sale_price')
    expect(corpo.summary).toEqual({
      valueCents: 52_000,
      itemCount: 3,
      belowMinimumCount: 1,
      withoutPriceCount: 1,
    })

    const dobra = corpo.rows.find((l: { description: string }) => l.description === 'Dobradiça')
    expect(dobra.unitPriceCents).toBeNull()
    // Nulo e não zero: item sem preço não vale zero, vale desconhecido — e somar
    // zero esconderia o buraco de cadastro que o relatório é bom para achar.
    expect(dobra.valueCents).toBeNull()

    const parada = corpo.rows.find(
      (l: { description: string }) => l.description === 'Peça Encalhada',
    )
    expect([parada.valueCents, parada.belowMinimum]).toEqual([2_000, true])
  })

  it('saldo zero fica de fora por padrão, e entra quando se pede', async () => {
    const padrao = await ler('stock-valuation')
    const nomes = (c: { rows: Array<{ description: string }> }) => c.rows.map((l) => l.description)
    expect(nomes(padrao.corpo)).not.toContain('Puxador Alumínio')

    const comZero = await ler('stock-valuation', { includeZero: true })
    expect(nomes(comZero.corpo)).toContain('Puxador Alumínio')
    expect(comZero.corpo.summary.itemCount).toBe(4)
  })

  it('`belowMinimumOnly` é a lista de compras', async () => {
    const { corpo } = await ler('stock-valuation', { belowMinimumOnly: true })
    expect(corpo.rows).toHaveLength(1)
    expect(corpo.rows[0].description).toBe('Peça Encalhada')
  })
})

// ===================================== quantidade / dias sem venda ==========

describe('dias sem venda', () => {
  it('quem NUNCA vendeu tem dias NULO — não um número gigante — e fica no fim', async () => {
    const { status, corpo, cru } = await ler('stock-aging')
    expect(status, cru).toBe(200)

    const parada = corpo.rows.find(
      (l: { description: string }) => l.description === 'Peça Encalhada',
    )
    expect(parada.lastSaleAt).toBeNull()
    // "nunca" e "há quatro anos" são perguntas diferentes: o item que nunca
    // vendeu pode ter entrado ontem.
    expect(parada.daysWithoutSale).toBeNull()

    const chapa = corpo.rows.find((l: { description: string }) => l.description === 'Chapa MDF')
    // A última venda da chapa é o pedido #2, e não o #1: `max(issued_at)`.
    expect(chapa.lastSaleAt).toBe('2026-03-20')

    // A ordenação padrão é `daysWithoutSale` decrescente com nulos no FIM.
    const ultima = corpo.rows[corpo.rows.length - 1]
    expect(ultima.daysWithoutSale).toBeNull()
  })

  it('`minDaysWithoutSale` filtra os que venderam e NUNCA descarta quem não vendeu', async () => {
    const { corpo } = await ler('stock-aging', { minDaysWithoutSale: 999_999 })
    // Nenhum item vendido está parado há 999.999 dias — sobra só quem nunca
    // vendeu, que entra sempre. Filtrá-lo fora por `NULL` faria o pior caso
    // sumir do relatório dos piores casos.
    const nomes = corpo.rows.map((l: { description: string }) => l.description)
    expect(nomes).toContain('Peça Encalhada')
    expect(nomes).not.toContain('Chapa MDF')
    expect(corpo.summary.neverSoldCount).toBe(1)
  })
})

// ============================================== orçamento × estoque =========

describe('orçamento × estoque', () => {
  /**
   * O orçamento ativo de março pede 25 chapas; há 10 em casa → faltam 15.
   */
  it('a falta é a diferença, e sobra vira ZERO — nunca negativo', async () => {
    const { status, corpo, cru } = await ler('quote-vs-stock', MARCO)
    expect(status, cru).toBe(200)

    const chapa = corpo.rows.find((l: { description: string }) => l.description === 'Chapa MDF')
    expect([chapa.quotedQuantity, chapa.stockQuantity, chapa.shortageQuantity]).toEqual([
      '25.000',
      '10.000',
      '15.000',
    ])
    expect(chapa.sufficient).toBe(false)
    expect(chapa.quoteCount).toBe(1)
    expect(corpo.summary).toEqual({ variantCount: 1, shortageCount: 1 })
  })
})

// ================================================ aniversariantes ===========

describe('aniversariantes do mês', () => {
  it('a idade é a que a pessoa COMPLETA no aniversário, não a de hoje', async () => {
    const { status, corpo, cru } = await ler('birthdays', { month: 5 })
    expect(status, cru).toBe(200)

    expect(corpo.month).toBe(5)
    expect(corpo.rows).toHaveLength(1)
    const [pessoa] = corpo.rows
    expect([pessoa.name, pessoa.birthDate, pessoa.day]).toEqual([
      'Cliente Aniversariante',
      '1990-05-12',
      12,
    ])
    // Nascido em 1990, no ano de 2026: 36. E 36 na lista aberta em 1º de maio,
    // não 35 — senão a mensagem sai com o número errado na data redonda.
    expect(pessoa.age).toBe(2026 - 1990)
    expect(pessoa.mobilePhone).toBe('11999990000')
    expect(corpo.summary).toEqual({ partnerCount: 1, withoutContactCount: 0 })
  })

  it('o aniversariante da UVA não aparece na lista da abacaxi', async () => {
    const { corpo } = await ler('birthdays', { month: 5 })
    expect(corpo.rows.map((l: { name: string }) => l.name)).not.toContain('Cliente da Uva')
    // É o vazamento mais fácil de não notar do módulo: `partners` é da
    // ORGANIZAÇÃO e não tem política. Quem recorta é a junção com
    // `partner_tenant`.
    expect(corpo.total).toBe(1)
  })

  it('mês fora de 1-12 é 400', async () => {
    const { status } = await ler('birthdays', { month: 13 })
    expect(status).toBe(400)
  })
})

// ============================================ a fronteira, nos dez ==========

describe('`warehouseId` chega no contrato antes de chegar no servidor', () => {
  // O recorte por depósito entrou pela `web#368`. O saldo por depósito mora em
  // `stock_balances`; estes três relatórios somam o AGREGADO por empresa
  // (`product_tenant.stock_qty`), que não sabe recortar.
  //
  // O contrato previu este servidor e escreveu a saída: o envelope ECOA
  // `warehouseId` quando recortou, e a AUSÊNCIA do eco é a declaração de que não
  // recortou. É a diferença entre implementação parcial VISÍVEL e a pior forma
  // de errar — 200 com o total da empresa sob o rótulo de um depósito, um número
  // que parece certo.
  //
  // Por isso os casos são estes e não "aceita e ignora": eles travam a METADE.
  // Quem for implementar o recorte mexe aqui, e mexer aqui é declarar que passou
  // a ecoar.
  const COM_RECORTE: Array<[string, Record<string, string | number>]> = [
    ['stock-valuation', {}],
    ['stock-aging', {}],
    ['quote-vs-stock', MARCO],
  ]
  const DEPOSITO = '00000000-0000-4000-8000-000000000000'

  it.each(COM_RECORTE)(
    '%s aceita o parâmetro e NÃO ecoa — não recortou',
    async (caminho, params) => {
      const { status, corpo } = await ler(caminho, { ...params, warehouseId: DEPOSITO })
      expect(status).toBe(200)
      // `undefined` e não `null`: o serializador do Fastify omite o membro que o
      // handler não põe, e é essa omissão que o cliente lê.
      expect(corpo.warehouseId).toBeUndefined()
    },
  )

  it.each(COM_RECORTE)('%s dá o MESMO total com e sem o parâmetro', async (caminho, params) => {
    // Recorte implementado sem o eco muda o total, e este caso reprova antes de
    // a tela rotular a coluna errado.
    const sem = await ler(caminho, params)
    const com = await ler(caminho, { ...params, warehouseId: DEPOSITO })
    expect(com.corpo.total).toBe(sem.corpo.total)
  })
})

describe('a fronteira vale igual nos dez', () => {
  const TODOS: Array<[string, Record<string, string | number>]> = [
    ['abc-curve', MARCO],
    ['products-sold', MARCO],
    ['sales-comparison', MARCO],
    ['salesperson-performance', MARCO],
    ['professional-ranking', MARCO],
    ['supplier-movement', MARCO],
    ['stock-valuation', {}],
    ['stock-aging', {}],
    ['quote-vs-stock', MARCO],
    ['birthdays', { month: 5 }],
  ]

  it.each(TODOS)('%s recusa `pageSize` acima do teto em voz alta', async (caminho, params) => {
    const { status, cru } = await ler(caminho, { ...params, pageSize: 500 })
    // Aparar em silêncio faria quem pediu 500 e recebeu 100 concluir que só
    // existem 100 registros.
    //
    // **Quem recusa aqui é a VALIDAÇÃO DO CONTRATO, não o `recortar`** — o
    // `maximum: 100` está publicado no parâmetro, então o glue barra antes de o
    // handler existir, e o `type` sai `about:blank` em vez da URN de paginação.
    // As duas guardas continuam valendo, e é de propósito que a de fora seja a
    // primeira: a URN específica é para quem passou pela validação (um
    // `pageSize` que o contrato aceita e o servidor não), e hoje não há caso
    // assim porque os dois tetos são o mesmo número. O dia em que divergirem, é
    // o `recortar` que continua correto.
    expect(status, cru).toBe(400)
  })

  it.each(TODOS)('%s recusa `sortBy` fora da whitelist', async (caminho, params) => {
    const { status, corpo } = await ler(caminho, { ...params, sortBy: 'inexistente' })
    expect(status).toBe(400)
    expect(corpo.type).toBe('urn:cabinet:erro:ordenacao-invalida')
  })

  const COM_PERIODO = TODOS.filter(([, p]) => 'from' in p)

  it.each(COM_PERIODO)('%s recusa período invertido', async (caminho) => {
    const { status } = await ler(caminho, { from: '2026-03-31', to: '2026-03-01' })
    // Zero linhas em silêncio faria quem lê concluir que o trimestre foi
    // perfeito. É o precedente do relatório de perdas do CRM.
    expect(status).toBe(400)
  })
})

// ================================= sem empresa ativa e sem sessão ===========

describe('sem empresa ativa e sem sessão', () => {
  it('sem SESSÃO é 401 nos dez', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/reports/stock-valuation' })
    expect(r.statusCode).toBe(401)
  })

  it('sem EMPRESA ativa é envelope vazio, não erro — relatório é leitura de lista', async () => {
    const semVinculo = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'GET',
      url: `/api/reports/abc-curve?from=${MARCO.from}&to=${MARCO.to}`,
      headers: { cookie: semVinculo },
    })
    expect(r.statusCode, r.body).toBe(200)
    const corpo = JSON.parse(r.body)
    expect(corpo.total).toBe(0)
    expect(corpo.rows).toEqual([])
    expect(corpo.summary.revenueCents).toBe(0)
    // O período ecoado mesmo vazio: o cliente pediu, o servidor confirma o que
    // usou.
    expect([corpo.from, corpo.to]).toEqual([MARCO.from, MARCO.to])
  })

  it('e o pedido MALFORMADO erra igual sem empresa ativa', async () => {
    const semVinculo = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'GET',
      url: '/api/reports/abc-curve?from=2026-03-31&to=2026-03-01',
      headers: { cookie: semVinculo },
    })
    expect(r.statusCode).toBe(400)
  })
})
