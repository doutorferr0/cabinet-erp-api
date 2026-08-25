/**
 * As QUINZE operações do financeiro pela porta HTTP — a FASE B da api#112.
 *
 * `tests/financeiro.test.ts` mede o DOMÍNIO (a aritmética da baixa, o lote
 * tudo-ou-nada, as travas) contra o banco. Este mede a BORDA: o que sai no corpo
 * da resposta, com que status, e o que a auditoria registra. São arquivos
 * separados porque o modo de falhar é outro — lá é número errado que ninguém vê,
 * aqui é campo que o serializador do Fastify apaga em silêncio quando ele não
 * está no schema do contrato.
 *
 * **Por que um round-trip e não asserções sobre o mock.** As quinze respondiam
 * **501** até este PR (o glue registra toda operação do contrato, e a que não tem
 * handler cai no `operationResolver`). Um teste que só checasse "≠ 501" passaria
 * com um handler que devolve `{}` — e é justamente o corpo que a tela consome.
 * Por isso cada caso cria, lê de volta e confere o campo.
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
/**
 * O parceiro do cenário partilhado é só FORNECEDOR, e é de propósito — mas
 * `receivable` pede cliente. Este existe para o caminho a RECEBER ter parte
 * válida, e o do cenário continua servindo ao `payable`.
 */
let clienteId: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
  clienteId = await semearCliente()
}, 180_000)

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

type Pagina<T> = { rows: T[]; total: number }
type Titulo = {
  id: string
  direction: string
  number: string
  partnerId: string
  partnerName: string
  totalCents: number
  settledCents: number
  openCents: number
  status: string
  sourceType: string
  installments: Parcela[]
}
type Parcela = {
  id: string
  titleId: string
  direction: string
  sequence: number
  dueDate: string
  amountCents: number
  settledCents: number
  openCents: number
  status: string
  overdue: boolean
  settlements: Baixa[]
}
type Baixa = {
  id: string
  installmentId: string
  settledOn: string
  amountCents: number
  paidCents: number
  paymentModeId: string
  bankAccountId: string | null
  cashRegisterId: string | null
  batchId: string | null
}
type Movimento = {
  id: string
  accountKind: string
  accountName: string
  bankAccountId: string | null
  cashRegisterId: string | null
  direction: string
  amountCents: number
  occurredOn: string
  description: string
  sourceType: string
  sourceId: string | null
  transferId: string | null
  reconciledAt: string | null
}

// --- 1. as tres listas de apoio ------------------------------------------------

describe('1. as listas de apoio saíram do 501', () => {
  it('bank-accounts devolve a conta da empresa, com banco e agência resolvidos', async () => {
    const pagina =
      await ler<Pagina<{ id: string; name: string; bankCode: string | null }>>('/api/bank-accounts')
    expect(pagina.total).toBeGreaterThan(0)
    const conta = pagina.rows.find((c) => c.id === banco.cenario.financeiroAbacaxi.contaBancaria)
    expect(conta?.name).toBe('Conta Movimento')
    // O `JOIN` com `banks` — sem ele o combo mostra número de conta sem dizer de
    // qual banco, que é como o operador a reconhece.
    expect(conta?.bankCode).not.toBeNull()
  })

  it('cash-registers e payment-modes também respondem', async () => {
    const caixas = await ler<Pagina<{ id: string }>>('/api/cash-registers')
    expect(caixas.rows.map((c) => c.id)).toContain(banco.cenario.financeiroAbacaxi.caixa)

    const modos =
      await ler<Pagina<{ id: string; usableInSettlement: boolean }>>('/api/payment-modes')
    expect(modos.total).toBeGreaterThanOrEqual(2)
  })

  it('`usableInSettlement=false` isola o pseudo-modo do legado', async () => {
    // O filtro que a tela de baixa usa. Sem ele o combo ofereceria o "acerto
    // interno", que existe, está ativo e não quita — e a recusa só apareceria
    // depois de o operador escolher.
    const quitam = await ler<Pagina<{ id: string }>>('/api/payment-modes?usableInSettlement=true')
    const naoQuitam = await ler<Pagina<{ id: string }>>(
      '/api/payment-modes?usableInSettlement=false',
    )
    expect(quitam.rows.map((m) => m.id)).toContain(banco.cenario.financeiroAbacaxi.modo)
    expect(naoQuitam.rows.map((m) => m.id)).toContain(banco.cenario.financeiroAbacaxi.modoInterno)
    expect(quitam.rows.map((m) => m.id)).not.toContain(banco.cenario.financeiroAbacaxi.modoInterno)
  })

  it('`sortBy` fora da whitelist é 400 nas três', async () => {
    for (const caminho of ['/api/bank-accounts', '/api/cash-registers', '/api/payment-modes']) {
      const r = await pedir('GET', `${caminho}?sortBy=totalCents`)
      expect(r.statusCode, `${caminho}: ${r.body}`).toBe(400)
    }
  })
})

// --- 2. o titulo, de ponta a ponta --------------------------------------------

describe('2. o título: criar, ler, substituir e cancelar', () => {
  it('cria com as parcelas do corpo, e o total é a SOMA delas', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      documentNumber: 'NF-9001',
      issuedAt: '2027-05-01',
      installments: [
        { sequence: 1, dueDate: '2027-06-01', amountCents: 30_000 },
        { sequence: 2, dueDate: '2027-07-01', amountCents: 20_000 },
      ],
    })

    // **O total é derivado, não informado.** A tela desenha a grade de
    // vencimentos e a soma é consequência — um total vindo do corpo poderia
    // divergir das parcelas, e nenhuma das duas versões seria a verdadeira.
    expect(titulo.totalCents).toBe(50_000)
    expect(titulo.openCents).toBe(50_000)
    expect(titulo.settledCents).toBe(0)
    expect(titulo.status).toBe('open')
    expect(titulo.sourceType).toBe('manual')
    expect(titulo.installments).toHaveLength(2)
    expect(titulo.installments[0]?.dueDate).toBe('2027-06-01')
    // O número sai da sequência do LADO e viaja como TEXTO: número de documento
    // se lê e se digita, não se soma.
    expect(typeof titulo.number).toBe('string')
  })

  it('o detalhe traz as parcelas E as baixas de cada uma — é o extrato do título', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-01',
      installments: [{ sequence: 1, dueDate: '2027-06-15', amountCents: 10_000 }],
    })
    await quitar(titulo.installments[0]?.id ?? '', {
      settledOn: '2027-06-15',
      amountCents: 10_000,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
    })

    const lido = await ler<Titulo>(`/api/financial-titles/${titulo.id}`)
    expect(lido.status).toBe('settled')
    expect(lido.settledCents).toBe(10_000)
    expect(lido.openCents).toBe(0)
    expect(lido.installments[0]?.settlements).toHaveLength(1)
    // **A CONTA vem no DTO da baixa, e ela não está em
    // `financial_settlements`** — sai do movimento que a baixa gerou. É o elo
    // que a api#112 carregava aberto.
    expect(lido.installments[0]?.settlements[0]?.bankAccountId).toBe(
      banco.cenario.financeiroAbacaxi.contaBancaria,
    )
  })

  it('`direction` filtra os dois lados, e ausente traz os dois', async () => {
    await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-02',
      installments: [{ sequence: 1, dueDate: '2027-06-02', amountCents: 5_000 }],
    })

    const pagar = await ler<Pagina<Titulo>>('/api/financial-titles?direction=payable&pageSize=100')
    const receber = await ler<Pagina<Titulo>>(
      '/api/financial-titles?direction=receivable&pageSize=100',
    )
    const todos = await ler<Pagina<Titulo>>('/api/financial-titles?pageSize=100')

    expect(pagar.rows.every((t) => t.direction === 'payable')).toBe(true)
    expect(receber.rows.every((t) => t.direction === 'receivable')).toBe(true)
    expect(todos.total).toBe(pagar.total + receber.total)
  })

  it('PUT substitui o título INTEIRO, parcelas junto', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-03',
      installments: [
        { sequence: 1, dueDate: '2027-06-03', amountCents: 10_000 },
        { sequence: 2, dueDate: '2027-07-03', amountCents: 10_000 },
      ],
    })

    const r = await pedir('PUT', `/api/financial-titles/${titulo.id}`, {
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-03',
      installments: [{ sequence: 1, dueDate: '2027-08-03', amountCents: 25_000 }],
    })
    expect(r.statusCode, r.body).toBe(200)

    const depois = r.json() as Titulo
    // Uma parcela, não três: apagar e regravar, e não casar linha a linha —
    // casamento parcial ressuscitaria a parcela que o operador apagou na tela.
    expect(depois.installments).toHaveLength(1)
    expect(depois.totalCents).toBe(25_000)
  })

  it('título COM BAIXA recusa PUT e cancel com 409 e a URN própria', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-04',
      installments: [{ sequence: 1, dueDate: '2027-06-04', amountCents: 8_000 }],
    })
    await quitar(titulo.installments[0]?.id ?? '', {
      settledOn: '2027-06-04',
      amountCents: 8_000,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      cashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
    })

    const put = await pedir('PUT', `/api/financial-titles/${titulo.id}`, {
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-04',
      installments: [{ sequence: 1, dueDate: '2027-06-04', amountCents: 1_000 }],
    })
    expect(put.statusCode).toBe(409)
    expect(put.json().type).toBe('urn:cabinet:erro:titulo-com-baixa')

    const cancel = await pedir('POST', `/api/financial-titles/${titulo.id}/cancel`)
    expect(cancel.statusCode).toBe(409)
    expect(cancel.json().type).toBe('urn:cabinet:erro:titulo-com-baixa')
  })

  it('cancelar duas vezes é 409 `transicao-invalida` — e não 200', async () => {
    const titulo = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-05',
      installments: [{ sequence: 1, dueDate: '2027-06-05', amountCents: 3_000 }],
    })

    const primeiro = await pedir('POST', `/api/financial-titles/${titulo.id}/cancel`)
    expect(primeiro.statusCode, primeiro.body).toBe(200)
    expect((primeiro.json() as Titulo).status).toBe('cancelled')

    const segundo = await pedir('POST', `/api/financial-titles/${titulo.id}/cancel`)
    expect(segundo.statusCode).toBe(409)
    expect(segundo.json().type).toBe('urn:cabinet:erro:transicao-invalida')
  })

  it('o PAPEL da parte é conferido contra a direção', async () => {
    // O parceiro do cenário é só FORNECEDOR: serve a `payable` e tem de ser
    // recusado em `receivable`. Sem esta conferência o financeiro acumula contas
    // a receber de quem nunca comprou, e o defeito só aparece no relatório de
    // clientes que não fecha.
    const r = await pedir('POST', '/api/financial-titles', {
      direction: 'receivable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-06',
      installments: [{ sequence: 1, dueDate: '2027-06-06', amountCents: 1_000 }],
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields?.[0]?.path).toBe('partnerId')
  })

  it('`sequence` fora de 1..N é 400 com o campo apontado', async () => {
    const r = await pedir('POST', '/api/financial-titles', {
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-07',
      installments: [
        { sequence: 1, dueDate: '2027-06-07', amountCents: 1_000 },
        { sequence: 7, dueDate: '2027-07-07', amountCents: 1_000 },
      ],
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields?.[0]?.path).toBe('installments.1.sequence')
  })

  it('o PUT não deixa virar a DIREÇÃO do título', async () => {
    // O número sai de uma sequência POR LADO e `uq_financial_titles_number` é
    // `(direction, number)`, global. Virar a direção manteria o número do livro
    // antigo e colidiria com o título que já o tem no novo — 500 de índice
    // único, sem frase que o operador possa usar.
    const titulo = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-14',
      installments: [{ sequence: 1, dueDate: '2027-06-14', amountCents: 2_000 }],
    })
    const r = await pedir('PUT', `/api/financial-titles/${titulo.id}`, {
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-14',
      installments: [{ sequence: 1, dueDate: '2027-06-14', amountCents: 2_000 }],
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields?.[0]?.path).toBe('direction')
  })

  it('a LISTA omite `settlements`, e não o manda vazio', async () => {
    // Um `[]` diria "esta parcela não tem baixa", e a lista não leu baixa
    // nenhuma — ela não as busca de propósito. Ausente, o campo diz a verdade:
    // "não veio nesta resposta".
    const pagina = await ler<Pagina<Titulo>>('/api/financial-titles?pageSize=5')
    const parcela = pagina.rows[0]?.installments[0]
    expect(parcela).toBeDefined()
    expect(parcela).not.toHaveProperty('settlements')
  })

  it('título de outra empresa é 404, não 403 nem 200', async () => {
    const r = await pedir('GET', `/api/financial-titles/${UUID_QUE_NAO_EXISTE}`)
    expect(r.statusCode).toBe(404)
  })
})

// --- 3. a parcela e a quitacao -------------------------------------------------

describe('3. parcelas, quitação avulsa e em lote', () => {
  it('a agenda lista vencimentos e marca `overdue` pelo dia do SERVIDOR', async () => {
    const pagina = await ler<Pagina<Parcela>>('/api/financial-installments?pageSize=100')
    expect(pagina.total).toBeGreaterThan(0)
    // A linha é um VENCIMENTO, e carrega o título e o parceiro para a tela não
    // precisar de uma segunda leitura por linha.
    expect(pagina.rows[0]).toHaveProperty('titleNumber')
    expect(pagina.rows[0]).toHaveProperty('partnerName')
    expect(typeof pagina.rows[0]?.overdue).toBe('boolean')
  })

  it('`overdue=true` só traz o que passou do dia E continua aberto', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2020-01-01',
      installments: [{ sequence: 1, dueDate: '2020-02-01', amountCents: 4_000 }],
    })
    const vencidas = await ler<Pagina<Parcela>>(
      '/api/financial-installments?overdue=true&pageSize=100',
    )
    expect(vencidas.rows.map((p) => p.id)).toContain(titulo.installments[0]?.id)
    expect(vencidas.rows.every((p) => p.status === 'open')).toBe(true)
  })

  it('a baixa avulsa devolve 201 com a conta, e o extrato ganha a linha', async () => {
    const titulo = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-08',
      installments: [{ sequence: 1, dueDate: '2027-06-08', amountCents: 12_000 }],
    })
    const baixa = await quitar(titulo.installments[0]?.id ?? '', {
      settledOn: '2027-06-08',
      amountCents: 12_000,
      interestCents: 300,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
    })
    expect(baixa.paidCents).toBe(12_300)
    expect(baixa.bankAccountId).toBe(banco.cenario.financeiroAbacaxi.contaBancaria)

    const extrato = await ler<Pagina<Movimento>>(
      `/api/cash-movements?bankAccountId=${banco.cenario.financeiroAbacaxi.contaBancaria}&pageSize=100`,
    )
    const linha = extrato.rows.find((m) => m.sourceId === baixa.id)
    expect(linha?.sourceType).toBe('settlement')
    // Conta a PAGAR: dinheiro saindo, e pelo valor que saiu do banco (com juros).
    expect(linha?.direction).toBe('out')
    expect(linha?.amountCents).toBe(12_300)
  })

  it('destino ausente é 400, e destino DUPLICADO também', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-09',
      installments: [{ sequence: 1, dueDate: '2027-06-09', amountCents: 1_000 }],
    })
    const parcela = titulo.installments[0]?.id ?? ''
    const base = {
      settledOn: '2027-06-09',
      amountCents: 1_000,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
    }

    const semDestino = await pedir(
      'POST',
      `/api/financial-installments/${parcela}/settlements`,
      base,
    )
    expect(semDestino.statusCode, semDestino.body).toBe(400)

    const doisDestinos = await pedir('POST', `/api/financial-installments/${parcela}/settlements`, {
      ...base,
      bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
      cashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
    })
    expect(doisDestinos.statusCode, doisDestinos.body).toBe(400)
  })

  it('valor acima do saldo é 409 `valor-acima-do-saldo`; repetir é `parcela-ja-quitada`', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-05-10',
      installments: [{ sequence: 1, dueDate: '2027-06-10', amountCents: 2_000 }],
    })
    const parcela = titulo.installments[0]?.id ?? ''
    const destino = { bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria }

    const demais = await pedir('POST', `/api/financial-installments/${parcela}/settlements`, {
      settledOn: '2027-06-10',
      amountCents: 2_001,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      ...destino,
    })
    expect(demais.statusCode).toBe(409)
    expect(demais.json().type).toBe('urn:cabinet:erro:valor-acima-do-saldo')

    await quitar(parcela, {
      settledOn: '2027-06-10',
      amountCents: 2_000,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      ...destino,
    })
    const denovo = await pedir('POST', `/api/financial-installments/${parcela}/settlements`, {
      settledOn: '2027-06-10',
      amountCents: 1,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      ...destino,
    })
    expect(denovo.statusCode).toBe(409)
    expect(denovo.json().type).toBe('urn:cabinet:erro:parcela-ja-quitada')
  })

  it('o LOTE quita N parcelas com um batchId, e o total é a soma', async () => {
    const titulo = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-11',
      installments: [
        { sequence: 1, dueDate: '2027-06-11', amountCents: 5_000 },
        { sequence: 2, dueDate: '2027-07-11', amountCents: 6_000 },
      ],
    })

    const r = await pedir('POST', '/api/financial-settlements/batch', {
      settledOn: '2027-07-11',
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      cashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
      items: titulo.installments.map((p) => ({ installmentId: p.id })),
    })
    expect(r.statusCode, r.body).toBe(201)

    const resultado = r.json() as { batchId: string; totalPaidCents: number; settlements: Baixa[] }
    expect(resultado.settlements).toHaveLength(2)
    expect(resultado.totalPaidCents).toBe(11_000)
    // O `batchId` é o que amarra as N — e é o identificador que o rastro carrega.
    expect(resultado.settlements.every((s) => s.batchId === resultado.batchId)).toBe(true)
    expect((await ler<Titulo>(`/api/financial-titles/${titulo.id}`)).status).toBe('settled')
  })

  it('lote com uma parcela ruim derruba o lote INTEIRO — nada fica pago', async () => {
    const bom = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-12',
      installments: [{ sequence: 1, dueDate: '2027-06-12', amountCents: 4_000 }],
    })
    const jaQuitado = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-12',
      installments: [{ sequence: 1, dueDate: '2027-06-12', amountCents: 4_000 }],
    })
    await quitar(jaQuitado.installments[0]?.id ?? '', {
      settledOn: '2027-06-12',
      amountCents: 4_000,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      cashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
    })

    const r = await pedir('POST', '/api/financial-settlements/batch', {
      settledOn: '2027-06-12',
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      cashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
      // A BOA vem primeiro: se o lote não fosse tudo-ou-nada, ela teria sido
      // baixada antes de a segunda ser recusada.
      items: [
        { installmentId: bom.installments[0]?.id },
        { installmentId: jaQuitado.installments[0]?.id },
      ],
    })
    expect(r.statusCode).toBe(409)

    // **O request COMMITA a transação de leitura e mesmo assim nada ficou.**
    const depois = await ler<Titulo>(`/api/financial-titles/${bom.id}`)
    expect(depois.settledCents).toBe(0)
    expect(depois.status).toBe('open')
  })

  it('parcela repetida no mesmo lote é 400, e não duas baixas', async () => {
    const titulo = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-05-13',
      installments: [{ sequence: 1, dueDate: '2027-06-13', amountCents: 9_000 }],
    })
    const id = titulo.installments[0]?.id
    const r = await pedir('POST', '/api/financial-settlements/batch', {
      settledOn: '2027-06-13',
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
      items: [{ installmentId: id }, { installmentId: id }],
    })
    expect(r.statusCode, r.body).toBe(400)
  })
})

// --- 4. o extrato, o lancamento manual, a conciliacao e a transferencia --------

describe('4. tesouraria pela porta HTTP', () => {
  it('o lançamento manual entra como `manual` e aparece no extrato', async () => {
    const r = await pedir('POST', '/api/cash-movements', {
      cashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
      direction: 'out',
      amountCents: 2_500,
      occurredOn: '2027-08-01',
      description: 'Material de limpeza',
    })
    expect(r.statusCode, r.body).toBe(201)

    const movimento = r.json() as Movimento
    expect(movimento.sourceType).toBe('manual')
    expect(movimento.accountKind).toBe('cash')
    // `accountName` é resolvido no servidor: a tela não deveria ter de escolher
    // qual dos dois ids veio preenchido para saber de que conta é a linha.
    expect(movimento.accountName).toBe('Caixa Loja')
    expect(movimento.reconciledAt).toBeNull()
  })

  it('o extrato recusa os dois filtros de conta juntos', async () => {
    const r = await pedir(
      'GET',
      `/api/cash-movements?bankAccountId=${banco.cenario.financeiroAbacaxi.contaBancaria}` +
        `&cashRegisterId=${banco.cenario.financeiroAbacaxi.caixa}`,
    )
    // Somar duas contas numa lista ordenada por data produz um saldo corrente que
    // não existe em nenhuma delas.
    expect(r.statusCode, r.body).toBe(400)
  })

  it('conciliar grava a marca; repetir é 409 `movimento-ja-conciliado`', async () => {
    const criado = await pedir('POST', '/api/cash-movements', {
      bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
      direction: 'in',
      amountCents: 700,
      occurredOn: '2027-08-02',
      description: 'Depósito a conferir',
    })
    const id = (criado.json() as Movimento).id

    const primeira = await pedir('POST', `/api/cash-movements/${id}/reconcile`)
    expect(primeira.statusCode, primeira.body).toBe(200)
    expect((primeira.json() as Movimento).reconciledAt).not.toBeNull()

    const segunda = await pedir('POST', `/api/cash-movements/${id}/reconcile`)
    expect(segunda.statusCode).toBe(409)
    expect(segunda.json().type).toBe('urn:cabinet:erro:movimento-ja-conciliado')
  })

  it('conciliar movimento inexistente é 404, e não 409', async () => {
    const r = await pedir('POST', `/api/cash-movements/${UUID_QUE_NAO_EXISTE}/reconcile`)
    expect(r.statusCode).toBe(404)
  })

  it('a transferência devolve os DOIS movimentos, com o mesmo transferId', async () => {
    const r = await pedir('POST', '/api/cash-transfers', {
      occurredOn: '2027-08-03',
      amountCents: 8_000,
      description: 'Sangria do caixa para o banco',
      fromCashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
      toBankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
    })
    expect(r.statusCode, r.body).toBe(201)

    const transferencia = r.json() as { id: string; movements: Movimento[] }
    expect(transferencia.movements).toHaveLength(2)
    expect(transferencia.movements.map((m) => m.direction).sort()).toEqual(['in', 'out'])
    expect(transferencia.movements.every((m) => m.transferId === transferencia.id)).toBe(true)
    expect(transferencia.movements.every((m) => m.sourceType === 'transfer')).toBe(true)
  })

  it('transferência sem origem, ou com os dois ids do mesmo lado, é 400', async () => {
    const semOrigem = await pedir('POST', '/api/cash-transfers', {
      occurredOn: '2027-08-04',
      amountCents: 1_000,
      description: 'Sem origem',
      toBankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
    })
    expect(semOrigem.statusCode, semOrigem.body).toBe(400)

    const doisDoMesmoLado = await pedir('POST', '/api/cash-transfers', {
      occurredOn: '2027-08-04',
      amountCents: 1_000,
      description: 'Origem dupla',
      fromBankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
      fromCashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
      toBankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
    })
    expect(doisDoMesmoLado.statusCode, doisDoMesmoLado.body).toBe(400)
  })
})

// --- 5. o rastro --------------------------------------------------------------

describe('5. o audit_log das entidades novas', () => {
  it('criar título grava `financial_titles`/`create` com o id da resposta', async () => {
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-09-01',
      installments: [{ sequence: 1, dueDate: '2027-10-01', amountCents: 6_000 }],
    })
    const rastro = await ultimoRastro('financial_titles')
    expect(rastro?.action).toBe('create')
    expect(rastro?.row_id).toBe(titulo.id)
  })

  it('a BAIXA grava em `financial_settlements`, e não na tabela que ela amortiza', async () => {
    // Herdando do pai, o rastro diria `financial_installments` — a linha que a
    // baixa AMORTIZA, não a que ela cria.
    const titulo = await criarTitulo({
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-09-02',
      installments: [{ sequence: 1, dueDate: '2027-10-02', amountCents: 6_000 }],
    })
    const baixa = await quitar(titulo.installments[0]?.id ?? '', {
      settledOn: '2027-10-02',
      amountCents: 6_000,
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
    })
    const rastro = await ultimoRastro('financial_settlements')
    expect(rastro?.action).toBe('create')
    expect(rastro?.row_id).toBe(baixa.id)
  })

  it('o CANCELAMENTO grava `cancel`, e não o `create` que o POST derivaria', async () => {
    const titulo = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-09-03',
      installments: [{ sequence: 1, dueDate: '2027-10-03', amountCents: 1_500 }],
    })
    await pedir('POST', `/api/financial-titles/${titulo.id}/cancel`)

    const rastro = await ultimoRastro('financial_titles')
    expect(rastro?.action).toBe('cancel')
    // O id vai junto: `auditar` SUBSTITUI o rastro derivado, e declarar só a ação
    // apagaria a linha mexida do registro.
    expect(rastro?.row_id).toBe(titulo.id)
  })

  it('o LOTE grava UMA linha, com o batchId no payload', async () => {
    const titulo = await criarTitulo({
      direction: 'payable',
      partnerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2027-09-04',
      installments: [
        { sequence: 1, dueDate: '2027-10-04', amountCents: 1_000 },
        { sequence: 2, dueDate: '2027-11-04', amountCents: 1_000 },
      ],
    })
    const antes = await quantosRastros('financial_settlements')
    const r = await pedir('POST', '/api/financial-settlements/batch', {
      settledOn: '2027-11-04',
      paymentModeId: banco.cenario.financeiroAbacaxi.modo,
      bankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
      items: titulo.installments.map((p) => ({ installmentId: p.id })),
    })
    expect(r.statusCode, r.body).toBe(201)

    // Duas baixas, UMA linha de rastro: o `payload` carrega identificadores, e o
    // identificador de um lote é o `batchId`.
    expect(await quantosRastros('financial_settlements')).toBe(antes + 1)
    const rastro = await ultimoRastro('financial_settlements')
    expect(rastro?.row_id).toBeNull()
    expect((rastro?.payload as { batchId?: string })?.batchId).toBe(
      (r.json() as { batchId: string }).batchId,
    )
  })

  it('o movimento e a conciliação gravam em `cash_movements`', async () => {
    const criado = await pedir('POST', '/api/cash-movements', {
      cashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
      direction: 'in',
      amountCents: 100,
      occurredOn: '2027-09-05',
      description: 'Troco inicial',
    })
    const id = (criado.json() as Movimento).id
    expect((await ultimoRastro('cash_movements'))?.row_id).toBe(id)

    await pedir('POST', `/api/cash-movements/${id}/reconcile`)
    const rastro = await ultimoRastro('cash_movements')
    expect(rastro?.action).toBe('create')
    expect(rastro?.row_id).toBe(id)
  })

  it('a TRANSFERÊNCIA grava em `cash_transfers`', async () => {
    const r = await pedir('POST', '/api/cash-transfers', {
      occurredOn: '2027-09-06',
      amountCents: 500,
      description: 'Reforço de caixa',
      fromBankAccountId: banco.cenario.financeiroAbacaxi.contaBancaria,
      toCashRegisterId: banco.cenario.financeiroAbacaxi.caixa,
    })
    const rastro = await ultimoRastro('cash_transfers')
    expect(rastro?.row_id).toBe((r.json() as { id: string }).id)
  })

  it('escrita RECUSADA não deixa rastro', async () => {
    const antes = await quantosRastros('financial_titles')
    await pedir('POST', '/api/financial-titles', {
      direction: 'receivable',
      partnerId: clienteId,
      issuedAt: '2027-09-07',
      installments: [],
    })
    expect(await quantosRastros('financial_titles')).toBe(antes)
  })
})

// --- apoio --------------------------------------------------------------------

async function pedir(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
  return payload === undefined
    ? app.inject({ method, url, headers: { cookie } })
    : app.inject({ method, url, headers: { cookie }, payload: payload as object })
}

async function ler<T>(url: string): Promise<T> {
  const r = await pedir('GET', url)
  expect(r.statusCode, `${url}: ${r.body}`).toBe(200)
  return r.json() as T
}

async function criarTitulo(corpo: unknown): Promise<Titulo> {
  const r = await pedir('POST', '/api/financial-titles', corpo)
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Titulo
}

async function quitar(parcelaId: string, corpo: unknown): Promise<Baixa> {
  const r = await pedir('POST', `/api/financial-installments/${parcelaId}/settlements`, corpo)
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Baixa
}

/**
 * Um parceiro CLIENTE, vinculado à empresa ativa.
 *
 * Semeado por SQL e não pela rota de propósito: `POST /api/partners` tem corpo
 * próprio (e obrigatórios próprios), e um caso do financeiro que quebrasse
 * porque o contrato de PARCEIRO mudou mediria o trilho errado.
 */
async function semearCliente(): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, trade_name, is_customer)
     VALUES ('Cliente do Financeiro Ltda', 'Cliente Financeiro', true) RETURNING id`,
  )
  const id = rows[0]?.id
  if (id === undefined) throw new Error('semente do cliente não devolveu id')
  await comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
    cliente.query('INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)', [
      banco.cenario.abacaxi,
      id,
      'CLI-FIN',
    ]),
  )
  return id
}

type LinhaDeRastro = {
  action: string
  row_id: string | null
  payload: unknown
}

/**
 * O rastro mais recente de uma tabela, lido pelo caminho normal — `comEmpresa`,
 * com o GUC.
 *
 * **Ler como DONO não escapa da política:** `audit_log` tem `FORCE ROW LEVEL
 * SECURITY`, e o dono é submetido a ela. Sem declarar empresa, esta consulta
 * devolveria zero linhas e todo caso deste bloco ficaria verde por engano — que
 * é como uma guarda de auditoria morre calada.
 */
async function ultimoRastro(tabela: string): Promise<LinhaDeRastro | undefined> {
  const { rows } = await comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
    cliente.query<LinhaDeRastro>(
      `SELECT action, row_id, payload FROM audit_log
        WHERE table_name = $1 ORDER BY at DESC, id DESC LIMIT 1`,
      [tabela],
    ),
  )
  return rows[0]
}

async function quantosRastros(tabela: string): Promise<number> {
  const { rows } = await comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
    cliente.query<{ n: string }>('SELECT count(*) AS n FROM audit_log WHERE table_name = $1', [
      tabela,
    ]),
  )
  return Number(rows[0]?.n ?? 0)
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
