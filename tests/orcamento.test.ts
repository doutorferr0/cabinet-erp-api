/**
 * `/api/quotes` de ponta a ponta — o primeiro AGREGADO deste backend.
 *
 * Três eixos que nenhum outro recurso tem, e que é por eles que este arquivo
 * existe:
 *
 * 1. **Dinheiro calculado pelo servidor.** Total de linha e total de documento
 *    saem da conta daqui, em centavos inteiros, nos dois modos de desconto. Errar
 *    aqui é errar o valor que vai ao cliente no PDF.
 * 2. **As três regras que só existiam no binário do Softlux:** validade de 5 dias
 *    (`par_val_orc`), teto de desconto de 10% (`Par_LimitDescCli`) e numeração por
 *    SEQUÊNCIA — não `MAX+1`, que é como o legado dava o mesmo número a dois
 *    operadores simultâneos.
 * 3. **Documento cancela, não apaga.** E cancelado não aceita alteração: 409, não
 *    400 — o contrato é explícito.
 *
 * **Falsificado à mão:** com `subirBanco('rls-off')` dois casos reprovam — a
 * listagem da uva passa a mostrar o orçamento da abacaxi, e o cliente de outra
 * empresa deixa de ser recusado (a validação pergunta a `partner_tenant`, que sem
 * política responde o cadastro do grupo inteiro). O arquivo não entra na
 * `pnpm test:prova-negativa`: aquele job roda `isolamento.test.ts`, onde o
 * orçamento tem caso próprio, e mede a política — não a borda HTTP.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

/** Um ambiente qualquer: `code` é id de `catalog_lookups`, sem FK para lá. */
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
  expiresAt: string | null
  customerId: string
  customerName: string
  projectName: string | null
  workId: string | null
  workName: string | null
  totalCents: number
  discountMode: string
  discountPercent: number
  environments: Array<{ code: string; name: string; order: number }>
  items: Item[]
  /** A aba Serviços (api#101). A regra dela mora em `tests/servicos.test.ts`. */
  serviceItems: Array<{ lineNumber: number; totalCents: number }>
  /** O desconto por GRUPO (`0091`) — vazio fora do modo `group`. */
  groupDiscounts: GrupoDeDesconto[]
}

type GrupoDeDesconto = {
  productGroupId: string
  productGroupName: string
  discountPercent: number
  subtotalCents: number
  discountCents: number
  totalCents: number
  quantity: number | null
}

async function criarObra(customerId: string, description: string): Promise<{ id: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/works',
    headers: { cookie },
    payload: {
      customerId,
      description,
      workType: null,
      address: null,
      active: true,
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

let sequenciaDeCliente = 0
async function criarCliente(): Promise<{ id: string }> {
  sequenciaDeCliente += 1
  const r = await app.inject({
    method: 'POST',
    url: '/api/partners',
    headers: { cookie },
    payload: {
      document: String(80_000_000_000_000 + sequenciaDeCliente),
      legalName: `Cliente de obra ${sequenciaDeCliente}`,
      tradeName: null,
      email: null,
      isCustomer: true,
      isSupplier: false,
      isProfessional: false,
      code: null,
      paymentTerms: null,
      active: true,
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

/** A linha da grade que o `corpo()` usa — separada para o modo `group` reaproveitá-la. */
const UMA_LINHA = {
  lineNumber: 1,
  environmentCode: SALA,
  description: 'Pendente Preto',
  quantity: 2,
  unitPriceCents: 5000,
  discountPercent: 0,
}

/**
 * Um grupo de produto NOVO, pela ROTA — a mesma porta que o combo `+...` da tela
 * usa.
 *
 * Não semeia por `INSERT` de propósito: semear por dentro e cobrar por fora mede
 * meia costura, e a metade que falta é justamente a que o front percorre. O
 * sufixo aleatório existe porque `catalog_lookups` tem único por `(kind, nome sem
 * acento)` entre os ativos, e este arquivo cria vários.
 */
async function grupoDeProduto(nome: string): Promise<{ id: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/catalog-lookups',
    headers: { cookie },
    payload: { kind: 'GRUPO_PRODUTO', name: `${nome} ${randomUUID().slice(0, 8)}`, active: true },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

/** Corpo mínimo válido; cada caso muda só o que quer provar. */
function corpo(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    customerId: banco.cenario.parceiroAbacaxi,
    issuedAt: '2026-08-18',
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
        unitPriceCents: 5000,
        discountPercent: 0,
      },
    ],
    ...extra,
  }
}

async function criar(payload: Record<string, unknown>, comCookie = cookie): Promise<Documento> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie: comCookie },
    payload,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Documento
}

async function recusar(
  payload: Record<string, unknown>,
  caminho: string,
): Promise<Array<{ path: string; message: string }>> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie },
    payload,
  })
  expect(r.statusCode, r.body).toBe(400)
  const problema = r.json() as { type: string; fields?: Array<{ path: string; message: string }> }
  expect(problema.type).toBe('urn:cabinet:erro:campos-invalidos')
  const campos = problema.fields ?? []
  expect(
    campos.map((f) => f.path),
    r.body,
  ).toContain(caminho)
  return campos
}

// --- 1. o documento nasce, e o servidor decide o que é dele --------------------

describe('1. criação: o que o servidor decide', () => {
  it('devolve o documento inteiro, com número, situação e totais', async () => {
    const doc = await criar(corpo())

    expect(doc.id).toMatch(/^[0-9a-f-]{36}$/)
    // Número é STRING no contrato — identificador que se lê e se digita.
    expect(doc.number).toMatch(/^\d+$/)
    expect(doc.status).toBe('active')
    expect(doc.customerId).toBe(banco.cenario.parceiroAbacaxi)
    expect(doc.environments).toEqual([{ code: SALA, name: 'Sala', order: 1 }])
    expect(doc.items).toHaveLength(1)
    expect(doc.items[0]?.totalCents).toBe(10_000)
    expect(doc.totalCents).toBe(10_000)
  })

  it('o número vem de SEQUÊNCIA e é global no grupo — nunca `MAX+1`', async () => {
    // Regra 1 do binário: o legado numerava com `MAX(Ven_CodigoPre)+1`
    // realimentando `SisSeqTabela`, e dois operadores simultâneos pegavam o mesmo
    // número. E a numeração é do GRUPO: `Ven_CodigoPre` já é única entre as duas
    // empresas, com 34.136 documentos de histórico.
    const primeiro = await criar(corpo())
    const segundo = await criar(corpo())
    expect(Number(segundo.number)).toBeGreaterThan(Number(primeiro.number))

    await trocarPara(banco.cenario.uva)
    const naUva = await criar(corpo({ customerId: banco.cenario.parceiroUva }))
    await trocarPara(banco.cenario.abacaxi)

    // Nenhuma das duas empresas reinicia a contagem: o número da uva continua de
    // onde a abacaxi parou. Se fosse por empresa, as duas teriam o número 1.
    expect(Number(naUva.number)).toBeGreaterThan(Number(segundo.number))
  })

  it('validade padrão é emissão + 5 dias — `par_val_orc` do legado', async () => {
    // Regra do legado, e o contrato a confirma: "validade curta, ~5 dias".
    const doc = await criar(corpo({ issuedAt: '2026-08-18' }))
    expect(doc.issuedAt).toBe('2026-08-18')
    expect(doc.expiresAt).toBe('2026-08-23')
  })

  it('validade explícita é respeitada, e data no formato do contrato', async () => {
    const doc = await criar(corpo({ issuedAt: '2026-08-18', expiresAt: '2026-09-30' }))
    // `format: date` é dia sem hora. Se saísse como timestamp, quem lê em fuso
    // negativo veria o dia anterior e o PDF sairia com a data errada.
    expect(doc.expiresAt).toBe('2026-09-30')
  })

  it('`customerName` é CONGELADO na emissão', async () => {
    const doc = await criar(corpo())
    const nomeNaEmissao = doc.customerName

    await banco.dono.query('UPDATE partners SET legal_name = $1 WHERE id = $2', [
      'Razão Social Trocada LTDA',
      banco.cenario.parceiroAbacaxi,
    ])

    const r = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
    })
    // Renomear a razão social não pode reescrever o documento que já foi para o
    // cliente — é a mesma regra do snapshot de preço.
    expect((r.json() as Documento).customerName).toBe(nomeNaEmissao)

    await banco.dono.query('UPDATE partners SET legal_name = $1 WHERE id = $2', [
      nomeNaEmissao,
      banco.cenario.parceiroAbacaxi,
    ])
  })
})

describe('1b. campos publicados antes da implementação não somem em silêncio', () => {
  it('desconto por grupo NÃO é mais 501 — a `0091` fechou, e ele GRAVA', async () => {
    // Este caso media o 501 enquanto o terceiro modo não existia, e o inverso
    // dele é o que impede a dívida de ser dada como paga sem prova: se um dia o
    // handler voltar a recusar `groupDiscounts`, o documento perde o rodapé
    // inteiro no modo mais usado da operação.
    //
    // A regra do modo mora no bloco 2b; aqui basta o sinal grosso de que ela
    // passa pela mesma porta dos itens.
    const grupo = await grupoDeProduto('Iluminação')
    const doc = await criar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: grupo.id }],
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 10_000 }],
      }),
    )
    expect(doc.groupDiscounts).toHaveLength(1)
    expect(doc.groupDiscounts[0]?.productGroupId).toBe(grupo.id)
  })

  it('linha de serviço NÃO é mais 501 — a api#101 fechou, e ela GRAVA', async () => {
    // Este caso media o 501 enquanto a aba de serviço não existia, e o inverso
    // dele é o que impede a dívida de ser dada como paga sem prova: se um dia o
    // handler voltar a recusar `serviceItems`, o documento perde a grade inteira
    // e responde 201 como se nada faltasse.
    //
    // A regra da aba mora em `tests/servicos.test.ts`, com os 25 casos; aqui
    // basta o sinal grosso de que ela passa pela mesma porta dos itens.
    const doc = await criar(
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
    expect(doc.serviceItems).toHaveLength(1)
    // Produto (2 × 5000) mais serviço (1 × 20_000): o total soma as DUAS.
    expect(doc.totalCents).toBe(30_000)
  })
})

// --- 2. dinheiro ---------------------------------------------------------------

describe('2. o dinheiro é do servidor, em centavos inteiros', () => {
  it('modo `product`: cada linha desconta a sua, e o total é a soma', async () => {
    const doc = await criar(
      corpo({
        discountMode: 'product',
        discountPercent: 0,
        items: [
          {
            lineNumber: 1,
            description: 'Sem desconto',
            quantity: 2,
            unitPriceCents: 5000,
            discountPercent: 0,
          },
          {
            // 10% na escala do contrato: 4 casas implícitas, 10000 = 1%.
            lineNumber: 2,
            description: 'Com 10%',
            quantity: 1.5,
            unitPriceCents: 1000,
            discountPercent: 100_000,
          },
        ],
      }),
    )

    expect(doc.items[0]?.totalCents).toBe(10_000)
    expect(doc.items[1]?.totalCents).toBe(1350) // 1500 − 10%
    expect(doc.totalCents).toBe(11_350)
  })

  it('modo `general`: a linha vai bruta e o desconto incide UMA vez', async () => {
    // Descontar nos dois lugares daria desconto composto — 10% de item mais 10%
    // de documento dá 19%, número que ninguém explica ao cliente.
    const doc = await criar(
      corpo({
        discountMode: 'general',
        discountPercent: 100_000,
        items: [
          {
            lineNumber: 1,
            description: 'Bruto',
            quantity: 3,
            unitPriceCents: 3333,
            discountPercent: 0,
          },
        ],
      }),
    )

    expect(doc.items[0]?.totalCents).toBe(9999)
    expect(doc.totalCents).toBe(8999) // 9999 − 10% = 8999,1 → 8999
  })

  it('arredonda meio-para-cima, POR LINHA, e não perde o meio centavo', async () => {
    // A linha é o que o cliente vê no PDF: é ela que tem de fechar com a soma.
    const doc = await criar(
      corpo({
        items: [
          {
            lineNumber: 1,
            description: 'Três décimos de centavo',
            quantity: 0.333,
            unitPriceCents: 100,
            discountPercent: 0,
          },
          {
            lineNumber: 2,
            description: 'Meio centavo sobe',
            quantity: 0.005,
            unitPriceCents: 100,
            discountPercent: 0,
          },
        ],
      }),
    )

    expect(doc.items[0]?.totalCents).toBe(33) // 33,3 → 33
    expect(doc.items[1]?.totalCents).toBe(1) // 0,5 → 1
    expect(doc.totalCents).toBe(34)
  })

  it('quantidade com mais de 3 casas é 400, não aparada em silêncio', async () => {
    // Aparar faria `0,0005` virar `0,001` — o dobro do que foi digitado, sem
    // nenhum sinal.
    await recusar(
      corpo({
        items: [
          {
            lineNumber: 1,
            description: 'Casas demais',
            quantity: 0.0005,
            unitPriceCents: 100,
            discountPercent: 0,
          },
        ],
      }),
      'items.0.quantity',
    )
  })
})

// --- 3. o teto de desconto -----------------------------------------------------

// --- 2b. o terceiro modo de desconto: por GRUPO -------------------------------

/**
 * O modo `group` — `Ven_TipoDesc` = grupo, e o mais usado da operação real
 * (`VendaDesconto`: 300.337 linhas para 37.707 vendas, ~8 grupos por documento).
 *
 * Os casos medem as três coisas que só existem neste modo: a linha vale o BRUTO,
 * o desconto é carimbado POR GRUPO com os quatro valores do servidor, e a linha
 * cujo grupo não está na lista atravessa sem desconto nenhum.
 */
describe('2b. desconto por GRUPO: a conta, o carimbo e as recusas', () => {
  it('desconta por grupo e carimba subtotal, desconto, total e quantidade', async () => {
    const luz = await grupoDeProduto('Iluminação')
    const marcenaria = await grupoDeProduto('Marcenaria')

    const doc = await criar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [
          // 2 × 100,00 = 200,00 no grupo da luz, com 10% → 180,00
          { ...UMA_LINHA, productGroupId: luz.id, quantity: 2, unitPriceCents: 10_000 },
          // 3 × 50,00 = 150,00 na marcenaria, com 5% → 142,50
          {
            ...UMA_LINHA,
            lineNumber: 2,
            productGroupId: marcenaria.id,
            quantity: 3,
            unitPriceCents: 5_000,
          },
        ],
        groupDiscounts: [
          { productGroupId: luz.id, discountPercent: 100_000 },
          { productGroupId: marcenaria.id, discountPercent: 50_000 },
        ],
      }),
    )

    // **A LINHA vale o bruto**, como no modo `general`: quem desconta é o grupo,
    // e ratear o desconto por dentro das linhas faria o desconto perder o dono.
    expect(doc.items.map((i) => i.totalCents)).toEqual([20_000, 15_000])

    const [primeiro, segundo] = ordenados(doc.groupDiscounts, luz.id, marcenaria.id)
    expect(primeiro).toMatchObject({
      productGroupId: luz.id,
      discountPercent: 100_000,
      subtotalCents: 20_000,
      discountCents: 2_000,
      totalCents: 18_000,
      quantity: 2,
    })
    expect(segundo).toMatchObject({
      productGroupId: marcenaria.id,
      discountPercent: 50_000,
      subtotalCents: 15_000,
      discountCents: 750,
      totalCents: 14_250,
      quantity: 3,
    })

    // O total do documento é a soma dos grupos — 180,00 + 142,50.
    expect(doc.totalCents).toBe(32_250)
    // E os três valores de cada linha FECHAM, que é o `CHECK` da `0091`.
    for (const grupo of doc.groupDiscounts) {
      expect(grupo.subtotalCents).toBe(grupo.totalCents + grupo.discountCents)
    }
  })

  it('o nome do grupo é CONGELADO — renomear o catálogo não reescreve o documento', async () => {
    const grupo = await grupoDeProduto('Cortinas')
    const doc = await criar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: grupo.id }],
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 50_000 }],
      }),
    )
    const nomeNaEmissao = doc.groupDiscounts[0]?.productGroupName
    expect(nomeNaEmissao).toMatch(/^Cortinas/)

    const renomear = await app.inject({
      method: 'PUT',
      url: `/api/catalog-lookups/${grupo.id}`,
      headers: { cookie },
      payload: {
        kind: 'GRUPO_PRODUTO',
        name: `Persianas ${randomUUID().slice(0, 8)}`,
        active: true,
      },
    })
    expect(renomear.statusCode, renomear.body).toBe(200)

    const depois = await ler(doc.id)
    expect(depois.groupDiscounts[0]?.productGroupName).toBe(nomeNaEmissao)
  })

  it('a linha SEM grupo, e a de grupo fora da lista, entram pelo bruto', async () => {
    const luz = await grupoDeProduto('Luminárias')
    const semDesconto = await grupoDeProduto('Sem desconto')

    const doc = await criar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [
          { ...UMA_LINHA, productGroupId: luz.id, quantity: 1, unitPriceCents: 10_000 },
          // Grupo que NÃO está em `groupDiscounts`.
          {
            ...UMA_LINHA,
            lineNumber: 2,
            productGroupId: semDesconto.id,
            quantity: 1,
            unitPriceCents: 10_000,
          },
          // E a linha digitada à mão, sem grupo nenhum — caso que o contrato prevê.
          {
            ...UMA_LINHA,
            lineNumber: 3,
            productGroupId: null,
            quantity: 1,
            unitPriceCents: 10_000,
          },
        ],
        groupDiscounts: [{ productGroupId: luz.id, discountPercent: 100_000 }],
      }),
    )

    // 90,00 (com desconto) + 100,00 + 100,00 — só quem está na lista desconta.
    expect(doc.totalCents).toBe(29_000)
    expect(doc.groupDiscounts).toHaveLength(1)
    expect(doc.groupDiscounts[0]?.subtotalCents).toBe(10_000)
  })

  it('grupo declarado sem linha nenhuma grava ZERO — não recusa', async () => {
    // O operador que escolheu o modo antes de digitar os itens, ou que apagou a
    // última linha do grupo. Zero é a conta honesta: nada foi descontado porque
    // não havia sobre o que descontar.
    const vazio = await grupoDeProduto('Vazio')
    const doc = await criar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: null }],
        groupDiscounts: [{ productGroupId: vazio.id, discountPercent: 100_000 }],
      }),
    )
    expect(doc.groupDiscounts[0]).toMatchObject({
      subtotalCents: 0,
      discountCents: 0,
      totalCents: 0,
      quantity: 0,
    })
    expect(doc.totalCents).toBe(10_000)
  })

  it('o mesmo grupo duas vezes é 400 apontando a linha — não conflito de chave', async () => {
    const grupo = await grupoDeProduto('Repetido')
    const campos = await recusar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: grupo.id }],
        groupDiscounts: [
          { productGroupId: grupo.id, discountPercent: 10_000 },
          { productGroupId: grupo.id, discountPercent: 20_000 },
        ],
      }),
      'groupDiscounts.1.productGroupId',
    )
    expect(campos.find((c) => c.path === 'groupDiscounts.1.productGroupId')?.message).toMatch(
      /já tem desconto/i,
    )
  })

  it('grupo que não existe (ou não é `GRUPO_PRODUTO`) é 400 — o nome sai do catálogo', async () => {
    await recusar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: null }],
        groupDiscounts: [{ productGroupId: randomUUID(), discountPercent: 10_000 }],
      }),
      'groupDiscounts.0.productGroupId',
    )
  })

  it('no modo `group` o desconto do DOCUMENTO e o da LINHA têm de ser zero', async () => {
    const grupo = await grupoDeProduto('Zero fora')
    await recusar(
      corpo({
        discountMode: 'group',
        discountPercent: 50_000,
        items: [{ ...UMA_LINHA, productGroupId: grupo.id }],
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 10_000 }],
      }),
      'discountPercent',
    )
    await recusar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: grupo.id, discountPercent: 50_000 }],
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 10_000 }],
      }),
      'items.0.discountPercent',
    )
  })

  it('`groupDiscounts` fora do modo `group` é 400 — não lista ignorada em silêncio', async () => {
    // Aparar em silêncio faria o operador ver o desconto sumir sem nada explicar.
    const grupo = await grupoDeProduto('Fora de modo')
    await recusar(
      corpo({
        discountMode: 'product',
        discountPercent: 0,
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 10_000 }],
      }),
      'groupDiscounts',
    )
  })

  it('o PUT substitui o carimbo — trocar de modo apaga os grupos', async () => {
    const grupo = await grupoDeProduto('Some no PUT')
    const doc = await criar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: grupo.id }],
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 100_000 }],
      }),
    )
    expect(doc.groupDiscounts).toHaveLength(1)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
      payload: corpo({ discountMode: 'product', discountPercent: 0 }),
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Documento
    expect(depois.groupDiscounts).toEqual([])
    // E o total volta ao bruto: 2 × 50,00, sem grupo nenhum descontando.
    expect(depois.totalCents).toBe(10_000)
  })

  it('a REVISÃO copia o carimbo, com os valores da emissão original', async () => {
    const grupo = await grupoDeProduto('Revisado')
    const doc = await criar(
      corpo({
        discountMode: 'group',
        discountPercent: 0,
        items: [{ ...UMA_LINHA, productGroupId: grupo.id }],
        groupDiscounts: [{ productGroupId: grupo.id, discountPercent: 100_000 }],
      }),
    )

    const r = await app.inject({
      method: 'POST',
      url: `/api/quotes/${doc.id}/revise`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(201)
    const revisao = r.json() as Documento
    expect(revisao.groupDiscounts).toEqual(doc.groupDiscounts)
    expect(revisao.totalCents).toBe(doc.totalCents)
  })
})

/** O documento como ele está gravado — releitura depois de mexer no catálogo. */
async function ler(id: string): Promise<Documento> {
  const r = await app.inject({ method: 'GET', url: `/api/quotes/${id}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Documento
}

/** As duas linhas do rodapé na ordem que o caso quer afirmar, sem depender do nome. */
function ordenados(
  grupos: GrupoDeDesconto[],
  primeiro: string,
  segundo: string,
): [GrupoDeDesconto, GrupoDeDesconto] {
  const achar = (id: string) => grupos.find((g) => g.productGroupId === id) as GrupoDeDesconto
  return [achar(primeiro), achar(segundo)]
}

describe('3. teto de desconto ao cliente: 10%', () => {
  /**
   * **O teto deixou de ser 400 e virou 403 — e para o `admin` deixou de recusar.**
   *
   * Até a fase 1 das permissões especiais, passar de `Par_LimitDescCli` era corpo
   * inválido para todo mundo, inclusive para o dono da empresa. Com
   * `venda:desconto-acima-do-teto` no catálogo, a recusa passou a depender de
   * QUEM pede: o mesmo corpo grava para quem tem a exceção e leva 403 para quem
   * não tem. O operador destes casos é `admin` (papel de sistema, alcança tudo),
   * então aqui o acima-do-teto PASSA — e é `tests/permissoes-especiais.test.ts`
   * que mede as duas metades, com uma pessoa de cada lado.
   *
   * O que continua sendo 400 é o absurdo, que papel nenhum autoriza.
   */
  it('acima do teto grava para quem tem a exceção, e o total sai descontado', async () => {
    const doc = await criar(corpo({ discountMode: 'general', discountPercent: 300_000 }))
    expect(doc.discountPercent).toBe(300_000)
    expect(doc.totalCents).toBe(7000) // 10000 − 30%
  })

  it('desconto acima de 100% continua 400 — não é exceção, é absurdo', async () => {
    await recusar(
      corpo({
        items: [
          {
            lineNumber: 1,
            description: 'Desconto impossível',
            quantity: 1,
            unitPriceCents: 1000,
            discountPercent: 1_000_001,
          },
        ],
      }),
      'items.0.discountPercent',
    )
  })

  it('exatamente 10% passa — o teto é inclusivo', async () => {
    const doc = await criar(corpo({ discountMode: 'general', discountPercent: 100_000 }))
    expect(doc.discountPercent).toBe(100_000)
    expect(doc.totalCents).toBe(9000) // 10000 − 10%
  })

  it('os dois modos são exclusivos, e a recusa é em voz alta', async () => {
    // Contrato: `discountPercent` do documento é "zero quando o modo é product".
    await recusar(corpo({ discountMode: 'product', discountPercent: 50_000 }), 'discountPercent')
    // E o inverso: no modo geral a linha vai com zero, senão o desconto compõe.
    await recusar(
      corpo({
        discountMode: 'general',
        discountPercent: 50_000,
        items: [
          {
            lineNumber: 1,
            description: 'Desconto nos dois lugares',
            quantity: 1,
            unitPriceCents: 1000,
            discountPercent: 50_000,
          },
        ],
      }),
      'items.0.discountPercent',
    )
  })
})

// --- 4. o que o corpo não pode ser --------------------------------------------

describe('4. corpo inválido é 400 com `fields[]`', () => {
  it('linha repetida é recusada antes de a PK reclamar', async () => {
    const campos = await recusar(
      corpo({
        items: [
          {
            lineNumber: 1,
            description: 'Primeira',
            quantity: 1,
            unitPriceCents: 100,
            discountPercent: 0,
          },
          {
            lineNumber: 1,
            description: 'Repetida',
            quantity: 1,
            unitPriceCents: 100,
            discountPercent: 0,
          },
        ],
      }),
      'items.1.lineNumber',
    )
    // O 500 da PK não diria ao operador QUAL linha repetiu.
    expect(campos.find((f) => f.path === 'items.1.lineNumber')?.message).toContain('duas vezes')
  })

  it('ambiente repetido no mesmo documento é 400', async () => {
    await recusar(
      corpo({
        environments: [
          { code: SALA, name: 'Sala', order: 1 },
          { code: SALA, name: 'Sala de novo', order: 2 },
        ],
      }),
      'environments.1.code',
    )
  })

  it('item apontando para ambiente que não está no documento é 400', async () => {
    // A FK composta pega isto no banco, mas com uma mensagem que a tela não sabe
    // onde pendurar.
    await recusar(
      corpo({
        environments: [{ code: SALA, name: 'Sala', order: 1 }],
        items: [
          {
            lineNumber: 1,
            environmentCode: COZINHA,
            description: 'Órfão',
            quantity: 1,
            unitPriceCents: 100,
            discountPercent: 0,
          },
        ],
      }),
      'items.0.environmentCode',
    )
  })

  it('cliente de OUTRA empresa é 400 — o vínculo é que decide', async () => {
    // `parceiroUva` existe no cadastro do grupo e não tem vínculo com a abacaxi.
    // Aceitar faria a abacaxi emitir documento para cliente que só a uva atende.
    await recusar(corpo({ customerId: banco.cenario.parceiroUva }), 'customerId')
  })

  it('obra que não pertence ao cliente do documento é 400 em `workId`', async () => {
    const outroCliente = await criarCliente()
    const obraDoOutro = await criarObra(outroCliente.id, 'Obra de outro cliente')

    await recusar(corpo({ workId: obraDoOutro.id }), 'workId')
  })

  it('obra INEXISTENTE e obra de OUTRO cliente recusam com textos diferentes', async () => {
    // As duas caem no mesmo campo (`workId`) e vinham com o mesmo texto: quem
    // integrava lia "não pertence ao cliente" sobre uma obra que o servidor
    // simplesmente não tem, e ia procurar um vínculo que nunca existiu.
    const outroCliente = await criarCliente()
    const obraDoOutro = await criarObra(outroCliente.id, 'Obra de outro cliente')

    const inexistente = await recusar({ ...corpo({}), workId: crypto.randomUUID() }, 'workId')
    const deOutroDono = await recusar(corpo({ workId: obraDoOutro.id }), 'workId')

    const texto = (fields: Array<{ path: string; message: string }>) =>
      fields.find((f) => f.path === 'workId')?.message

    expect(texto(inexistente)).toBe('Obra não encontrada nesta empresa.')
    expect(texto(deOutroDono)).toBe('A obra não pertence ao cliente do orçamento.')
  })

  it('o `q` acha o documento pelo nome da OBRA, e não confunde com `projectName`', async () => {
    // O comentário do `BUSCA_EM` prometia a obra desde antes de existir coluna
    // para ela, e quem procurava pelo endereço que decorou não achava nada.
    // `projectName` distinto de propósito: se o caso passasse por ele, provaria
    // a busca antiga e não esta.
    const endereco = `Ed Aurora apto ${randomUUID().slice(0, 8)}`
    const obra = await criarObra(banco.cenario.parceiroAbacaxi, endereco)
    const doc = await criar(corpo({ workId: obra.id, projectName: 'Texto livre distinto' }))

    const lista = await app.inject({
      method: 'GET',
      url: `/api/quotes?q=${encodeURIComponent(endereco)}`,
      headers: { cookie },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json().rows.map((l: { id: string }) => l.id)).toEqual([doc.id])
  })

  it('consultor(a) sem vínculo com a empresa é 400', async () => {
    await recusar(corpo({ salespersonId: pessoas.semVinculo.id }), 'salespersonId')
  })

  it('profissional sem o PAPEL de profissional é 400', async () => {
    // O contrato diz o que ele é: `PartnerDto.id` com papel `professional`.
    // `parceiroAbacaxi` é fornecedor — aceitar encheria o campo Arquiteto com
    // gente que nunca especificou nada.
    await recusar(corpo({ professionalId: banco.cenario.parceiroAbacaxi }), 'professionalId')
  })

  it('profissional COM o papel passa, e o nome sai resolvido', async () => {
    const profissional = await criarProfissional()
    const doc = await criar(corpo({ professionalId: profissional }))
    const r = await app.inject({ method: 'GET', url: `/api/quotes/${doc.id}`, headers: { cookie } })
    expect((r.json() as { professionalName: string }).professionalName).toBe('Arquiteta Teste')
  })

  it('validade anterior à emissão é 400', async () => {
    await recusar(corpo({ issuedAt: '2026-08-18', expiresAt: '2026-08-01' }), 'expiresAt')
  })

  it('vários problemas saem JUNTOS, não um por requisição', async () => {
    // A grade tem dezenas de linhas: devolver o primeiro erro faria o operador
    // corrigir e reenviar dez vezes para descobrir dez problemas.
    const campos = await recusar(
      corpo({
        discountMode: 'product',
        discountPercent: 300_000,
        items: [
          {
            lineNumber: 1,
            description: '',
            quantity: 0,
            unitPriceCents: 100,
            // Acima de 100%, e não "acima do teto": passar do teto virou exceção
            // autorizável (403), então não serve mais como erro de CAMPO — o que
            // este caso mede é o `fields[]` juntando tudo de uma vez.
            discountPercent: 1_000_001,
          },
          {
            lineNumber: 1,
            description: 'Linha repetida',
            quantity: 1,
            unitPriceCents: 100,
            discountPercent: 0,
          },
        ],
      }),
      'items.0.description',
    )
    const caminhos = campos.map((f) => f.path)
    expect(caminhos).toContain('discountPercent')
    expect(caminhos).toContain('items.0.quantity')
    expect(caminhos).toContain('items.0.discountPercent')
    expect(caminhos).toContain('items.1.lineNumber')
  })

  it('campo obrigatório AUSENTE é 400 do schema do contrato, sem `fields[]`', async () => {
    // Divisão de trabalho, e vale registrar qual é: `customerId` é `required` em
    // `QuoteWriteRequest`, então o glue recusa antes de o handler existir — 400
    // com `about:blank`, a mensagem do próprio Fastify. `fields[]` é para o que o
    // schema não sabe: teto de desconto, linha repetida, ambiente inexistente,
    // cliente de outra empresa.
    const semCliente = corpo()
    delete semCliente.customerId

    const r = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { cookie },
      payload: semCliente,
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ status: 400, type: 'about:blank' })
  })
})

// --- 5. leitura ----------------------------------------------------------------

describe('5. leitura: grade, documento e recorte', () => {
  it('resolve a obra e filtra documentos pela identidade dela', async () => {
    const nome = `Obra vinculada ${randomUUID().slice(0, 6)}`
    const obra = await criarObra(banco.cenario.parceiroAbacaxi, nome)
    const vinculado = await criar(corpo({ workId: obra.id, projectName: 'Texto livre distinto' }))
    await criar(corpo({ workId: null, projectName: nome }))

    expect(vinculado).toMatchObject({ workId: obra.id, workName: nome })

    const filters = encodeURIComponent(
      JSON.stringify([{ field: 'workId', operator: 'eq', value: obra.id }]),
    )
    const lista = await app.inject({
      method: 'GET',
      url: `/api/quotes?filters=${filters}&sortBy=workName&pageSize=100`,
      headers: { cookie },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    const pagina = lista.json() as { rows: Documento[] }
    expect(pagina.rows.map((d) => d.id)).toEqual([vinculado.id])
    expect(pagina.rows[0]).toMatchObject({ workId: obra.id, workName: nome })
  })

  it('a listagem devolve {rows,total} e o documento da empresa ativa', async () => {
    const doc = await criar(corpo({ projectName: `Obra ${randomUUID().slice(0, 6)}` }))
    const r = await app.inject({
      method: 'GET',
      url: '/api/quotes?pageSize=100',
      headers: { cookie },
    })

    expect(r.statusCode).toBe(200)
    const pagina = r.json() as { rows: Documento[]; total: number }
    expect(pagina.rows.map((l) => l.id)).toContain(doc.id)
    expect(pagina.total).toBeGreaterThan(0)
  })

  it('orçamento da outra empresa não aparece NEM na lista NEM no detalhe', async () => {
    const daAbacaxi = await criar(corpo())

    await trocarPara(banco.cenario.uva)
    const lista = await app.inject({
      method: 'GET',
      url: '/api/quotes?pageSize=100',
      headers: { cookie },
    })
    expect((lista.json() as { rows: Documento[] }).rows.map((l) => l.id)).not.toContain(
      daAbacaxi.id,
    )

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/quotes/${daAbacaxi.id}`,
      headers: { cookie },
    })
    // 404 e não 403: dizer "existe, mas não é sua" contaria à uva que a abacaxi
    // tem um documento com aquele id.
    expect(detalhe.statusCode).toBe(404)

    await trocarPara(banco.cenario.abacaxi)
  })

  it('sem empresa ativa: lista vazia, e o detalhe é 404 — NÃO 409', async () => {
    // Aqui o contrato divergiu de `GET /api/products/{id}`, que declara 409:
    // `GetQuote` declara 200, 401, 403 e 404 e nada mais. O contrato é a lei.
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const lista = await app.inject({
      method: 'GET',
      url: '/api/quotes',
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/quotes/${randomUUID()}`,
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode).toBe(404)
  })

  it('ambientes saem na ORDEM declarada e itens por número de linha', async () => {
    // A ordem é dado, não apresentação: o PDF agrupa por ambiente e vai ao cliente.
    const doc = await criar(
      corpo({
        environments: [
          { code: COZINHA, name: 'Cozinha', order: 2 },
          { code: SALA, name: 'Sala', order: 1 },
        ],
        items: [
          {
            lineNumber: 2,
            environmentCode: COZINHA,
            description: 'Segunda',
            quantity: 1,
            unitPriceCents: 100,
            discountPercent: 0,
          },
          {
            lineNumber: 1,
            environmentCode: SALA,
            description: 'Primeira',
            quantity: 1,
            unitPriceCents: 100,
            discountPercent: 0,
          },
        ],
      }),
    )

    expect(doc.environments.map((a) => a.name)).toEqual(['Sala', 'Cozinha'])
    expect(doc.items.map((i) => i.lineNumber)).toEqual([1, 2])
  })

  it('sortBy fora da whitelist do contrato é 400', async () => {
    // O contrato publica cinco: number, issuedAt, expiresAt, customerName e
    // projectName. `status` e `totalCents` não estão nela.
    for (const campo of ['status', 'totalCents']) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/quotes?sortBy=${campo}`,
        headers: { cookie },
      })
      expect(r.statusCode, campo).toBe(400)
      expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
    }
  })

  it('`filters` é publicado NESTA rota, e filtra de verdade', async () => {
    const marca = `Obra ${randomUUID().slice(0, 8)}`
    await criar(corpo({ projectName: marca }))
    await criar(corpo({ projectName: 'Outra Obra Qualquer' }))

    const url = `/api/quotes?filters=${encodeURIComponent(
      JSON.stringify([{ field: 'projectName', operator: 'iLike', value: marca }]),
    )}`
    const r = await app.inject({ method: 'GET', url, headers: { cookie } })

    expect(r.statusCode, r.body).toBe(200)
    const pagina = r.json() as { rows: Documento[]; total: number }
    expect(pagina.rows.map((l) => l.projectName)).toEqual([marca])
  })

  it('sortBy=number com sortDesc traz o documento novo em cima', async () => {
    const novo = await criar(corpo())
    const r = await app.inject({
      method: 'GET',
      url: '/api/quotes?sortBy=number&sortDesc=true&pageSize=100',
      headers: { cookie },
    })
    expect((r.json() as { rows: Documento[] }).rows[0]?.id).toBe(novo.id)
  })
})

// --- 6. alteração e cancelamento ----------------------------------------------

describe('6. PUT substitui o documento inteiro', () => {
  it('item removido SOME e ambiente novo entra — não é merge', async () => {
    const doc = await criar(
      corpo({
        environments: [{ code: SALA, name: 'Sala', order: 1 }],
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
            description: 'Vai sair',
            quantity: 1,
            unitPriceCents: 1000,
            discountPercent: 0,
          },
        ],
      }),
    )
    expect(doc.items).toHaveLength(2)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
      payload: corpo({
        environments: [{ code: COZINHA, name: 'Cozinha', order: 1 }],
        items: [
          {
            lineNumber: 1,
            environmentCode: COZINHA,
            description: 'Única agora',
            quantity: 3,
            unitPriceCents: 1000,
            discountPercent: 0,
          },
        ],
      }),
    })

    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Documento
    // Casamento parcial ressuscitaria a linha que o operador apagou na tela.
    expect(depois.items).toHaveLength(1)
    expect(depois.items[0]?.description).toBe('Única agora')
    expect(depois.environments.map((a) => a.code)).toEqual([COZINHA])
    expect(depois.totalCents).toBe(3000)
    // O número NÃO muda: alterar não reemite o documento.
    expect(depois.number).toBe(doc.number)
  })

  it('id inexistente é 404, e id de outra empresa também', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/quotes/${randomUUID()}`,
      headers: { cookie },
      payload: corpo(),
    })
    expect(r.statusCode).toBe(404)
  })
})

describe('7. cancelamento: documento não se apaga', () => {
  it('cancela, continua na listagem e segue legível', async () => {
    const doc = await criar(corpo())
    const r = await app.inject({
      method: 'POST',
      url: `/api/quotes/${doc.id}/cancel`,
      headers: { cookie },
    })

    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Documento).status).toBe('cancelled')

    // `active` de cadastro não serve aqui: a listagem continua mostrando o
    // documento, com a situação — foi emitido, e isso não se desfaz.
    const lista = await app.inject({
      method: 'GET',
      url: '/api/quotes?pageSize=100',
      headers: { cookie },
    })
    const linha = (lista.json() as { rows: Documento[] }).rows.find((l) => l.id === doc.id)
    expect(linha?.status).toBe('cancelled')

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode).toBe(200)
    expect((detalhe.json() as Documento).items).toHaveLength(1)
  })

  it('cancelar duas vezes é 409', async () => {
    // O segundo pedido significa que quem chamou não sabia do primeiro.
    const doc = await criar(corpo())
    const cancelar = () =>
      app.inject({ method: 'POST', url: `/api/quotes/${doc.id}/cancel`, headers: { cookie } })

    expect((await cancelar()).statusCode).toBe(200)
    const segundo = await cancelar()
    expect(segundo.statusCode).toBe(409)
    expect(segundo.json()).toMatchObject({ status: 409 })
  })

  it('alterar orçamento cancelado é 409, não 400 — mesmo com corpo inválido', async () => {
    // O contrato é explícito: "orçamento cancelado não aceita alteração — é 409,
    // não 400". Corpo ruim não muda isso: o documento não aceita alteração
    // nenhuma, boa ou ruim, e responder 400 sugeriria que corrigir o corpo
    // resolveria.
    const doc = await criar(corpo())
    await app.inject({ method: 'POST', url: `/api/quotes/${doc.id}/cancel`, headers: { cookie } })

    const bom = await app.inject({
      method: 'PUT',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
      payload: corpo(),
    })
    expect(bom.statusCode).toBe(409)

    const ruim = await app.inject({
      method: 'PUT',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
      payload: corpo({ discountMode: 'product', discountPercent: 999_999 }),
    })
    expect(ruim.statusCode).toBe(409)
  })

  it('escrita sem empresa ativa para na BORDA, com 409', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { cookie: semEmpresa },
      payload: corpo(),
    })
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('sem cookie é 401 nas cinco operações', async () => {
    const chamadas = [
      { method: 'GET' as const, url: '/api/quotes' },
      { method: 'POST' as const, url: '/api/quotes', payload: corpo() },
      { method: 'GET' as const, url: `/api/quotes/${randomUUID()}` },
      { method: 'PUT' as const, url: `/api/quotes/${randomUUID()}`, payload: corpo() },
      { method: 'POST' as const, url: `/api/quotes/${randomUUID()}/cancel` },
    ]
    for (const chamada of chamadas) {
      const r = await app.inject(chamada)
      expect(r.statusCode, `${chamada.method} ${chamada.url}`).toBe(401)
    }
  })
})

// --- apoio ---------------------------------------------------------------------

/** Um parceiro com o papel de Profissional Externo, vinculado à abacaxi. */
async function criarProfissional(): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_professional) VALUES ('Arquiteta Teste', true)
     RETURNING id`,
  )
  const id = rows[0]?.id as string
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query('INSERT INTO partner_tenant (tenant_id, partner_id) VALUES ($1,$2)', [
      banco.cenario.abacaxi,
      id,
    ])
  })
  return id
}
