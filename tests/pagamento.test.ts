/**
 * `/api/payment-terms`, `/api/installment-policy` e o bloco de pagamento do
 * documento, pela borda HTTP.
 *
 * A `0048` trouxe a condição, a política e o plano carimbado; a web#307 publicou
 * as cinco operações e os campos no documento. Aqui se prova o que a costura
 * promete: a condição é DA EMPRESA, a política existe sempre (padrão, nunca 404),
 * o plano é carimbado na gravação e NÃO muda quando a condição muda depois, e as
 * três recusas chegam ao cliente com a URN certa.
 *
 * **Falsificado à mão** (2026-08-22): trocando `subirBanco('nenhuma')` por
 * `'rls-off'`, o caso 2.2 reprova — a condição da uva aparece na lista da
 * abacaxi. A env `CABINET_SABOTAGEM` não alcança este arquivo (o modo é fixo no
 * argumento), como em `depositos.test.ts`.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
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

type Parcela = {
  number: number
  daysAfterIssue: number
  percent: number | null
  amountCents: number | null
}
type Condicao = {
  id: string
  name: string
  active: boolean
  installmentCount: number
  installments: Parcela[]
}
type Politica = {
  minTotalToInstallCents: number
  minInstallmentCents: number
  maxInstallments: number
}
type ParcelaDoDoc = { number: number; dueDate: string; amountCents: number }

/** `30/60/90` em percentual, o caso que o legado chama pelo nome. */
const TRES_VEZES: Parcela[] = [
  { number: 1, daysAfterIssue: 30, percent: 333_333, amountCents: null },
  { number: 2, daysAfterIssue: 60, percent: 333_333, amountCents: null },
  { number: 3, daysAfterIssue: 90, percent: 333_334, amountCents: null },
]

const A_VISTA: Parcela[] = [{ number: 1, daysAfterIssue: 0, percent: 1_000_000, amountCents: null }]

// --- 1. o cadastro --------------------------------------------------------------

describe('1. a condição nasce com as parcelas embutidas', () => {
  it('cria com 201 e o servidor DERIVA `installmentCount`', async () => {
    const criada = await criar({ name: 'À vista', active: true, installments: A_VISTA })
    expect(criada.active).toBe(true)
    // Derivado: o corpo não o manda, e o contrato não o declara na escrita.
    expect(criada.installmentCount).toBe(1)
    expect(criada.installments).toHaveLength(1)
    expect(criada.installments[0]?.percent).toBe(1_000_000)
    expect(criada.installments[0]?.amountCents).toBeNull()
  })

  it('as parcelas voltam em ordem de `number`', async () => {
    const criada = await criar({ name: '30/60/90', active: true, installments: TRES_VEZES })
    expect(criada.installmentCount).toBe(3)
    expect(criada.installments.map((p) => p.number)).toEqual([1, 2, 3])
    expect(criada.installments.map((p) => p.daysAfterIssue)).toEqual([30, 60, 90])
  })

  it('nome repetido entre as ATIVAS é 409', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/payment-terms',
      headers: { cookie },
      payload: { name: 'À vista', active: true, installments: A_VISTA },
    })
    expect(r.statusCode, r.body).toBe(409)
  })

  it('nome repetido com acento diferente também é 409 — `sem_acento` normaliza', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/payment-terms',
      headers: { cookie },
      payload: { name: 'A VISTA', active: true, installments: A_VISTA },
    })
    expect(r.statusCode, r.body).toBe(409)
  })

  it('condição INATIVA não disputa nome — é histórico', async () => {
    const inativa = await criar({ name: 'Aposentada', active: false, installments: A_VISTA })
    expect(inativa.active).toBe(false)
    const outra = await criar({ name: 'Aposentada', active: false, installments: A_VISTA })
    expect(outra.id).not.toBe(inativa.id)
  })

  it('acima do teto no CADASTRO é 400 com URN própria, não `campos-invalidos`', async () => {
    const sete = Array.from({ length: 7 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 30 * i,
      percent: null,
      amountCents: 10_000,
    }))
    const r = await app.inject({
      method: 'POST',
      url: '/api/payment-terms',
      headers: { cookie },
      payload: { name: 'Sete vezes', active: true, installments: sete },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:parcelas-acima-do-teto' })
  })

  it('percentuais que não fecham 100% são 400 com `fields[]`', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/payment-terms',
      headers: { cookie },
      payload: {
        name: 'Noventa e nove',
        active: true,
        installments: [
          { number: 1, daysAfterIssue: 0, percent: 500_000, amountCents: null },
          { number: 2, daysAfterIssue: 30, percent: 499_000, amountCents: null },
        ],
      },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:campos-invalidos' })
  })

  it('`PUT` substitui a condição INTEIRA, parcelas junto', async () => {
    const criada = await criar({ name: 'Vai mudar', active: true, installments: TRES_VEZES })
    const r = await app.inject({
      method: 'PUT',
      url: `/api/payment-terms/${criada.id}`,
      headers: { cookie },
      payload: { name: 'Mudou', active: true, installments: A_VISTA },
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Condicao
    expect(depois.name).toBe('Mudou')
    // As três parcelas antigas sumiram — casamento parcial as ressuscitaria.
    expect(depois.installmentCount).toBe(1)
    expect(depois.installments).toHaveLength(1)
  })

  it('`PUT` em id de outra empresa é 404', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/payment-terms/${UUID_QUE_NAO_EXISTE}`,
      headers: { cookie },
      payload: { name: 'Fantasma', active: true, installments: A_VISTA },
    })
    expect(r.statusCode, r.body).toBe(404)
  })
})

// --- 2. o recorte por empresa ----------------------------------------------------

describe('2. a condição é DA EMPRESA', () => {
  it('a listagem traz só as desta empresa', async () => {
    const lista = await listar()
    expect(lista.total).toBeGreaterThan(0)
    expect(lista.rows.every((c) => typeof c.id === 'string')).toBe(true)
  })

  it('a condição da uva não aparece na abacaxi, e vice-versa', async () => {
    await trocarPara(banco.cenario.uva)
    const daUva = await criar({ name: 'Só da uva', active: true, installments: A_VISTA })
    const listaUva = await listar()
    expect(listaUva.rows.map((c) => c.name)).toContain('Só da uva')

    await trocarPara(banco.cenario.abacaxi)
    const listaAbacaxi = await listar()
    // O caso que reprova com `rls-off`.
    expect(listaAbacaxi.rows.map((c) => c.name)).not.toContain('Só da uva')
    // E nem por id: o detalhe de outra empresa é 404, não "existe mas não é seu".
    const r = await app.inject({
      method: 'PUT',
      url: `/api/payment-terms/${daUva.id}`,
      headers: { cookie },
      payload: { name: 'Roubada', active: true, installments: A_VISTA },
    })
    expect(r.statusCode, r.body).toBe(404)
  })

  it('o MESMO nome pode existir nas duas empresas', async () => {
    // O índice único leva `tenant_id`: "À vista" da abacaxi não impede o da uva.
    await trocarPara(banco.cenario.uva)
    const criada = await criar({ name: 'À vista', active: true, installments: A_VISTA })
    expect(criada.name).toBe('À vista')
    await trocarPara(banco.cenario.abacaxi)
  })
})

// --- 3. a política ---------------------------------------------------------------

describe('3. a política existe SEMPRE', () => {
  it('empresa sem linha gravada lê o PADRÃO, e não 404', async () => {
    const politica = await lerPolitica()
    expect(politica).toEqual({
      minTotalToInstallCents: 10_000,
      minInstallmentCents: 5_000,
      maxInstallments: 6,
    })
  })

  it('`PUT` grava e a leitura seguinte devolve o gravado', async () => {
    await gravarPolitica({
      minTotalToInstallCents: 20_000,
      minInstallmentCents: 8_000,
      maxInstallments: 4,
    })
    expect(await lerPolitica()).toEqual({
      minTotalToInstallCents: 20_000,
      minInstallmentCents: 8_000,
      maxInstallments: 4,
    })
  })

  it('`PUT` de novo SUBSTITUI — é singleton, não cria segunda linha', async () => {
    await gravarPolitica({
      minTotalToInstallCents: 10_000,
      minInstallmentCents: 5_000,
      maxInstallments: 6,
    })
    expect((await lerPolitica()).maxInstallments).toBe(6)
  })

  it('a política da uva não é a da abacaxi', async () => {
    await trocarPara(banco.cenario.uva)
    await gravarPolitica({
      minTotalToInstallCents: 50_000,
      minInstallmentCents: 9_900,
      maxInstallments: 2,
    })
    expect((await lerPolitica()).maxInstallments).toBe(2)

    await trocarPara(banco.cenario.abacaxi)
    // O caso que prova que a política não atravessa.
    expect((await lerPolitica()).maxInstallments).toBe(6)
  })

  it('política pela metade é 400 — os três são obrigatórios', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: '/api/installment-policy',
      headers: { cookie },
      payload: { minTotalToInstallCents: 10_000 },
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('teto ZERO é 400 — quem não parcela ainda cobra à vista', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: '/api/installment-policy',
      headers: { cookie },
      payload: {
        minTotalToInstallCents: 10_000,
        minInstallmentCents: 5_000,
        maxInstallments: 0,
      },
    })
    expect(r.statusCode, r.body).toBe(400)
  })
})

// --- 4. o bloco no documento -----------------------------------------------------

describe('4. o documento carimba o plano', () => {
  it('orçamento SEM condição: `paymentTermId` nulo e plano vazio', async () => {
    const doc = await criarOrcamento(100_000)
    expect(doc.paymentTermId).toBeNull()
    expect(doc.paymentTermName).toBeNull()
    expect(doc.paymentInstallments).toEqual([])
    // Sem carimbo, a chave NÃO vem — ausente, não `null`.
    expect('installmentPolicy' in doc).toBe(false)
  })

  it('com condição: resolve o plano, o nome e o carimbo da política', async () => {
    const condicao = await criar({ name: 'Doc 30/60/90', active: true, installments: TRES_VEZES })
    const doc = await criarOrcamento(30_000, condicao.id)

    expect(doc.paymentTermId).toBe(condicao.id)
    expect(doc.paymentTermName).toBe('Doc 30/60/90')
    expect(doc.paymentInstallments.map((p) => p.amountCents)).toEqual([10_000, 10_000, 10_000])
    expect(doc.installmentPolicy).toEqual({
      minTotalToInstallCents: 10_000,
      minInstallmentCents: 5_000,
      maxInstallments: 6,
    })
  })

  it('a soma das parcelas é o total, EXATA, mesmo sem divisão exata', async () => {
    const condicao = await criar({ name: 'Sobra', active: true, installments: TRES_VEZES })
    // R$ 1.000 e não R$ 100: em três, R$ 100 daria R$ 33,33 por parcela e a
    // política recusaria por `parcela-abaixo-do-minimo` antes de haver sobra a
    // medir. O caso quer a SOBRA, não a recusa — essa tem os casos dela no 5.
    const doc = await criarOrcamento(100_000, condicao.id)
    expect(doc.paymentInstallments.map((p) => p.amountCents)).toEqual([33_333, 33_333, 33_334])
    expect(doc.paymentInstallments.reduce((t, p) => t + p.amountCents, 0)).toBe(100_000)
  })

  it('o plano é CARIMBO: mudar a condição não mexe no documento gravado', async () => {
    const condicao = await criar({
      name: 'Vai virar à vista',
      active: true,
      installments: TRES_VEZES,
    })
    const doc = await criarOrcamento(30_000, condicao.id)
    expect(doc.paymentInstallments).toHaveLength(3)

    // A condição vira parcela única DEPOIS de o documento existir.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/payment-terms/${condicao.id}`,
      headers: { cookie },
      payload: { name: 'Virou à vista', active: true, installments: A_VISTA },
    })
    expect(r.statusCode, r.body).toBe(200)

    const relido = await lerOrcamento(doc.id)
    // As três parcelas continuam lá, com as datas de antes. Derivar na leitura
    // faria o documento assinado mudar sozinho.
    expect(relido.paymentInstallments).toHaveLength(3)
    expect(relido.paymentInstallments.map((p) => p.dueDate)).toEqual(
      doc.paymentInstallments.map((p) => p.dueDate),
    )
    // O NOME, esse, é resolvido por JOIN — e o contrato o descreve assim.
    expect(relido.paymentTermName).toBe('Virou à vista')
  })

  it('`PUT` do documento sem `paymentTermId` APAGA o plano', async () => {
    const condicao = await criar({ name: 'Some', active: true, installments: TRES_VEZES })
    const doc = await criarOrcamento(30_000, condicao.id)
    expect(doc.paymentInstallments).toHaveLength(3)

    const depois = await atualizarOrcamento(doc.id, 30_000, null)
    expect(depois.paymentTermId).toBeNull()
    expect(depois.paymentInstallments).toEqual([])
  })

  it('`PUT` que muda o total REFAZ o plano — parcela velha não sobrevive', async () => {
    const condicao = await criar({ name: 'Refaz', active: true, installments: TRES_VEZES })
    const doc = await criarOrcamento(30_000, condicao.id)
    expect(doc.paymentInstallments[0]?.amountCents).toBe(10_000)

    const depois = await atualizarOrcamento(doc.id, 60_000, condicao.id)
    expect(depois.paymentInstallments[0]?.amountCents).toBe(20_000)
    expect(depois.paymentInstallments.reduce((t, p) => t + p.amountCents, 0)).toBe(60_000)
  })

  it('condição de OUTRA empresa é 400, não 404 — quem erra é o corpo', async () => {
    await trocarPara(banco.cenario.uva)
    const daUva = await criar({ name: 'Condição da uva doc', active: true, installments: A_VISTA })
    await trocarPara(banco.cenario.abacaxi)

    const r = await tentarOrcamento(100_000, daUva.id)
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:campos-invalidos' })
  })

  it('condição DESATIVADA é 400 — some do combo e não é escolhível', async () => {
    const condicao = await criar({ name: 'Desativada doc', active: true, installments: A_VISTA })
    await app.inject({
      method: 'PUT',
      url: `/api/payment-terms/${condicao.id}`,
      headers: { cookie },
      payload: { name: 'Desativada doc', active: false, installments: A_VISTA },
    })
    const r = await tentarOrcamento(100_000, condicao.id)
    expect(r.statusCode, r.body).toBe(400)
  })
})

// --- 5. as três recusas chegam ao cliente ----------------------------------------

describe('5. as três recusas, pela borda', () => {
  it('total abaixo do piso com condição parcelada → `valor-nao-parcelavel`', async () => {
    const condicao = await criar({ name: 'Piso', active: true, installments: TRES_VEZES })
    // R$ 90 < R$ 100.
    const r = await tentarOrcamento(9_000, condicao.id)
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({
      type: 'urn:cabinet:erro:valor-nao-parcelavel',
      title: 'Valor não parcelável',
      status: 400,
    })
  })

  it('parcela abaixo do mínimo → `parcela-abaixo-do-minimo`', async () => {
    const condicao = await criar({ name: 'Minimo', active: true, installments: TRES_VEZES })
    // R$ 120 em 3 dá R$ 40, abaixo de R$ 50.
    const r = await tentarOrcamento(12_000, condicao.id)
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({
      type: 'urn:cabinet:erro:parcela-abaixo-do-minimo',
      title: 'Parcela abaixo do mínimo',
    })
  })

  it('condição com mais parcelas que o teto VIGENTE → `parcelas-acima-do-teto`', async () => {
    // Cadastrada com teto 6; a política DEPOIS baixa para 2. A condição continua
    // no banco e deixa de caber — é o caso que só existe porque a política muda.
    const condicao = await criar({ name: 'Teto movel', active: true, installments: TRES_VEZES })
    await gravarPolitica({
      minTotalToInstallCents: 10_000,
      minInstallmentCents: 5_000,
      maxInstallments: 2,
    })
    const r = await tentarOrcamento(300_000, condicao.id)
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:parcelas-acima-do-teto' })

    await gravarPolitica({
      minTotalToInstallCents: 10_000,
      minInstallmentCents: 5_000,
      maxInstallments: 6,
    })
  })

  it('à vista abaixo do piso PASSA — parcela única não sofre os dois limites', async () => {
    const condicao = await criar({ name: 'A vista barata', active: true, installments: A_VISTA })
    const doc = await criarOrcamento(2_000, condicao.id)
    expect(doc.paymentInstallments).toHaveLength(1)
    expect(doc.paymentInstallments[0]?.amountCents).toBe(2_000)
  })
})

// --- 6. a conversão leva o plano -------------------------------------------------

describe('6. o pedido herda o pagamento do orçamento', () => {
  it('converter copia condição, política carimbada e parcelas', async () => {
    const condicao = await criar({ name: 'Conversao', active: true, installments: TRES_VEZES })
    const orcamento = await criarOrcamento(30_000, condicao.id)

    const r = await app.inject({
      method: 'POST',
      url: `/api/quotes/${orcamento.id}/order`,
      headers: { cookie },
      payload: {},
    })
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as DocumentoComPagamento

    expect(pedido.paymentTermId).toBe(condicao.id)
    expect(pedido.paymentTermName).toBe('Conversao')
    // As datas são as do ORÇAMENTO: converter não renegocia o vencimento.
    expect(pedido.paymentInstallments.map((p) => p.dueDate)).toEqual(
      orcamento.paymentInstallments.map((p) => p.dueDate),
    )
    expect(pedido.paymentInstallments.map((p) => p.amountCents)).toEqual([10_000, 10_000, 10_000])
    expect(pedido.installmentPolicy).toEqual(orcamento.installmentPolicy)
  })

  it('orçamento SEM plano vira pedido sem plano, e sem carimbo', async () => {
    const orcamento = await criarOrcamento(100_000)
    const r = await app.inject({
      method: 'POST',
      url: `/api/quotes/${orcamento.id}/order`,
      headers: { cookie },
      payload: {},
    })
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as DocumentoComPagamento
    expect(pedido.paymentTermId).toBeNull()
    expect(pedido.paymentInstallments).toEqual([])
    expect('installmentPolicy' in pedido).toBe(false)
  })
})

// --- apoio ------------------------------------------------------------------------

type DocumentoComPagamento = {
  id: string
  totalCents: number
  paymentTermId: string | null
  paymentTermName: string | null
  paymentInstallments: ParcelaDoDoc[]
  installmentPolicy?: Politica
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

async function criar(corpo: {
  name: string
  active: boolean
  installments: Parcela[]
}): Promise<Condicao> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/payment-terms',
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Condicao
}

async function listar(): Promise<{ rows: Condicao[]; total: number }> {
  const r = await app.inject({ method: 'GET', url: '/api/payment-terms', headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as { rows: Condicao[]; total: number }
}

async function lerPolitica(): Promise<Politica> {
  const r = await app.inject({
    method: 'GET',
    url: '/api/installment-policy',
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Politica
}

async function gravarPolitica(politica: Politica): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/api/installment-policy',
    headers: { cookie },
    payload: politica,
  })
  expect(r.statusCode, r.body).toBe(200)
}

/** Um orçamento de UM item, com o total que o caso precisa. */
function corpoDeOrcamento(
  totalCents: number,
  paymentTermId: string | null,
): Record<string, unknown> {
  return {
    series: null,
    issuedAt: '2026-08-22',
    expiresAt: null,
    closedAt: null,
    customerId: banco.cenario.parceiroAbacaxi,
    projectName: 'Plano de pagamento',
    folderNumber: null,
    salespersonId: null,
    professionalId: null,
    discountMode: 'product',
    discountPercent: 0,
    paymentTermId,
    environments: [],
    items: [
      {
        lineNumber: 1,
        environmentCode: null,
        variantId: banco.cenario.varianteAbacaxi,
        description: 'Item do plano',
        finish: null,
        size: null,
        quantity: 1,
        unit: null,
        unitPriceCents: totalCents,
        discountPercent: 0,
        supplierId: null,
        supplierName: null,
        supplierCode: null,
        supplierDescription: null,
        productGroup: null,
        pieceType: null,
      },
    ],
  }
}

async function tentarOrcamento(totalCents: number, paymentTermId: string | null) {
  return await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie },
    payload: corpoDeOrcamento(totalCents, paymentTermId),
  })
}

async function criarOrcamento(
  totalCents: number,
  paymentTermId: string | null = null,
): Promise<DocumentoComPagamento> {
  const r = await tentarOrcamento(totalCents, paymentTermId)
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as DocumentoComPagamento
}

async function lerOrcamento(id: string): Promise<DocumentoComPagamento> {
  const r = await app.inject({ method: 'GET', url: `/api/quotes/${id}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as DocumentoComPagamento
}

async function atualizarOrcamento(
  id: string,
  totalCents: number,
  paymentTermId: string | null,
): Promise<DocumentoComPagamento> {
  const r = await app.inject({
    method: 'PUT',
    url: `/api/quotes/${id}`,
    headers: { cookie },
    payload: corpoDeOrcamento(totalCents, paymentTermId),
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as DocumentoComPagamento
}
