/**
 * G9, metade VENDA: a fórmula, as duas rotas, e o item que NASCE precificado.
 *
 * O DoD da api#114 pede "TESTE DE OURO verde contra ≥5 produtos reais conferidos
 * pelo user". **Ele não está aqui, e a ausência é medida, não esquecimento:** o
 * dump do SoftLux não existe nesta máquina (api#114 §3, procurado por `.bak`,
 * `.mdf` e pelos fontes de `CalcularProduto` em três repositórios — zero
 * ocorrências), e "conferido pelo user" é ação do user por construção. Valor
 * conhecido que ninguém conferiu é valor inventado com etiqueta de ouro.
 *
 * O que ESTE arquivo é: o arnês em que o teste de ouro entra quando o dado
 * chegar. O grupo 1 exercita `precoDeVenda` com valores calculados à mão, e a
 * única coisa que muda no dia do dump é a TABELA de entradas — nem a montagem
 * nem as asserções. É por isso que a fórmula é função pura em `calculo.ts`: um
 * teste de ouro que precisasse subir Postgres para conferir uma multiplicação
 * não seria rodado.
 *
 * **Falsificado à mão** (2026-08-24): trocando o `round` meio-para-cima de
 * `arredondar` por truncamento, o caso "arredonda meio para CIMA" reprova; e
 * somando os quatro descontos em vez de cascateá-los, reprova "a cascata não é
 * soma". Os dois modos de errar a fórmula têm caso próprio.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import {
  type FatoresDePreco,
  liquidoDeCompraCents,
  precoDeVenda,
} from '../src/modules/precos/calculo.ts'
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
  await trocarPara(banco.cenario.abacaxi)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

/** Zero em tudo; cada caso muda só o fator que quer provar. */
function fatores(extra: Partial<FatoresDePreco> = {}): FatoresDePreco {
  return {
    tablePriceCents: 0,
    indexValue: 10_000,
    discount1Percent: 0,
    discount2Percent: 0,
    discount3Percent: 0,
    discount4Percent: 0,
    icmsCreditPercent: 0,
    pisCreditPercent: 0,
    cofinsCreditPercent: 0,
    ...extra,
  }
}

// --- 1. a fórmula ---------------------------------------------------------------

describe('1. a fórmula: `round(líquido de compra × índice)`', () => {
  it('sem dedução nenhuma, o preço é tabela × índice', () => {
    // R$ 100,00 de tabela × 2,5600 = R$ 256,00. É o caso central do legado: a
    // mediana medida dos 376 índices é exatamente 2,56.
    expect(precoDeVenda(fatores({ tablePriceCents: 10_000, indexValue: 25_600 }))).toBe(25_600)
  })

  it('índice 1,0000 é venda pelo LÍQUIDO DE COMPRA, e não é erro', () => {
    // São 16 assim no legado, 11 de fornecedores REAIS. A decisão do user
    // (2026-08-24) foi migrar literal: `CHECK (index_value > 0)`.
    const f = fatores({ tablePriceCents: 10_000, indexValue: 10_000, discount1Percent: 100_000 })
    expect(precoDeVenda(f)).toBe(9_000)
    expect(precoDeVenda(f)).toBe(liquidoDeCompraCents(f))
  })

  it('a cascata NÃO é soma: 10% + 10% dá 19%, não 20%', () => {
    // O modo de errar mais caro do trilho. Somando, o líquido sairia MENOR que o
    // real (8000) e o preço de venda ficaria abaixo do que a peça custa.
    const f = fatores({
      tablePriceCents: 10_000,
      discount1Percent: 100_000,
      discount2Percent: 100_000,
    })
    expect(liquidoDeCompraCents(f)).toBe(8_100)
    expect(liquidoDeCompraCents(f)).not.toBe(8_000)
  })

  it('os créditos SOMAM sobre a mesma base, e não cascateiam', () => {
    // ICMS, PIS e COFINS incidem cada um sobre o valor da NOTA. Cascateá-los
    // faria o de COFINS ser calculado sobre um valor já reduzido pelos outros
    // dois — 7290 em vez de 7000 —, que não é como crédito se apura.
    const f = fatores({
      tablePriceCents: 10_000,
      icmsCreditPercent: 100_000,
      pisCreditPercent: 100_000,
      cofinsCreditPercent: 100_000,
    })
    expect(liquidoDeCompraCents(f)).toBe(7_000)
    expect(liquidoDeCompraCents(f)).not.toBe(7_290)
  })

  it('arredonda meio para CIMA, como o `ROUND()` do SQL Server', () => {
    // 1 centavo × 1,5000 = 1,5 → 2. Truncar daria 1, e o legado é a referência
    // contra a qual o teste de ouro vai comparar.
    expect(precoDeVenda(fatores({ tablePriceCents: 1, indexValue: 15_000 }))).toBe(2)
  })

  it('arredonda UMA VEZ, no fim — não a cada degrau da cascata', () => {
    // **O caso que separa esta implementação da ingênua.** Dois descontos de
    // 33,3333% sobre R$ 10,00:
    //
    //   exato:          1000 × 0,666667² = 444,4449  → 444
    //   passo a passo:  1000 × 0,666667  = 666,667   → 667
    //                    667 × 0,666667  = 444,6669  → 445
    //
    // Um centavo por peça, sempre a favor da casa. Num orçamento de trinta
    // linhas é a diferença que o cliente encontra na calculadora.
    const f = fatores({
      tablePriceCents: 1_000,
      discount1Percent: 333_333,
      discount2Percent: 333_333,
    })
    expect(liquidoDeCompraCents(f)).toBe(444)
    expect(liquidoDeCompraCents(f)).not.toBe(445)
  })

  it('nunca devolve preço NEGATIVO, mesmo com crédito somando mais de 100%', () => {
    // A rota recusa isso com 400 (ver grupo 2), mas linha semeada por ETL entra
    // sem passar por ela. Preço negativo é o defeito que só aparece na fatura.
    const f = fatores({
      tablePriceCents: 10_000,
      icmsCreditPercent: 1_000_000,
      pisCreditPercent: 1_000_000,
    })
    expect(precoDeVenda(f)).toBe(0)
  })
})

// --- 2. as duas rotas -----------------------------------------------------------

describe('2. o índice do fornecedor', () => {
  it('cria com 201 e ecoa o nome do fornecedor, que não é escrita', async () => {
    const criado = await criarIndice({
      supplierId: banco.cenario.parceiroAbacaxi,
      indexValue: 25_600,
    })
    expect(criado.indexValue).toBe(25_600)
    expect(criado.supplierId).toBe(banco.cenario.parceiroAbacaxi)
    expect(criado.supplierName).not.toBeNull()
    expect(criado.active).toBe(true)
  })

  it('o mesmo fornecedor duas vezes é 409 — o preço não pode depender da ordem', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/price-indexes',
      headers: { cookie },
      payload: { supplierId: banco.cenario.parceiroAbacaxi, indexValue: 20_000 },
    })
    expect(r.statusCode, r.body).toBe(409)
  })

  it('índice zero é 400: ele zeraria o preço de toda peça daquele fornecedor', async () => {
    const campos = await recusarIndice(
      { supplierId: banco.cenario.parceiroUva, indexValue: 0 },
      'indexValue',
    )
    expect(campos.length).toBeGreaterThan(0)
  })

  it('perfil de custo de OUTRO fornecedor é 400', async () => {
    // **A conferência que a FK composta NÃO faz.** Ela garante que o perfil é da
    // mesma EMPRESA; nada no banco impede que ele seja de outro FORNECEDOR. Sem
    // esta recusa, a peça sairia precificada com um desconto que ninguém
    // negociou para ela — e sem erro em lugar nenhum, só com o preço errado.
    const outro = await fornecedorExtra()
    const alheio = await perfilDeTeste(outro, 'Do outro fornecedor')
    await recusarIndice(
      { supplierId: banco.cenario.parceiroAbacaxi, indexValue: 20_000, costProfileId: alheio },
      'costProfileId',
    )
  })

  it('perfil de custo que não existe nesta empresa é 400', async () => {
    await recusarIndice(
      {
        supplierId: banco.cenario.parceiroAbacaxi,
        indexValue: 20_000,
        costProfileId: '00000000-0000-4000-8000-000000000000',
      },
      'costProfileId',
    )
  })

  it('parceiro de OUTRA empresa não serve de fornecedor aqui', async () => {
    // `parceiroUva` existe em `partners`, que é da organização — a FK simples o
    // aceitaria. Quem recusa é a borda, consultando `partner_tenant`, que está
    // sob a política.
    await recusarIndice({ supplierId: banco.cenario.parceiroUva, indexValue: 20_000 }, 'supplierId')
  })

  it('a listagem devolve `{rows,total}` e ordena por nome do fornecedor', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/price-indexes', headers: { cookie } })
    expect(r.statusCode, r.body).toBe(200)
    const pagina = r.json() as { rows: Indice[]; total: number }
    expect(pagina.total).toBeGreaterThan(0)
    expect(pagina.rows.some((i) => i.supplierId === banco.cenario.parceiroAbacaxi)).toBe(true)
  })

  it('`sortBy` fora da whitelist é 400, e não uma lista em outra ordem', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/price-indexes?sortBy=icmsCreditPercent',
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect((r.json() as { type: string }).type).toBe('urn:cabinet:erro:ordenacao-invalida')
  })
})

describe('3. a tabela de preço por variante', () => {
  it('`PUT` grava a lista e o `GET` a devolve com o código no fornecedor', async () => {
    await declararFornecedorPadrao()
    const lista = await gravarTabelas([
      { supplierId: banco.cenario.parceiroAbacaxi, tablePriceCents: 10_000 },
    ])
    expect(lista).toHaveLength(1)
    expect(lista[0]?.tablePriceCents).toBe(10_000)
    // Vem de `product_suppliers` (0052) pela junção com o produto da variante.
    expect(lista[0]?.supplierCode).toBe('COD-FORN')
  })

  it('`PUT` SUBSTITUI a lista: o fornecedor que não veio deixa de ter tabela', async () => {
    const vazia = await gravarTabelas([])
    expect(vazia).toEqual([])
    // E volta, para não deixar os casos seguintes dependendo deste.
    await gravarTabelas([{ supplierId: banco.cenario.parceiroAbacaxi, tablePriceCents: 10_000 }])
  })

  it('fornecedor repetido no corpo é 400 — não "o último ganha"', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/table-prices/${banco.cenario.varianteAbacaxi}`,
      headers: { cookie },
      payload: {
        prices: [
          { supplierId: banco.cenario.parceiroAbacaxi, tablePriceCents: 100 },
          { supplierId: banco.cenario.parceiroAbacaxi, tablePriceCents: 200 },
        ],
      },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect((r.json() as { fields?: Array<{ path: string }> }).fields?.map((f) => f.path)).toContain(
      'prices.1.supplierId',
    )
  })

  it('variante que não existe é 404', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/table-prices/00000000-0000-4000-8000-000000000000',
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(404)
  })
})

// --- 4. o DoD -------------------------------------------------------------------

describe('4. o item do orçamento NASCE precificado', () => {
  // **Setup PRÓPRIO, e não herdado dos grupos 2 e 3.** Os dois já deixam índice e
  // tabela no banco, mas depender disso faria este grupo medir a ORDEM dos
  // testes: no dia em que alguém rodasse só este arquivo com `-t`, ou movesse um
  // `describe`, a falha apontaria a precificação e o culpado seria o vizinho.
  beforeAll(async () => {
    await declararFornecedorPadrao()
    // `comEmpresa` e não `banco.dono.query` direto: `price_indexes` nasce com
    // `FORCE ROW LEVEL SECURITY`, e o dono do schema NÃO é superusuário — sem o
    // GUC declarado, o `INSERT` cai no `WITH CHECK` da própria política. É a
    // trava funcionando; `product_suppliers` acima passa direto porque é cadastro
    // da organização e não tem política nenhuma.
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query(
        `INSERT INTO price_indexes (tenant_id, supplier_id, index_value)
         VALUES ($1, $2, 25600)
         ON CONFLICT (tenant_id, supplier_id)
         DO UPDATE SET index_value = 25600, active = true`,
        [banco.cenario.abacaxi, banco.cenario.parceiroAbacaxi],
      )
    })
    await gravarTabelas([{ supplierId: banco.cenario.parceiroAbacaxi, tablePriceCents: 10_000 }])
  })

  it('sem `unitPriceCents` no corpo, o servidor calcula e grava o resultado', async () => {
    // A costura inteira, ponta a ponta: tabela R$ 100,00 (do fornecedor padrão do
    // produto) × índice 2,5600 = R$ 256,00. O corpo manda a variante e a
    // quantidade, e mais nada sobre dinheiro.
    const doc = await criarOrcamento({
      lineNumber: 1,
      environmentCode: SALA,
      variantId: banco.cenario.varianteAbacaxi,
      description: 'Pendente Preto',
      quantity: 2,
      discountPercent: 0,
    })

    const item = doc.items[0]
    expect(item?.unitPriceCents).toBe(25_600)
    // O ECO, ao lado do praticado — e aqui eles coincidem porque ninguém negociou.
    expect(item?.calculatedUnitPriceCents).toBe(25_600)
    // E o TOTAL saiu do preço calculado, não de zero: é o que prova que a
    // precificação aconteceu ANTES da soma.
    expect(item?.totalCents).toBe(51_200)
    expect(doc.totalCents).toBe(51_200)
  })

  it('as deduções do PERFIL DE CUSTO entram na conta, em cascata', async () => {
    // A costura com a metade COMPRA (web#335). Tabela R$ 100,00, cascata de
    // 10% + 10% — que dá 19%, não 20% — e índice 2,5600:
    //
    //   liquido = 10000 × 0,9 × 0,9 = 8100
    //   venda   = round(8100 × 2,56) = 20736
    //
    // Somar os descontos daria líquido 8000 e venda 20480: R$ 2,56 a menos por
    // peça, sempre contra a casa.
    const perfil = await perfilDeTeste(banco.cenario.parceiroAbacaxi, 'Dez mais dez', {
      discount1_percent: 100_000,
      discount2_percent: 100_000,
    })
    await ligarPerfil(perfil)

    const doc = await criarOrcamento({
      lineNumber: 1,
      environmentCode: SALA,
      variantId: banco.cenario.varianteAbacaxi,
      description: 'Pendente com cascata',
      quantity: 1,
      discountPercent: 0,
    })
    expect(doc.items[0]?.calculatedUnitPriceCents).toBe(20_736)
    expect(doc.items[0]?.calculatedUnitPriceCents).not.toBe(20_480)

    await ligarPerfil(null)
  })

  it('perfil DESATIVADO não vira "sem deduções": vira sem preço', async () => {
    // A escolha conservadora, e o motivo dela: ignorar as deduções de um perfil
    // desligado INFLARIA o preço em silêncio (de 20736 para 25600), que é o pior
    // dos dois erros. Parar de precificar deixa o operador ver nulo em vez de um
    // número maior sem explicação.
    const perfil = await perfilDeTeste(banco.cenario.parceiroAbacaxi, 'Vai ser desligado', {
      discount1_percent: 100_000,
      discount2_percent: 100_000,
    })
    await ligarPerfil(perfil)
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await cliente.query('UPDATE cost_profiles SET active = false WHERE id = $1', [perfil])
    })

    const doc = await criarOrcamento({
      lineNumber: 1,
      environmentCode: SALA,
      variantId: banco.cenario.varianteAbacaxi,
      description: 'Pendente com perfil desligado',
      quantity: 1,
      discountPercent: 0,
    })
    expect(doc.items[0]?.calculatedUnitPriceCents).toBeNull()
    expect(doc.items[0]?.calculatedUnitPriceCents).not.toBe(25_600)

    await ligarPerfil(null)
  })

  it('preço no corpo VENCE a fórmula, e o calculado continua visível ao lado', async () => {
    // O preço NEGOCIADO. Sem os dois campos, a tela veria R$ 200,00 e não teria
    // como saber que a fórmula pedia R$ 256,00.
    const doc = await criarOrcamento({
      lineNumber: 1,
      environmentCode: SALA,
      variantId: banco.cenario.varianteAbacaxi,
      description: 'Pendente Preto negociado',
      quantity: 1,
      unitPriceCents: 20_000,
      discountPercent: 0,
    })

    expect(doc.items[0]?.unitPriceCents).toBe(20_000)
    expect(doc.items[0]?.calculatedUnitPriceCents).toBe(25_600)
  })

  it('linha sem variante fica com preço zero e calculado NULO, não zero', async () => {
    // A linha livre — texto, observação. `null` é a resposta honesta: zero faria
    // a tela desenhar "sugerido R$ 0,00" e sugerir que a peça é de graça.
    const doc = await criarOrcamento({
      lineNumber: 1,
      environmentCode: SALA,
      description: 'Observação sem produto',
      quantity: 1,
      discountPercent: 0,
    })

    expect(doc.items[0]?.unitPriceCents).toBe(0)
    expect(doc.items[0]?.calculatedUnitPriceCents).toBeNull()
  })

  it('índice DESATIVADO para de precificar — e devolve nulo, não preço velho', async () => {
    await ajustarIndice('active = false')

    const doc = await criarOrcamento({
      lineNumber: 1,
      environmentCode: SALA,
      variantId: banco.cenario.varianteAbacaxi,
      description: 'Pendente sem índice ativo',
      quantity: 1,
      discountPercent: 0,
    })
    expect(doc.items[0]?.calculatedUnitPriceCents).toBeNull()
    expect(doc.items[0]?.unitPriceCents).toBe(0)

    await ajustarIndice('active = true')
  })

  it('mudar o índice NÃO reescreve orçamento já gravado', async () => {
    // O congelamento, que é a decisão D1-b do user vista pelo lado do documento:
    // repreçar é ação explícita (P11/G10), não efeito colateral do cadastro.
    const doc = await criarOrcamento({
      lineNumber: 1,
      environmentCode: SALA,
      variantId: banco.cenario.varianteAbacaxi,
      description: 'Pendente congelado',
      quantity: 1,
      discountPercent: 0,
    })
    expect(doc.items[0]?.unitPriceCents).toBe(25_600)

    await ajustarIndice('index_value = 50000')

    const relido = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
    })
    expect(relido.statusCode, relido.body).toBe(200)
    const depois = relido.json() as Documento
    expect(depois.items[0]?.unitPriceCents).toBe(25_600)
    // O eco também é congelado: ele é o que a fórmula dizia NA EMISSÃO. Sem isso,
    // todo orçamento antigo pareceria descontado no dia seguinte a um ajuste.
    expect(depois.items[0]?.calculatedUnitPriceCents).toBe(25_600)

    await ajustarIndice('index_value = 25600')
  })
})

// --- apoio ----------------------------------------------------------------------

const SALA = '11111111-1111-4111-8111-111111111111'

type Indice = {
  id: string
  supplierId: string
  supplierName: string | null
  costProfileId: string | null
  costProfileName: string | null
  indexValue: number
  active: boolean
}

type Tabela = { supplierId: string; supplierCode: string | null; tablePriceCents: number }

type Documento = {
  id: string
  totalCents: number
  items: Array<{
    unitPriceCents: number
    calculatedUnitPriceCents: number | null
    totalCents: number
  }>
}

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

async function criarIndice(payload: Record<string, unknown>): Promise<Indice> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/price-indexes',
    headers: { cookie },
    payload,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Indice
}

async function recusarIndice(
  payload: Record<string, unknown>,
  caminho: string,
): Promise<Array<{ path: string }>> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/price-indexes',
    headers: { cookie },
    payload,
  })
  expect(r.statusCode, r.body).toBe(400)
  const problema = r.json() as { type: string; fields?: Array<{ path: string }> }
  expect(problema.type).toBe('urn:cabinet:erro:campos-invalidos')
  const campos = problema.fields ?? []
  expect(
    campos.map((f) => f.path),
    r.body,
  ).toContain(caminho)
  return campos
}

/**
 * O fornecedor PADRÃO do produto — `product_suppliers` (0052), cadastro da
 * ORGANIZAÇÃO, semeado pelo dono.
 *
 * É ele que a precificação usa quando a linha do documento não escolhe
 * fornecedor, e sem ele a variante não tem de quem herdar índice. Semeado AQUI e
 * não no cenário base de propósito: acrescentar linha lá quebra quem CONTA
 * (`lookups.test.ts` já esperou 4 e recebeu 5 por isso).
 */
async function declararFornecedorPadrao(): Promise<void> {
  await banco.dono.query(
    `INSERT INTO product_suppliers (product_id, supplier_id, supplier_code, is_default)
     VALUES ($1, $2, 'COD-FORN', true)
     ON CONFLICT (product_id, supplier_id) DO NOTHING`,
    [banco.cenario.produtoAbacaxi, banco.cenario.parceiroAbacaxi],
  )
}

/**
 * Um SEGUNDO fornecedor visível na abacaxi.
 *
 * `parceiroUva` não serve: ele existe em `partners` (cadastro da organização) mas
 * não tem vínculo AQUI, então a borda o recusaria já por `supplierId` — e o caso
 * mediria a conferência errada, passando de verde pela razão errada.
 */
async function fornecedorExtra(): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_supplier)
     VALUES ('Fornecedor Extra G9', true) RETURNING id`,
  )
  const id = rows[0]?.id as string
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      'INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)',
      [banco.cenario.abacaxi, id, `EXTRA-${id.slice(0, 6)}`],
    )
  })
  return id
}

/**
 * Um perfil de custo, semeado pelo BANCO.
 *
 * Não há rota: as cinco operações de `/api/cost-profiles` respondem 501 e são do
 * trilho de CUSTO (web#335). A TABELA existe desde a `0082` porque o índice
 * aponta para ela — e é exatamente essa costura que os casos acima exercitam.
 */
async function perfilDeTeste(
  fornecedor: string,
  nome: string,
  campos: Record<string, number> = {},
): Promise<string> {
  const colunas = Object.keys(campos)
  const extras = colunas.length === 0 ? '' : `, ${colunas.join(', ')}`
  const marcas = colunas.map((_, i) => `, $${i + 4}`).join('')
  return comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO cost_profiles (tenant_id, supplier_id, name${extras})
       VALUES ($1, $2, $3${marcas}) RETURNING id`,
      [banco.cenario.abacaxi, fornecedor, nome, ...colunas.map((c) => campos[c] as number)],
    )
    return rows[0]?.id as string
  })
}

/** Liga (ou desliga) o perfil no índice do fornecedor padrão. */
async function ligarPerfil(perfil: string | null): Promise<void> {
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const r = await cliente.query(
      'UPDATE price_indexes SET cost_profile_id = $1 WHERE supplier_id = $2',
      [perfil, banco.cenario.parceiroAbacaxi],
    )
    expect(r.rowCount, 'o UPDATE do setup não alcançou o índice').toBe(1)
  })
}

/**
 * Mexe no índice do fornecedor padrão pelo BANCO, e não pela rota.
 *
 * Pela rota seria `PUT`, que substitui a linha inteira — os casos querem mudar UM
 * campo e deixar o resto como está. E vai por `comEmpresa`: `price_indexes` tem
 * `FORCE ROW LEVEL SECURITY` e o dono do schema não é superusuário, então sem o
 * GUC o `UPDATE` alcança zero linha em SILÊNCIO — que seria um caso verde
 * medindo nada.
 */
async function ajustarIndice(atribuicao: string): Promise<void> {
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const r = await cliente.query(`UPDATE price_indexes SET ${atribuicao} WHERE supplier_id = $1`, [
      banco.cenario.parceiroAbacaxi,
    ])
    expect(r.rowCount, 'o UPDATE do setup não alcançou o índice').toBe(1)
  })
}

async function gravarTabelas(
  prices: Array<{ supplierId: string; tablePriceCents: number }>,
): Promise<Tabela[]> {
  const r = await app.inject({
    method: 'PUT',
    url: `/api/table-prices/${banco.cenario.varianteAbacaxi}`,
    headers: { cookie },
    payload: { prices },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Tabela[]
}

async function criarOrcamento(item: Record<string, unknown>): Promise<Documento> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie },
    payload: {
      customerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2026-08-24',
      projectName: 'Obra do G9',
      discountMode: 'product',
      discountPercent: 0,
      environments: [{ code: SALA, name: 'Sala', order: 1 }],
      items: [item],
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Documento
}
