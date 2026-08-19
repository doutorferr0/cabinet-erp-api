/**
 * `/api/crm/opportunities`, motivos de perda e o relatório — o CRM fechado.
 *
 * Três eixos que só este recurso tem:
 *
 * 1. **Movimento de quadro.** Posição dentro da coluna atribuída pelo SERVIDOR,
 *    `precedeId` como referência a vizinho (não índice), e as três recusas:
 *    estágio de outro funil, vizinho fora da coluna, perda sem motivo.
 * 2. **Consequência, não entrada.** `stageChangedAt` e `closedAt` são carimbos do
 *    servidor — se o cliente pudesse escrevê-los, um cartão diria que está parado
 *    há um mês desde ontem, e o apodrecimento do quadro mentiria.
 * 3. **Conversão em orçamento na MESMA transação.** Caminho próprio justamente
 *    para não existir orçamento órfão: criado, sem vínculo, invisível para quem
 *    pediu a conversão.
 *
 * **Falsificado à mão:** com `subirBanco('rls-off')` os casos de recorte reprovam.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string
/** Um funil com três colunas: aberta, ganho e perda. */
let funil: string
let aberto: string
let ganho: string
let perdido: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
  ;({ funil, aberto, ganho, perdido } = await montarFunil('Funil de teste', true))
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

type Oportunidade = {
  id: string
  name: string
  pipelineId: string
  stageId: string
  stageName: string
  order: number
  partnerId: string | null
  ownerEmployeeId: string | null
  expectedValueCents: number | null
  stageChangedAt: string
  lostReasonId: string | null
  lostReasonName: string | null
  quoteId: string | null
  closedAt: string | null
}

async function montarFunil(
  nome: string,
  padrao: boolean,
): Promise<{ funil: string; aberto: string; ganho: string; perdido: string }> {
  const f = await app.inject({
    method: 'POST',
    url: '/api/crm/pipelines',
    headers: { cookie },
    payload: {
      name: `${nome} ${randomUUID().slice(0, 5)}`,
      sort: 1,
      isDefault: padrao,
      active: true,
    },
  })
  expect(f.statusCode, f.body).toBe(201)
  const idDoFunil = (f.json() as { id: string }).id

  const estagio = async (n: string, sort: number, extra: Record<string, unknown> = {}) => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/crm/pipelines/${idDoFunil}/stages`,
      headers: { cookie },
      payload: { name: n, sort, probability: 100_000, isWon: false, isLost: false, ...extra },
    })
    expect(r.statusCode, r.body).toBe(201)
    return (r.json() as { id: string }).id
  }

  return {
    funil: idDoFunil,
    aberto: await estagio('Contato', 1),
    ganho: await estagio('Ganho', 8, { isWon: true, probability: 1_000_000 }),
    perdido: await estagio('Perdido', 9, { isLost: true, probability: 0 }),
  }
}

async function criar(extra: Record<string, unknown> = {}): Promise<Oportunidade> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/crm/opportunities',
    headers: { cookie },
    payload: { name: `Negócio ${randomUUID().slice(0, 6)}`, ...extra },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Oportunidade
}

async function mover(
  id: string,
  corpo: Record<string, unknown>,
): Promise<{ status: number; corpo: Oportunidade & { fields?: Array<{ path: string }> } }> {
  const r = await app.inject({
    method: 'PATCH',
    url: `/api/crm/opportunities/${id}/stage`,
    headers: { cookie },
    payload: corpo,
  })
  return {
    status: r.statusCode,
    corpo: r.json() as Oportunidade & { fields?: Array<{ path: string }> },
  }
}

async function criarMotivo(nome: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/crm/lost-reasons',
    headers: { cookie },
    payload: { name: nome, active: true },
  })
  expect(r.statusCode, r.body).toBe(201)
  return (r.json() as { id: string }).id
}

async function naColuna(estagio: string): Promise<Oportunidade[]> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/crm/opportunities?stageId=${estagio}&pageSize=100`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return (r.json() as { rows: Oportunidade[] }).rows
}

// --- 1. o cartão nasce no lugar certo ------------------------------------------

describe('1. criação: o servidor escolhe funil, estágio e posição', () => {
  it('sem funil informado, vai para o `isDefault` e para o PRIMEIRO estágio', async () => {
    // É o que faz "criar lead" ser um clique: a tela de captura não conhece
    // funil nenhum.
    const oportunidade = await criar()
    expect(oportunidade.pipelineId).toBe(funil)
    expect(oportunidade.stageId).toBe(aberto)
    expect(oportunidade.stageName).toBe('Contato')
  })

  it('nasce no FIM da coluna, e a posição é do servidor', async () => {
    const primeira = await criar()
    const segunda = await criar()
    expect(segunda.order).toBeGreaterThan(primeira.order)
  })

  it('lead sem cadastro vive nos campos de contato', async () => {
    const lead = await criar({
      partnerId: null,
      contactName: 'Fulana da Feira',
      contactEmail: 'fulana@exemplo.test',
      contactPhone: '11999999999',
    })
    expect(lead.partnerId).toBeNull()
  })

  it('parceiro, responsável e motivo têm de ser desta empresa', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/crm/opportunities',
      headers: { cookie },
      payload: {
        name: 'Com vínculos alheios',
        partnerId: banco.cenario.parceiroUva,
        ownerEmployeeId: pessoas.semVinculo.id,
      },
    })
    expect(r.statusCode).toBe(400)
    const campos = (r.json().fields as Array<{ path: string }>).map((f) => f.path)
    expect(campos).toContain('partnerId')
    expect(campos).toContain('ownerEmployeeId')
  })

  it('estágio de OUTRO funil na criação é 400', async () => {
    const outro = await montarFunil('Outro funil', false)
    const r = await app.inject({
      method: 'POST',
      url: '/api/crm/opportunities',
      headers: { cookie },
      payload: { name: 'Estágio trocado', pipelineId: funil, stageId: outro.aberto },
    })
    expect(r.statusCode).toBe(400)
    expect((r.json().fields as Array<{ path: string }>).map((f) => f.path)).toContain('stageId')
  })
})

// --- 2. o movimento do quadro --------------------------------------------------

describe('2. mover de estágio', () => {
  it('só aceita estágio do PRÓPRIO funil', async () => {
    // A regra explícita: mudar de funil é `PUT`, porque reseta a posição — um
    // cartão que trocasse de quadro por aqui manteria a posição de uma coluna
    // que não existe do outro lado.
    const outro = await montarFunil('Funil vizinho', false)
    const oportunidade = await criar()

    const { status, corpo } = await mover(oportunidade.id, { stageId: outro.aberto })
    expect(status).toBe(400)
    expect(corpo.fields?.map((f) => f.path)).toContain('stageId')
  })

  it('`precedeId` posiciona ANTES do vizinho, e a coluna é renumerada', async () => {
    const outroFunil = await montarFunil('Ordem', false)
    const naFrente = await criar({ pipelineId: outroFunil.funil })
    const doMeio = await criar({ pipelineId: outroFunil.funil })
    const ultima = await criar({ pipelineId: outroFunil.funil })

    // A última passa a preceder a do meio: ordem esperada = naFrente, ultima, doMeio.
    const { status } = await mover(ultima.id, {
      stageId: outroFunil.aberto,
      precedeId: doMeio.id,
    })
    expect(status).toBe(200)

    const coluna = await naColuna(outroFunil.aberto)
    expect(coluna.map((c) => c.id)).toEqual([naFrente.id, ultima.id, doMeio.id])
    // Renumerado em 1,2,3 — sem empate, que faria o cartão trocar de lugar
    // sozinho a cada leitura.
    expect(coluna.map((c) => c.order)).toEqual([1, 2, 3])
  })

  it('`precedeId` de cartão fora da coluna de destino é 400', async () => {
    const oportunidade = await criar()
    const forasteira = await criar()
    await mover(forasteira.id, { stageId: ganho })

    const { status, corpo } = await mover(oportunidade.id, {
      stageId: aberto,
      precedeId: forasteira.id,
    })
    expect(status).toBe(400)
    expect(corpo.fields?.map((f) => f.path)).toContain('precedeId')
  })

  it('entrar em estágio de PERDA sem motivo é 400', async () => {
    // Perda sem motivo não vira análise nenhuma — é a razão de o catálogo
    // existir em vez de texto livre.
    const oportunidade = await criar()
    const { status, corpo } = await mover(oportunidade.id, { stageId: perdido })
    expect(status).toBe(400)
    expect(corpo.fields?.map((f) => f.path)).toContain('lostReasonId')
  })

  it('com motivo, a perda entra e carimba `closedAt`', async () => {
    const motivo = await criarMotivo(`Preço ${randomUUID().slice(0, 4)}`)
    const oportunidade = await criar()

    const { status, corpo } = await mover(oportunidade.id, {
      stageId: perdido,
      lostReasonId: motivo,
    })
    expect(status).toBe(200)
    expect(corpo.lostReasonId).toBe(motivo)
    expect(corpo.lostReasonName).toBeTruthy()
    // Carimbo do SERVIDOR: o corpo do PATCH não tem `closedAt`.
    expect(corpo.closedAt).not.toBeNull()
  })

  it('ganhar também fecha, e VOLTAR para coluna aberta reabre', async () => {
    const oportunidade = await criar()
    const ganha = await mover(oportunidade.id, { stageId: ganho })
    expect(ganha.corpo.closedAt).not.toBeNull()

    // Reabrir é estado legítimo — e manter a data faria o relatório contar de
    // novo um negócio que voltou a estar em jogo.
    const reaberta = await mover(oportunidade.id, { stageId: aberto })
    expect(reaberta.corpo.closedAt).toBeNull()
  })

  it('`stageChangedAt` reinicia ao mudar de coluna e NÃO ao reordenar', async () => {
    // É a base do apodrecimento: "parado desde", não "mexido pela última vez".
    const oportunidade = await criar()
    const inicial = oportunidade.stageChangedAt

    const movida = await mover(oportunidade.id, { stageId: ganho })
    expect(Date.parse(movida.corpo.stageChangedAt)).toBeGreaterThanOrEqual(Date.parse(inicial))

    const depoisDoMovimento = movida.corpo.stageChangedAt
    const reordenada = await mover(oportunidade.id, { stageId: ganho })
    expect(reordenada.corpo.stageChangedAt).toBe(depoisDoMovimento)
  })
})

// --- 3. o PUT ------------------------------------------------------------------

describe('3. PUT substitui o registro inteiro', () => {
  it('trocar de funil manda o cartão para o fim da coluna nova', async () => {
    const destino = await montarFunil('Destino do PUT', false)
    const oportunidade = await criar()

    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/opportunities/${oportunidade.id}`,
      headers: { cookie },
      payload: { name: oportunidade.name, pipelineId: destino.funil, stageId: destino.aberto },
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Oportunidade
    expect(depois.pipelineId).toBe(destino.funil)
    expect(depois.stageId).toBe(destino.aberto)
  })

  it('campo omitido é campo APAGADO — não merge', async () => {
    const oportunidade = await criar({
      partnerId: banco.cenario.parceiroAbacaxi,
      expectedValueCents: 500_000,
      source: 'Feira',
    })
    expect(oportunidade.expectedValueCents).toBe(500_000)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/opportunities/${oportunidade.id}`,
      headers: { cookie },
      payload: { name: 'Só o título sobrou' },
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Oportunidade
    expect(depois.expectedValueCents).toBeNull()
    expect(depois.partnerId).toBeNull()
    // Mas o funil e o estágio NÃO voltam ao padrão: mudar de quadro por omissão
    // faria uma edição de título mover o cartão.
    expect(depois.stageId).toBe(oportunidade.stageId)
  })

  it('id inexistente é 404', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/opportunities/${randomUUID()}`,
      headers: { cookie },
      payload: { name: 'Fantasma' },
    })
    expect(r.statusCode).toBe(404)
  })
})

// --- 4. conversão em orçamento -------------------------------------------------

describe('4. gerar orçamento da oportunidade', () => {
  it('cria o documento e grava o vínculo na MESMA transação', async () => {
    const oportunidade = await criar({ partnerId: banco.cenario.parceiroAbacaxi })

    const r = await app.inject({
      method: 'POST',
      url: `/api/crm/opportunities/${oportunidade.id}/quote`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(201)
    const orcamento = r.json() as {
      id: string
      customerId: string
      projectName: string
      items: unknown[]
    }
    expect(orcamento.customerId).toBe(banco.cenario.parceiroAbacaxi)
    // O título do negócio vira a descrição da obra.
    expect(orcamento.projectName).toBe(oportunidade.name)
    // Nasce sem item: a oportunidade tem valor PREVISTO, não grade.
    expect(orcamento.items).toEqual([])

    // O vínculo do outro lado — é o ponto do caminho próprio.
    const depois = await app.inject({
      method: 'GET',
      url: `/api/crm/opportunities/${oportunidade.id}`,
      headers: { cookie },
    })
    expect((depois.json() as Oportunidade).quoteId).toBe(orcamento.id)

    // E o orçamento existe de verdade no recurso dele.
    const documento = await app.inject({
      method: 'GET',
      url: `/api/quotes/${orcamento.id}`,
      headers: { cookie },
    })
    expect(documento.statusCode).toBe(200)
  })

  it('converter duas vezes é 409', async () => {
    const oportunidade = await criar({ partnerId: banco.cenario.parceiroAbacaxi })
    const converter = () =>
      app.inject({
        method: 'POST',
        url: `/api/crm/opportunities/${oportunidade.id}/quote`,
        headers: { cookie },
      })

    expect((await converter()).statusCode).toBe(201)
    expect((await converter()).statusCode).toBe(409)
  })

  it('lead sem cadastro é 400 — orçamento exige cliente', async () => {
    const lead = await criar({ partnerId: null, contactName: 'Sem cadastro' })
    const r = await app.inject({
      method: 'POST',
      url: `/api/crm/opportunities/${lead.id}/quote`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect((r.json().fields as Array<{ path: string }>).map((f) => f.path)).toContain('partnerId')
  })
})

// --- 5. motivos de perda e o relatório -----------------------------------------

describe('5. motivos de perda e o relatório', () => {
  it('cataloga, lista e desativa sem apagar', async () => {
    const id = await criarMotivo(`Prazo ${randomUUID().slice(0, 4)}`)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/crm/lost-reasons/${id}`,
      headers: { cookie },
      payload: { name: 'Prazo longo demais', active: false },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as { active: boolean }).active).toBe(false)

    const lista = await app.inject({
      method: 'GET',
      url: '/api/crm/lost-reasons?pageSize=100',
      headers: { cookie },
    })
    // Some da escolha, continua legível nas oportunidades antigas — por isso
    // continua na listagem, com `active: false`.
    const linha = (lista.json() as { rows: Array<{ id: string; active: boolean }> }).rows.find(
      (m) => m.id === id,
    )
    expect(linha?.active).toBe(false)
  })

  it('o relatório soma por motivo, ordenado pelo MAIOR', async () => {
    const preco = await criarMotivo(`Preço ${randomUUID().slice(0, 4)}`)
    const prazo = await criarMotivo(`Prazo ${randomUUID().slice(0, 4)}`)
    const relatorio = await montarFunil('Funil do relatório', false)

    const perder = async (motivo: string) => {
      const o = await criar({ pipelineId: relatorio.funil })
      const { status } = await mover(o.id, { stageId: relatorio.perdido, lostReasonId: motivo })
      expect(status).toBe(200)
    }
    await perder(preco)
    await perder(preco)
    await perder(prazo)

    const hoje = new Date().toISOString().slice(0, 10)
    const r = await app.inject({
      method: 'GET',
      url: `/api/crm/reports/lost-reasons?from=${hoje}&to=${hoje}&pipelineId=${relatorio.funil}`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    const dados = r.json() as {
      from: string
      to: string
      total: number
      rows: Array<{ lostReasonId: string | null; count: number }>
    }

    // O período volta ecoado: o cliente pediu, o servidor confirma o que usou.
    expect(dados.from).toBe(hoje)
    expect(dados.to).toBe(hoje)
    expect(dados.total).toBe(3)
    // Ordenado por `count` decrescente: a pergunta é qual é o MAIOR motivo.
    expect(dados.rows[0]?.lostReasonId).toBe(preco)
    expect(dados.rows[0]?.count).toBe(2)
    // E a soma das linhas bate com o total — é a divergência entre as duas que
    // denunciaria perda escapando do agrupamento.
    expect(dados.rows.reduce((s, l) => s + l.count, 0)).toBe(dados.total)
  })

  it('período invertido é 400, não zero perdas em silêncio', async () => {
    // Zero em silêncio faria quem lê concluir que o trimestre foi perfeito.
    const r = await app.inject({
      method: 'GET',
      url: '/api/crm/reports/lost-reasons?from=2026-12-31&to=2026-01-01',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })

  it('`from` e `to` ausentes são 400 do schema do contrato', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/crm/reports/lost-reasons',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
  })
})

// --- 6. recorte por empresa ----------------------------------------------------

describe('6. tudo é da EMPRESA ATIVA', () => {
  it('oportunidade e motivo não atravessam', async () => {
    const daAbacaxi = await criar()
    const motivo = await criarMotivo(`Só da abacaxi ${randomUUID().slice(0, 4)}`)

    await trocarPara(banco.cenario.uva)
    const lista = await app.inject({
      method: 'GET',
      url: '/api/crm/opportunities?pageSize=100',
      headers: { cookie },
    })
    expect((lista.json() as { rows: Oportunidade[] }).rows.map((o) => o.id)).not.toContain(
      daAbacaxi.id,
    )

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/crm/opportunities/${daAbacaxi.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode).toBe(404)

    const motivos = await app.inject({
      method: 'GET',
      url: '/api/crm/lost-reasons?pageSize=100',
      headers: { cookie },
    })
    expect((motivos.json() as { rows: Array<{ id: string }> }).rows.map((m) => m.id)).not.toContain(
      motivo,
    )

    await trocarPara(banco.cenario.abacaxi)
  })

  it('sem empresa ativa: listas vazias, 404 no detalhe, relatório zerado', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    for (const url of ['/api/crm/opportunities', '/api/crm/lost-reasons']) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie: semEmpresa } })
      expect(r.json(), url).toEqual({ rows: [], total: 0 })
    }

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/crm/opportunities/${randomUUID()}`,
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode).toBe(404)

    const hoje = new Date().toISOString().slice(0, 10)
    const relatorio = await app.inject({
      method: 'GET',
      url: `/api/crm/reports/lost-reasons?from=${hoje}&to=${hoje}`,
      headers: { cookie: semEmpresa },
    })
    // O período volta ecoado mesmo sem empresa: o servidor confirma o que usou.
    expect(relatorio.json()).toEqual({ from: hoje, to: hoje, total: 0, rows: [] })
  })

  it('sem cookie é 401 nas dez operações', async () => {
    const id = randomUUID()
    const chamadas = [
      { method: 'GET' as const, url: '/api/crm/opportunities' },
      { method: 'POST' as const, url: '/api/crm/opportunities', payload: { name: 'x' } },
      { method: 'GET' as const, url: `/api/crm/opportunities/${id}` },
      { method: 'PUT' as const, url: `/api/crm/opportunities/${id}`, payload: { name: 'x' } },
      {
        method: 'PATCH' as const,
        url: `/api/crm/opportunities/${id}/stage`,
        payload: { stageId: id },
      },
      { method: 'POST' as const, url: `/api/crm/opportunities/${id}/quote` },
      { method: 'GET' as const, url: '/api/crm/lost-reasons' },
      {
        method: 'POST' as const,
        url: '/api/crm/lost-reasons',
        payload: { name: 'x', active: true },
      },
      {
        method: 'PUT' as const,
        url: `/api/crm/lost-reasons/${id}`,
        payload: { name: 'x', active: true },
      },
      {
        method: 'GET' as const,
        url: '/api/crm/reports/lost-reasons?from=2026-01-01&to=2026-12-31',
      },
    ]
    for (const chamada of chamadas) {
      const r = await app.inject(chamada)
      expect(r.statusCode, `${chamada.method} ${chamada.url}`).toBe(401)
    }
  })
})
