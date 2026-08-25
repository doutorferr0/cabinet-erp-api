/**
 * `/api/orders` de ponta a ponta — o pedido de venda e a CONVERSÃO.
 *
 * O que este arquivo mede e o do orçamento não:
 *
 * 1. **Converter é COPIAR, não mover.** No legado a conversão trocava `Ven_Tipo`
 *    no mesmo registro e o orçamento deixava de existir. O caso central aqui
 *    confere as duas metades ao mesmo tempo: o pedido nasce com o conteúdo do
 *    orçamento **e** o orçamento continua lá, inteiro, com o número dele.
 * 2. **O preço é o CONGELADO na conversão.** O total do pedido é o do orçamento,
 *    não uma nova conta sobre o catálogo de hoje.
 * 3. **Converter duas vezes é 409** — e é onde o contrato é mais enfático:
 *    "pedido em duplicata é o erro que o operador não vê até a compra sair
 *    dobrada". Há caso para a recusa E para a garantia do banco por trás dela.
 * 4. **A numeração é própria.** Orçamento e pedido não dividem sequência.
 *
 * A aritmética de desconto NÃO é reprovada aqui: ela é a do orçamento, importada
 * e não copiada, e já está provada por mutação em `calculo-do-orcamento.test.ts`.
 * O que este arquivo confere é que o pedido usa a mesma conta — um caso por modo,
 * com número conferido, para que trocar a importação por uma cópia apareça.
 *
 * **Falsificado à mão:** com `subirBanco('rls-off')` os casos de recorte
 * reprovam — a listagem da uva passa a mostrar o pedido da abacaxi, e o orçamento
 * da vizinha vira convertível.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

/** Ambientes: `code` é id de `catalog_lookups`, sem FK para lá. */
const SALA = '11111111-1111-4111-8111-111111111111'
const COZINHA = '22222222-2222-4222-8222-222222222222'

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

async function trocarPara(empresa: string, comCookie = cookie): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie: comCookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

type Item = {
  lineNumber: number
  environmentCode: string | null
  description: string
  quantity: number
  unitPriceCents: number
  discountPercent: number
  totalCents: number
}

type Documento = {
  id: string
  number: string
  status: string
  issuedAt: string | null
  customerId: string
  customerName: string
  projectName: string | null
  workId: string | null
  workName: string | null
  totalCents: number
  discountMode: string
  discountPercent: number
  quoteId: string | null
  quoteNumber: string | null
  environments: Array<{ code: string; name: string; order: number }>
  items: Item[]
}

async function criarObra(customerId: string, description: string): Promise<{ id: string }> {
  const r = await chamar('POST', '/api/works', {
    customerId,
    description,
    workType: null,
    address: null,
    active: true,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

let sequenciaDeCliente = 0
async function criarCliente(): Promise<{ id: string }> {
  sequenciaDeCliente += 1
  const r = await chamar('POST', '/api/partners', {
    document: String(90_000_000_000_000 + sequenciaDeCliente),
    legalName: `Cliente de pedido ${sequenciaDeCliente}`,
    tradeName: null,
    email: null,
    isCustomer: true,
    isSupplier: false,
    isProfessional: false,
    code: null,
    paymentTerms: null,
    active: true,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

async function chamar(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  payload?: unknown,
  comCookie = cookie,
) {
  return app.inject({ method, url, headers: { cookie: comCookie }, payload: payload as never })
}

/** Corpo mínimo válido do PEDIDO; cada caso muda só o que quer provar. */
function corpo(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    customerId: banco.cenario.parceiroAbacaxi,
    issuedAt: '2026-08-19',
    projectName: 'Obra Padrão',
    discountMode: 'product',
    discountPercent: 0,
    environments: [{ code: SALA, name: 'Sala', order: 1 }],
    items: [
      {
        lineNumber: 1,
        environmentCode: SALA,
        description: 'Pendente Preto',
        quantity: 2,
        unitPriceCents: 49_900,
        discountPercent: 0,
      },
    ],
    ...extra,
  }
}

async function criarPedido(extra: Record<string, unknown> = {}): Promise<Documento> {
  const r = await chamar('POST', '/api/orders', corpo(extra))
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Documento
}

/**
 * Um grupo de produto NOVO, pela ROTA — a mesma porta que o combo `+...` usa.
 *
 * Sufixo aleatório porque `catalog_lookups` tem único por `(kind, nome sem
 * acento)` entre os ativos, e este arquivo cria mais de um.
 */
async function grupoDeProduto(nome: string): Promise<{ id: string }> {
  const r = await chamar('POST', '/api/catalog-lookups', {
    kind: 'GRUPO_PRODUTO',
    name: `${nome} ${randomUUID().slice(0, 8)}`,
    active: true,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

/** Um ORÇAMENTO pela rota de verdade — é dele que a conversão parte. */
async function criarOrcamento(extra: Record<string, unknown> = {}): Promise<Documento> {
  const r = await chamar('POST', '/api/quotes', corpo(extra))
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Documento
}

// --- 1. o documento -----------------------------------------------------------

describe('1. `POST /api/orders` — o pedido lançado direto', () => {
  it('persiste e resolve a obra escolhida', async () => {
    const nome = `Obra do pedido ${randomUUID().slice(0, 6)}`
    const obra = await criarObra(banco.cenario.parceiroAbacaxi, nome)
    const pedido = await criarPedido({ workId: obra.id, projectName: 'Texto livre distinto' })

    expect(pedido).toMatchObject({ workId: obra.id, workName: nome })
  })

  it('nasce sem origem, e `quoteId` null é caso REAL, não dado faltando', async () => {
    // O contrato prevê: "null quando o pedido foi lançado direto, que o legado
    // permite". Confundir isso com dado ausente faria a tela cobrar um orçamento
    // que nunca existiu.
    const pedido = await criarPedido()
    expect(pedido.quoteId).toBeNull()
    expect(pedido.quoteNumber).toBeNull()
    expect(pedido.status).toBe('active')
  })

  it('o servidor calcula o total, e a conta é a MESMA do orçamento', async () => {
    // 2 × 499,00 sem desconto = 998,00. O número importa menos que a origem
    // dele: se alguém trocar a importação de `calculo.ts` por uma cópia e a
    // cópia divergir, é aqui que aparece.
    const pedido = await criarPedido()
    expect(pedido.items[0]?.totalCents).toBe(99_800)
    expect(pedido.totalCents).toBe(99_800)
  })

  it('modo `general` desconta UMA vez sobre a soma, não por linha', async () => {
    // 2 × 499,00 = 998,00; 10% de desconto geral = 898,20. A linha vai pelo
    // bruto, e o desconto incide sobre o total — descontar nos dois lugares
    // daria desconto composto.
    const pedido = await criarPedido({
      discountMode: 'general',
      discountPercent: 100_000,
      items: [
        {
          lineNumber: 1,
          environmentCode: SALA,
          description: 'Pendente Preto',
          quantity: 2,
          unitPriceCents: 49_900,
          discountPercent: 0,
        },
      ],
    })
    expect(pedido.items[0]?.totalCents).toBe(99_800)
    expect(pedido.totalCents).toBe(89_820)
  })

  it('o teto de 10% é a MESMA regra do orçamento — e agora depende de quem pede', async () => {
    // O operador destes casos é `admin`, papel de sistema: ele tem a exceção
    // `venda:desconto-acima-do-teto` e passa. O 403 de quem não a tem está em
    // `tests/permissoes-especiais.test.ts`, nos dois documentos.
    const r = await chamar(
      'POST',
      '/api/orders',
      corpo({ discountMode: 'general', discountPercent: 150_000 }),
    )
    expect(r.statusCode, r.body).toBe(201)
    expect(r.json().discountPercent).toBe(150_000)
  })

  it('acima de 100% continua 400 aqui também — absurdo não é exceção', async () => {
    const r = await chamar(
      'POST',
      '/api/orders',
      corpo({ discountMode: 'general', discountPercent: 1_000_001 }),
    )
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().type).toBe('urn:cabinet:erro:campos-invalidos')
    expect(r.json().fields[0].path).toBe('discountPercent')
  })

  it('a numeração é PRÓPRIA — pedido e orçamento não dividem sequência', async () => {
    // Com uma tabela só e uma sequência só, o número do pedido teria buracos do
    // tamanho dos orçamentos que ninguém converteu. São duas sequências.
    const primeiro = await criarPedido()
    await criarOrcamento()
    const segundo = await criarPedido()
    expect(Number(segundo.number)).toBe(Number(primeiro.number) + 1)
  })

  it('cliente de outra empresa é recusado — a pergunta vai a `partner_tenant`', async () => {
    const r = await chamar('POST', '/api/orders', corpo({ customerId: banco.cenario.parceiroUva }))
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields[0].path).toBe('customerId')
  })

  it('obra que não pertence ao cliente do documento é 400 em `workId`', async () => {
    const outroCliente = await criarCliente()
    const obraDoOutro = await criarObra(outroCliente.id, 'Obra de outro cliente')
    const r = await chamar('POST', '/api/orders', corpo({ workId: obraDoOutro.id }))

    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields.map((f: { path: string }) => f.path)).toContain('workId')
  })

  it('obra INEXISTENTE recusa por "não encontrada" — e diz `pedido`, não `orçamento`', async () => {
    // A palavra do documento é o único ponto em que as duas conferências
    // divergiam quando eram duas cópias. Com a fronteira única ela vira
    // parâmetro, e este caso é o que impede a cópia de voltar por descuido.
    const r = await chamar('POST', '/api/orders', corpo({ workId: crypto.randomUUID() }))
    expect(r.statusCode, r.body).toBe(400)

    const campos: Array<{ path: string; message: string }> = r.json().fields
    expect(campos.find((f) => f.path === 'workId')?.message).toBe(
      'Obra não encontrada nesta empresa.',
    )

    const outroCliente = await criarCliente()
    const obraDoOutro = await criarObra(outroCliente.id, 'Obra de outro cliente')
    const dono = await chamar('POST', '/api/orders', corpo({ workId: obraDoOutro.id }))
    const camposDoDono: Array<{ path: string; message: string }> = dono.json().fields
    expect(camposDoDono.find((f) => f.path === 'workId')?.message).toBe(
      'A obra não pertence ao cliente do pedido.',
    )
  })

  it('o `q` acha o pedido pelo nome da OBRA', async () => {
    // Mesma dívida do orçamento, e ela precisa de caso nos DOIS: a lista do `q`
    // é declarada por módulo, então corrigir um só deixaria o operador achar o
    // orçamento da obra e não achar o pedido dela.
    const endereco = `Cond Vista ${randomUUID().slice(0, 8)}`
    const obra = await criarObra(banco.cenario.parceiroAbacaxi, endereco)
    const pedido = await criarPedido({ workId: obra.id, projectName: 'Texto livre distinto' })

    const lista = await chamar('GET', `/api/orders?q=${encodeURIComponent(endereco)}`)
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json().rows.map((l: { id: string }) => l.id)).toEqual([pedido.id])
  })

  it('item apontando para ambiente que não está no documento é 400', async () => {
    const r = await chamar(
      'POST',
      '/api/orders',
      corpo({
        items: [
          {
            lineNumber: 1,
            environmentCode: COZINHA,
            description: 'Fora do documento',
            quantity: 1,
            unitPriceCents: 1000,
            discountPercent: 0,
          },
        ],
      }),
    )
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields[0].path).toBe('items.0.environmentCode')
  })
})

describe('1b. campos publicados antes da implementação não somem em silêncio', () => {
  it('desconto por grupo NÃO é mais 501 — a `0091` fechou, e ele GRAVA', async () => {
    // O inverso do que este caso media enquanto o terceiro modo não existia: se
    // o handler voltar a recusar `groupDiscounts`, o pedido perde o rodapé no
    // modo mais usado da operação e responde 201 como se nada faltasse. A regra
    // completa está em `tests/orcamento.test.ts` bloco 2b — os dois módulos
    // COMPÕEM `src/modules/orcamento/grupos.ts`, e o que este caso guarda é que o
    // pedido passa pela mesma porta.
    const grupo = await grupoDeProduto('Pedido com grupo')
    const r = await chamar(
      'POST',
      '/api/orders',
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [
          {
            lineNumber: 1,
            environmentCode: SALA,
            description: 'Pendente Preto',
            quantity: 2,
            unitPriceCents: 50_000,
            discountPercent: 0,
            productGroupId: grupo.id,
          },
        ],
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 100_000 }],
      }),
    )
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as {
      totalCents: number
      groupDiscounts: Array<{ productGroupId: string; discountCents: number; totalCents: number }>
    }
    expect(pedido.groupDiscounts).toHaveLength(1)
    expect(pedido.groupDiscounts[0]).toMatchObject({
      productGroupId: grupo.id,
      discountCents: 10_000,
      totalCents: 90_000,
    })
    // 2 × 500,00 = 1.000,00, menos 10% do grupo.
    expect(pedido.totalCents).toBe(90_000)
  })

  it('linha de serviço NÃO é mais 501 — a api#101 fechou, e ela GRAVA', async () => {
    // O inverso do que este caso media enquanto a aba não existia. Se o handler
    // voltar a recusar `serviceItems`, o pedido perde a grade inteira e responde
    // 201 como se nada faltasse — a regra completa está em `tests/servicos.test.ts`.
    const r = await chamar(
      'POST',
      '/api/orders',
      corpo({
        serviceItems: [
          {
            lineNumber: 1,
            environmentCode: SALA,
            serviceId: null,
            description: 'Instalação',
            quantity: 1,
            unitPriceCents: 20_000,
            discountPercent: 0,
            electricianPercent: 0,
          },
        ],
      }),
    )
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as { serviceItems: unknown[]; totalCents: number }
    expect(pedido.serviceItems).toHaveLength(1)
    // Produto (2 × 49.900) mais serviço (20.000): o total soma as DUAS coleções.
    expect(pedido.totalCents).toBe(119_800)
  })
})

// --- 2. leitura, alteração e cancelamento ------------------------------------

describe('2. o ciclo do documento', () => {
  it('`GET` devolve cabeçalho, ambientes e itens numa resposta só', async () => {
    const criado = await criarPedido({
      environments: [
        { code: SALA, name: 'Sala', order: 1 },
        { code: COZINHA, name: 'Cozinha', order: 2 },
      ],
    })
    const r = await chamar('GET', `/api/orders/${criado.id}`)
    expect(r.statusCode, r.body).toBe(200)
    const doc = r.json() as Documento
    expect(doc.environments.map((a) => a.name)).toEqual(['Sala', 'Cozinha'])
    expect(doc.items).toHaveLength(1)
  })

  it('`PUT` substitui o documento INTEIRO — item removido não ressuscita', async () => {
    const criado = await criarPedido({
      items: [
        {
          lineNumber: 1,
          environmentCode: SALA,
          description: 'Fica',
          quantity: 1,
          unitPriceCents: 1000,
          discountPercent: 0,
        },
        {
          lineNumber: 2,
          environmentCode: SALA,
          description: 'Some',
          quantity: 1,
          unitPriceCents: 2000,
          discountPercent: 0,
        },
      ],
    })
    expect(criado.items).toHaveLength(2)

    const r = await chamar('PUT', `/api/orders/${criado.id}`, corpo())
    expect(r.statusCode, r.body).toBe(200)
    const doc = r.json() as Documento
    // Apagar e regravar, não casar linha a linha: casamento parcial
    // ressuscitaria a linha que o operador apagou na tela.
    expect(doc.items.map((i) => i.description)).toEqual(['Pendente Preto'])
  })

  it('`PUT` NÃO reescreve a origem — `quoteId` é o único campo que a escrita não alcança', async () => {
    // O contrato: "a origem se estabelece na conversão e não se reescreve, senão
    // um PUT mudaria de qual orçamento o pedido nasceu".
    const orcamento = await criarOrcamento()
    const convertido = (
      await chamar('POST', `/api/quotes/${orcamento.id}/order`)
    ).json() as Documento
    expect(convertido.quoteId).toBe(orcamento.id)

    const depois = (
      await chamar('PUT', `/api/orders/${convertido.id}`, corpo({ projectName: 'Outra Obra' }))
    ).json() as Documento
    expect(depois.projectName).toBe('Outra Obra')
    expect(depois.quoteId).toBe(orcamento.id)
    expect(depois.quoteNumber).toBe(orcamento.number)
  })

  it('cancelar muda a situação e o documento CONTINUA na listagem', async () => {
    // Documento não se apaga nem se desativa: cancela, e segue visível com a
    // situação — é o que `Ven_Situacao` (A/C) do legado faz.
    const criado = await criarPedido()
    const r = await chamar('POST', `/api/orders/${criado.id}/cancel`)
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Documento).status).toBe('cancelled')

    const lista = (await chamar('GET', '/api/orders?pageSize=100')).json() as {
      rows: Documento[]
    }
    expect(lista.rows.find((d) => d.id === criado.id)?.status).toBe('cancelled')
  })

  it('cancelar duas vezes é 409, não 200 silencioso', async () => {
    const criado = await criarPedido()
    expect((await chamar('POST', `/api/orders/${criado.id}/cancel`)).statusCode).toBe(200)
    const r = await chamar('POST', `/api/orders/${criado.id}/cancel`)
    expect(r.statusCode, r.body).toBe(409)
  })

  it('alterar pedido cancelado é 409 — e 409 mesmo com o corpo errado', async () => {
    // A ordem importa: o documento não aceita alteração nenhuma, boa ou ruim.
    // Se o corpo fosse conferido primeiro, o mesmo pedido sairia 400 e quem
    // chamou concluiria que basta corrigir o campo.
    const criado = await criarPedido()
    await chamar('POST', `/api/orders/${criado.id}/cancel`)

    expect((await chamar('PUT', `/api/orders/${criado.id}`, corpo())).statusCode).toBe(409)

    // O corpo torto tem de ser válido no SCHEMA e inválido na REGRA, senão o
    // ajv recusa antes do handler e o caso mediria a validação do contrato em
    // vez da ordem das checagens. `customerId` é uuid de gente que não existe:
    // num pedido ativo isto seria 400 com `fields[]`; no cancelado é 409.
    const comCorpoTorto = await chamar(
      'PUT',
      `/api/orders/${criado.id}`,
      corpo({ customerId: randomUUID() }),
    )
    expect(comCorpoTorto.statusCode, comCorpoTorto.body).toBe(409)

    // E a contraprova: no pedido ATIVO, o mesmo corpo é 400.
    const ativo = await criarPedido()
    const r = await chamar('PUT', `/api/orders/${ativo.id}`, corpo({ customerId: randomUUID() }))
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields[0].path).toBe('customerId')
  })

  it('id inexistente é 404 em GET, PUT e cancel', async () => {
    const fantasma = randomUUID()
    expect((await chamar('GET', `/api/orders/${fantasma}`)).statusCode).toBe(404)
    expect((await chamar('PUT', `/api/orders/${fantasma}`, corpo())).statusCode).toBe(404)
    expect((await chamar('POST', `/api/orders/${fantasma}/cancel`)).statusCode).toBe(404)
  })
})

// --- 3. a conversão ----------------------------------------------------------

describe('3. `POST /api/quotes/{id}/order` — converter é COPIAR', () => {
  it('copia a identidade da obra do orçamento para o pedido', async () => {
    const nome = `Obra convertida ${randomUUID().slice(0, 6)}`
    const obra = await criarObra(banco.cenario.parceiroAbacaxi, nome)
    const orcamento = await criarOrcamento({ workId: obra.id })
    const r = await chamar('POST', `/api/quotes/${orcamento.id}/order`)

    expect(r.statusCode, r.body).toBe(201)
    expect(r.json()).toMatchObject({ workId: obra.id, workName: nome })
  })

  it('o pedido nasce com o conteúdo do orçamento E o orçamento fica INTEIRO', async () => {
    // O caso central do arquivo. No legado a conversão trocava `Ven_Tipo` no
    // mesmo registro, e o orçamento deixava de existir — com ele, o histórico do
    // que foi proposto ao cliente. As duas metades são conferidas juntas: só a
    // primeira passaria também num servidor que move em vez de copiar.
    const orcamento = await criarOrcamento({
      projectName: 'Cozinha da Dona Maria',
      environments: [
        { code: SALA, name: 'Sala', order: 1 },
        { code: COZINHA, name: 'Cozinha', order: 2 },
      ],
      items: [
        {
          lineNumber: 1,
          environmentCode: COZINHA,
          description: 'Armário Superior',
          quantity: 3,
          unitPriceCents: 120_000,
          discountPercent: 0,
        },
        {
          lineNumber: 2,
          environmentCode: SALA,
          description: 'Pendente',
          quantity: 1,
          unitPriceCents: 49_900,
          discountPercent: 0,
        },
      ],
    })

    const r = await chamar('POST', `/api/quotes/${orcamento.id}/order`)
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as Documento

    // Metade 1: o pedido é a cópia.
    expect(pedido.quoteId).toBe(orcamento.id)
    expect(pedido.quoteNumber).toBe(orcamento.number)
    expect(pedido.projectName).toBe('Cozinha da Dona Maria')
    expect(pedido.customerId).toBe(orcamento.customerId)
    expect(pedido.environments.map((a) => a.name)).toEqual(['Sala', 'Cozinha'])
    expect(pedido.items.map((i) => i.description)).toEqual(['Armário Superior', 'Pendente'])
    expect(pedido.status).toBe('active')

    // Metade 2: o orçamento continua lá, intacto e ATIVO.
    const depois = (await chamar('GET', `/api/quotes/${orcamento.id}`)).json() as Documento
    expect(depois.status).toBe('active')
    expect(depois.items).toHaveLength(2)
    expect(depois.number).toBe(orcamento.number)
  })

  it('o preço vai CONGELADO — o pedido não recalcula sobre o catálogo de hoje', async () => {
    // 3 × 1200,00 = 3600,00. O total do pedido é o do orçamento, valor a valor:
    // recalcular faria o pedido sair diferente do que o cliente aprovou.
    const orcamento = await criarOrcamento({
      items: [
        {
          lineNumber: 1,
          environmentCode: SALA,
          description: 'Armário',
          quantity: 3,
          unitPriceCents: 120_000,
          discountPercent: 0,
        },
      ],
    })
    const pedido = (await chamar('POST', `/api/quotes/${orcamento.id}/order`)).json() as Documento
    expect(pedido.totalCents).toBe(orcamento.totalCents)
    expect(pedido.items[0]?.unitPriceCents).toBe(120_000)
    expect(pedido.items[0]?.totalCents).toBe(orcamento.items[0]?.totalCents)
  })

  it('o pedido ganha número PRÓPRIO, não o do orçamento', async () => {
    const orcamento = await criarOrcamento()
    const pedido = (await chamar('POST', `/api/quotes/${orcamento.id}/order`)).json() as Documento
    // As duas sequências são independentes; coincidirem seria acidente. O que
    // importa é que o pedido tem número dele e guarda o do orçamento à parte.
    expect(pedido.quoteNumber).toBe(orcamento.number)
    expect(pedido.id).not.toBe(orcamento.id)
  })

  it('converter DUAS vezes é 409, com URN própria para a tela ter o que fazer', async () => {
    // O contrato é enfático: "pedido em duplicata é o erro que o operador não vê
    // até a compra sair dobrada". Sem discriminador, a única saída visível seria
    // tentar de novo — criando exatamente o segundo pedido.
    const orcamento = await criarOrcamento()
    expect((await chamar('POST', `/api/quotes/${orcamento.id}/order`)).statusCode).toBe(201)

    const r = await chamar('POST', `/api/quotes/${orcamento.id}/order`)
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:pedido-ja-convertido' })
  })

  it('e a duplicata é impedida pelo BANCO, não só pela conferência', async () => {
    // Conferir e depois gravar é corrida de dois passos: dois cliques
    // simultâneos passam pelos dois SELECT antes de qualquer um gravar. O índice
    // único parcial da `0016` é o que segura — aqui ele é exercido direto,
    // contornando o handler, que é a única forma de provar que existe.
    const orcamento = await criarOrcamento()
    expect((await chamar('POST', `/api/quotes/${orcamento.id}/order`)).statusCode).toBe(201)

    const erro = await capturar(() =>
      comEmpresaDoTeste(async (cliente) => {
        await cliente.query(
          `INSERT INTO orders (tenant_id, quote_id, customer_id, customer_name)
           VALUES ($1, $2, $3, 'Duplicata')`,
          [banco.cenario.abacaxi, orcamento.id, banco.cenario.parceiroAbacaxi],
        )
      }),
    )
    expect(erro.code).toBe('23505')
    expect(erro.message).toContain('uq_orders_quote')
  })

  it('orçamento CANCELADO não vira pedido', async () => {
    const orcamento = await criarOrcamento()
    await chamar('POST', `/api/quotes/${orcamento.id}/cancel`)
    const r = await chamar('POST', `/api/quotes/${orcamento.id}/order`)
    expect(r.statusCode, r.body).toBe(409)
  })

  it('orçamento inexistente é 404', async () => {
    const r = await chamar('POST', `/api/quotes/${randomUUID()}/order`)
    expect(r.statusCode).toBe(404)
  })

  it('orçamento da OUTRA empresa é 404 — a política some com ele', async () => {
    // O id existe no banco. Sem a política, a conversão criaria um pedido da
    // abacaxi a partir do orçamento da uva — e o `quote_id` atravessaria a
    // fronteira que a FK composta existe para fechar.
    await trocarPara(banco.cenario.uva)
    const daUva = (
      await chamar(
        'POST',
        '/api/quotes',
        corpo({ customerId: banco.cenario.parceiroUva, projectName: 'Obra da Uva' }),
      )
    ).json() as Documento

    await trocarPara(banco.cenario.abacaxi)
    const r = await chamar('POST', `/api/quotes/${daUva.id}/order`)
    expect(r.statusCode, r.body).toBe(404)
  })
})

// --- 4. a fronteira -----------------------------------------------------------

it('o DESCONTO POR GRUPO viaja na conversão, com os valores da emissão', async () => {
  // Converter é COPIAR, e o rodapé é parte do documento como os itens: um
  // pedido que nascesse sem os grupos teria o mesmo total e nenhuma resposta
  // para "de onde veio esse desconto" — que é justamente o que o carimbo
  // existe para responder.
  const grupo = await grupoDeProduto('Convertido')
  const orcamento = await criarOrcamento({
    discountMode: 'group',
    discountPercent: 0,
    items: [
      {
        lineNumber: 1,
        environmentCode: SALA,
        description: 'Pendente Preto',
        quantity: 2,
        unitPriceCents: 50_000,
        discountPercent: 0,
        productGroupId: grupo.id,
      },
    ],
    groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 100_000 }],
  })

  const r = await chamar('POST', `/api/quotes/${orcamento.id}/order`)
  expect(r.statusCode, r.body).toBe(201)
  const pedido = r.json() as Documento & { groupDiscounts: unknown[] }
  expect(pedido.groupDiscounts).toEqual(
    (orcamento as Documento & { groupDiscounts: unknown[] }).groupDiscounts,
  )
  expect(pedido.totalCents).toBe(orcamento.totalCents)
})

describe('4. listagem e fronteira', () => {
  it('filtra pela obra e ordena pelo nome resolvido', async () => {
    const nome = `Obra filtrada ${randomUUID().slice(0, 6)}`
    const obra = await criarObra(banco.cenario.parceiroAbacaxi, nome)
    const vinculado = await criarPedido({ workId: obra.id, projectName: 'Texto livre distinto' })
    await criarPedido({ workId: null, projectName: nome })
    const filters = encodeURIComponent(
      JSON.stringify([{ field: 'workId', operator: 'eq', value: obra.id }]),
    )
    const r = await chamar('GET', `/api/orders?filters=${filters}&sortBy=workName&pageSize=100`)

    expect(r.statusCode, r.body).toBe(200)
    const rows = (r.json() as { rows: Documento[] }).rows
    expect(rows.map((d) => d.id)).toEqual([vinculado.id])
    expect(rows[0]).toMatchObject({ workId: obra.id, workName: nome })
  })

  it('status é vocabulário fechado no filtro', async () => {
    const ativo = encodeURIComponent(
      JSON.stringify([{ field: 'status', operator: 'eq', value: 'active' }]),
    )
    const valido = await chamar('GET', `/api/orders?filters=${ativo}`)
    expect(valido.statusCode, valido.body).toBe(200)

    const inventado = encodeURIComponent(
      JSON.stringify([{ field: 'status', operator: 'eq', value: 'inventado' }]),
    )
    const invalido = await chamar('GET', `/api/orders?filters=${inventado}`)
    expect(invalido.statusCode, invalido.body).toBe(400)
    expect(invalido.json()).toMatchObject({ type: 'urn:cabinet:erro:filtro-invalido' })
  })

  /**
   * A whitelist de valores vale para o que a lista CARREGA, não para os buracos
   * dela. `inArray` descarta `null`/`''` de propósito — é o que impede um
   * `IN ()` —, e `isBetween` usa o nulo como ponta aberta. Validar o buraco
   * fazia `["active", null]` responder 400 num pedido que o próprio operador
   * aceita, e a tela que monta o filtro com um campo vazio parava de listar.
   */
  it('entrada vazia na lista de valores não vira filtro inválido', async () => {
    const comBuraco = encodeURIComponent(
      JSON.stringify([{ field: 'status', operator: 'inArray', value: ['active', null] }]),
    )
    const r = await chamar('GET', `/api/orders?filters=${comBuraco}`)
    expect(r.statusCode, r.body).toBe(200)

    // E o valor inventado continua 400: o buraco sai da conta, o texto errado não.
    const comTextoErrado = encodeURIComponent(
      JSON.stringify([{ field: 'status', operator: 'inArray', value: ['active', 'inventado'] }]),
    )
    const recusado = await chamar('GET', `/api/orders?filters=${comTextoErrado}`)
    expect(recusado.statusCode, recusado.body).toBe(400)
    expect(recusado.json()).toMatchObject({ type: 'urn:cabinet:erro:filtro-invalido' })
  })

  it('o pedido da outra empresa não aparece na lista daqui', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const daAbacaxi = await criarPedido()

    await trocarPara(banco.cenario.uva)
    const daUva = (
      await chamar('POST', '/api/orders', corpo({ customerId: banco.cenario.parceiroUva }))
    ).json() as Documento
    const naUva = (await chamar('GET', '/api/orders?pageSize=100')).json() as { rows: Documento[] }
    expect(naUva.rows.map((d) => d.id)).toContain(daUva.id)
    expect(naUva.rows.map((d) => d.id)).not.toContain(daAbacaxi.id)

    await trocarPara(banco.cenario.abacaxi)
  })

  it('`sortBy` fora da whitelist é 400 — inclusive `expiresAt`, que é do orçamento', async () => {
    // O pedido não vence, e a whitelist dele tem um campo A MENOS que a do
    // orçamento. Copiar a de lá publicaria ordenação sobre coluna inexistente, e
    // o primeiro clique de cabeçalho viraria erro de SQL.
    for (const campo of ['expiresAt', 'status', 'totalCents']) {
      const r = await chamar('GET', `/api/orders?sortBy=${campo}`)
      expect(r.statusCode, campo).toBe(400)
      expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
    }
  })

  it('ordena pelos quatro campos que o contrato publica', async () => {
    for (const campo of ['number', 'issuedAt', 'customerName', 'projectName']) {
      const r = await chamar('GET', `/api/orders?sortBy=${campo}&pageSize=100`)
      expect(r.statusCode, campo).toBe(200)
    }
  })

  it('sem empresa ativa: lista VAZIA, detalhe 404, escrita 409', async () => {
    // As três respostas diferentes da borda, num caso só. O detalhe é 404 e não
    // 409 porque `GetOrder` não declara 409 no contrato — mesma decisão de
    // `GetQuote`.
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const lista = await chamar('GET', '/api/orders', undefined, semEmpresa)
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const detalhe = await chamar('GET', `/api/orders/${randomUUID()}`, undefined, semEmpresa)
    expect(detalhe.statusCode, detalhe.body).toBe(404)

    const escrita = await chamar('POST', '/api/orders', corpo(), semEmpresa)
    expect(escrita.statusCode, escrita.body).toBe(409)
    expect(escrita.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('sem cookie é 401, antes de qualquer consulta', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/orders' })
    expect(r.statusCode).toBe(401)
  })
})

// --- apoio --------------------------------------------------------------------

/** Escrita direta na empresa do teste, para exercer o índice sem passar pelo handler. */
async function comEmpresaDoTeste(
  fn: (cliente: import('pg').PoolClient) => Promise<void>,
): Promise<void> {
  const { comEmpresa } = await import('../src/core/tenancy/contexto.ts')
  await comEmpresa(banco.dono, banco.cenario.abacaxi, fn)
}

async function capturar(fn: () => Promise<unknown>): Promise<Error & { code?: string }> {
  let capturado: unknown
  try {
    await fn()
  } catch (erro) {
    capturado = erro
  }
  if (capturado === undefined) throw new Error('esperava erro do banco, a operação passou')
  return capturado as Error & { code?: string }
}
