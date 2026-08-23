/**
 * `/api/services` e a ABA SERVIÇOS do documento, pela borda HTTP.
 *
 * A `0034` criou as tabelas sem rota; a web#308 publicou o contrato; a `0075` pôs
 * o cadastro por EMPRESA e deu à linha do documento o que faltava (ambiente,
 * percentual do eletricista e o valor dele). Aqui se prova o que a costura
 * promete, e principalmente as três coisas que são do SERVIDOR e que nenhum
 * cliente pode decidir:
 *
 *   1. a herança de `electricianPercent` — `null` herda, `0` é override;
 *   2. `electricianAmountCents`, calculado sobre o total da linha;
 *   3. o total do documento somando as DUAS coleções.
 *
 * **Falsificado à mão** (2026-08-23): trocando `subirBanco('nenhuma')` por
 * `'rls-off'`, o caso 2.3 reprova — o serviço da uva aparece na lista da abacaxi.
 * A env `CABINET_SABOTAGEM` não alcança este arquivo (o modo é fixo no
 * argumento), como em `depositos.test.ts` e `estoque.test.ts`.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SALA = '11111111-1111-4111-8111-111111111111'
/** 10% na escala do contrato: inteiro com 4 casas implícitas. */
const DEZ_PORCENTO = 100_000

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

type Servico = {
  id: string
  code: string
  description: string
  priceCents: number
  electricianPercent: number
  type: string | null
  installationMinutes: number | null
  nfseCode: string | null
  productGroup: string | null
  priceLocked: boolean
  delivery: boolean
  active: boolean
}

type LinhaDeServico = {
  lineNumber: number
  environmentCode: string | null
  serviceId: string | null
  description: string
  quantity: number
  unitPriceCents: number
  discountPercent: number
  electricianPercent: number
  electricianAmountCents: number
  totalCents: number
}

type Documento = {
  id: string
  totalCents: number
  items: Array<{ lineNumber: number; totalCents: number }>
  serviceItems: LinhaDeServico[]
}

// --- 1. o cadastro ---------------------------------------------------------------

describe('1. o cadastro de serviço', () => {
  it('cria com 201 e devolve as onze colunas do contrato', async () => {
    const criado = await criar({
      code: 'INST-01',
      description: 'Instalação de luminária',
      priceCents: 30_000,
      electricianPercent: 40 * 10_000,
      type: 'MAO DE OBRA',
      installationMinutes: 90,
      nfseCode: '7.02',
      productGroup: 'SERVICOS',
      priceLocked: false,
      delivery: false,
      active: true,
    })

    expect(criado.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(criado.priceCents).toBe(30_000)
    expect(criado.electricianPercent).toBe(400_000)
    expect(criado.installationMinutes).toBe(90)
    expect(criado.nfseCode).toBe('7.02')
    expect(criado.delivery).toBe(false)
  })

  it('`delivery` é coluna, não código mágico — o FRETE do legado não é pseudo-produto', async () => {
    // `GrupoProduto` guardava `1001 = FRETE` para o frete caber na tela de
    // produto. Aqui ele é um serviço como outro qualquer, com uma flag.
    const frete = await criar({ code: 'FRETE', description: 'Entrega', delivery: true })
    expect(frete.delivery).toBe(true)
  })

  it('código repetido NA EMPRESA é 409 com a URN própria', async () => {
    await criar({ code: 'DUPLA', description: 'Primeira' })
    const r = await app.inject({
      method: 'POST',
      url: '/api/services',
      headers: { cookie },
      payload: corpoDeServico({ code: 'DUPLA', description: 'Segunda' }),
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:codigo-ja-cadastrado' })
  })

  it('campos vazios saem JUNTOS em `fields[]`, e não um por requisição', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/services',
      headers: { cookie },
      payload: corpoDeServico({
        code: '  ',
        description: null,
        priceCents: -1,
        electricianPercent: 2_000_000,
      }),
    })
    expect(r.statusCode, r.body).toBe(400)
    const corpo = r.json() as { fields: Array<{ path: string }> }
    expect(corpo.fields.map((f) => f.path).sort()).toEqual([
      'code',
      'description',
      'electricianPercent',
      'priceCents',
    ])
  })

  it('`priceCents: 0` é preço declarado, não campo faltando', async () => {
    // A diferença que o handler escreve: o que tem zero significativo aceita o
    // zero, o que não tem recusa em voz alta. Serviço orçado caso a caso existe.
    const orcado = await criar({
      code: 'CASO-A-CASO',
      description: 'Projeto sob medida',
      priceCents: 0,
      priceLocked: true,
    })
    expect(orcado.priceCents).toBe(0)
    expect(orcado.priceLocked).toBe(true)
  })

  it('`PUT` substitui o registro INTEIRO: o que não vem, APAGA', async () => {
    const antes = await criar({
      code: 'PUT-1',
      description: 'Com tudo preenchido',
      type: 'VISITA',
      nfseCode: '7.03',
      installationMinutes: 30,
    })
    expect(antes.type).toBe('VISITA')

    const r = await app.inject({
      method: 'PUT',
      url: `/api/services/${antes.id}`,
      headers: { cookie },
      payload: corpoDeServico({ code: 'PUT-1', description: 'Agora pelado' }),
    })
    expect(r.statusCode, r.body).toBe(200)
    const depois = r.json() as Servico
    expect(depois.type).toBeNull()
    expect(depois.nfseCode).toBeNull()
    expect(depois.installationMinutes).toBeNull()
  })
})

// --- 2. o recorte por empresa ----------------------------------------------------

describe('2. o cadastro é da EMPRESA — a 0075 desfez a analogia com produto', () => {
  it('a listagem traz o que esta empresa cadastrou, ordenada por `code`', async () => {
    const lista = await listar()
    const codigos = lista.rows.map((s) => s.code)
    expect(codigos).toContain('INST-01')
    expect(codigos).toEqual([...codigos].sort())
  })

  it('o serviço da outra empresa não aparece, e o PUT nele é 404', async () => {
    const lista = await listar()
    expect(lista.rows.map((s) => s.id)).not.toContain(banco.cenario.servicoUva)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/services/${banco.cenario.servicoUva}`,
      headers: { cookie },
      payload: corpoDeServico({ code: 'INVASAO', description: 'Invasão' }),
    })
    expect(r.statusCode, r.body).toBe(404)
  })

  it('o MESMO código vive nas duas empresas — a única é `(tenant_id, code)`', async () => {
    // O cenário semeia `SRV-<sufixo>` nas DUAS empresas, com o mesmo `code` e ids
    // diferentes. Enquanto `uq_services_code` era só `(code)`, a segunda semente
    // teria estourado — o seed é a primeira prova de que a unicidade não
    // atravessa.
    //
    // E a prova pelo lado da LEITURA, que é a que importa: com o mesmo código nas
    // duas, quem lê tem de receber o id DA SUA. Um recorte quebrado aqui
    // devolveria o serviço da vizinha sem nenhum sinal de que trocou de empresa.
    const { abacaxi, uva, servicoAbacaxi, servicoUva } = banco.cenario
    expect(servicoAbacaxi).not.toBe(servicoUva)

    const [aqui, la] = await Promise.all([
      servicoPorEmpresa(abacaxi, servicoAbacaxi),
      servicoPorEmpresa(uva, servicoUva),
    ])
    expect(aqui.code).toBe(la.code)
    expect(aqui.id).toBe(servicoAbacaxi)
    expect(la.id).toBe(servicoUva)

    // E a listagem da sessão (abacaxi) traz o dela, nunca o da uva.
    const naLista = (await listar(`?q=${aqui.code}`)).rows
    expect(naLista.map((s) => s.id)).toEqual([servicoAbacaxi])
  })

  it('`sortBy` fora da whitelist é 400, e `pageSize` acima de 100 também', async () => {
    for (const qs of ['?sortBy=tenant_id', '?sortBy=electricianPercent', '?pageSize=101']) {
      const r = await app.inject({ method: 'GET', url: `/api/services${qs}`, headers: { cookie } })
      expect(r.statusCode, r.body).toBe(400)
    }
  })

  it('`q` procura por código e por descrição', async () => {
    await criar({ code: 'BUSCA-XYZ', description: 'Projeto luminotécnico' })
    expect((await listar('?q=BUSCA-XYZ')).rows.map((s) => s.code)).toEqual(['BUSCA-XYZ'])
    expect((await listar('?q=luminotécnico')).rows.map((s) => s.code)).toEqual(['BUSCA-XYZ'])
  })
})

// --- 3. a aba no documento -------------------------------------------------------

describe('3. a aba Serviços do orçamento', () => {
  it('grava a linha e soma as DUAS coleções no total do documento', async () => {
    const servico = await criar({
      code: 'ABA-1',
      description: 'Instalação',
      priceCents: 30_000,
      electricianPercent: 40 * 10_000,
    })
    const doc = await criarOrcamento({
      serviceItems: [
        linhaDeServico({ serviceId: servico.id, quantity: 3, unitPriceCents: 30_000 }),
      ],
    })

    expect(doc.serviceItems).toHaveLength(1)
    expect(doc.serviceItems[0]?.totalCents).toBe(90_000)
    // Produto (2 × 5000 = 10_000) MAIS serviço (3 × 30_000 = 90_000).
    expect(doc.items[0]?.totalCents).toBe(10_000)
    expect(doc.totalCents).toBe(100_000)
  })

  it('`electricianPercent: null` HERDA do cadastro, no momento da gravação', async () => {
    const servico = await criar({
      code: 'HERDA-1',
      description: 'Instalação com eletricista',
      electricianPercent: 40 * 10_000,
    })
    const doc = await criarOrcamento({
      serviceItems: [
        linhaDeServico({
          serviceId: servico.id,
          quantity: 1,
          unitPriceCents: 100_000,
          electricianPercent: null,
        }),
      ],
    })

    const linha = doc.serviceItems[0] as LinhaDeServico
    expect(linha.electricianPercent).toBe(400_000)
    // 40% de R$ 1.000,00 — calculado pelo servidor, nunca recebido.
    expect(linha.electricianAmountCents).toBe(40_000)
  })

  it('`electricianPercent: 0` é OVERRIDE, não ausência — esta linha não paga instalador', async () => {
    // O caso que `?? ` quebraria: `0 ?? herdado` daria zero por acidente, e aqui
    // o zero precisa valer por DECISÃO. Se a herança vencesse, sairia 400_000.
    const servico = await criar({
      code: 'OVERRIDE-0',
      description: 'Instalação',
      electricianPercent: 40 * 10_000,
    })
    const doc = await criarOrcamento({
      serviceItems: [
        linhaDeServico({
          serviceId: servico.id,
          quantity: 1,
          unitPriceCents: 100_000,
          electricianPercent: 0,
        }),
      ],
    })

    expect(doc.serviceItems[0]?.electricianPercent).toBe(0)
    expect(doc.serviceItems[0]?.electricianAmountCents).toBe(0)
  })

  it('linha AVULSA (sem `serviceId`) herda de ZERO — não há cadastro de onde herdar', async () => {
    const doc = await criarOrcamento({
      serviceItems: [
        linhaDeServico({
          serviceId: null,
          description: 'Serviço digitado à mão',
          quantity: 1,
          unitPriceCents: 50_000,
          electricianPercent: null,
        }),
      ],
    })
    expect(doc.serviceItems[0]?.serviceId).toBeNull()
    expect(doc.serviceItems[0]?.electricianPercent).toBe(0)
  })

  it('o valor do eletricista sai do total DEPOIS do desconto da linha', async () => {
    const servico = await criar({ code: 'DESC-1', description: 'Instalação' })
    const doc = await criarOrcamento({
      serviceItems: [
        linhaDeServico({
          serviceId: servico.id,
          quantity: 1,
          unitPriceCents: 100_000,
          discountPercent: DEZ_PORCENTO,
          electricianPercent: 50 * 10_000,
        }),
      ],
    })

    const linha = doc.serviceItems[0] as LinhaDeServico
    expect(linha.totalCents).toBe(90_000)
    // 50% de 90.000, e não de 100.000: quem desconta na instalação desconta para
    // os dois lados.
    expect(linha.electricianAmountCents).toBe(45_000)
  })

  it('o serviço de OUTRA empresa no corpo é 400 ao lado do campo, não 500 de FK', async () => {
    const campos = await recusarOrcamento(
      {
        serviceItems: [
          linhaDeServico({ serviceId: banco.cenario.servicoUva, quantity: 1, unitPriceCents: 100 }),
        ],
      },
      'serviceItems.0.serviceId',
    )
    expect(campos.find((c) => c.path === 'serviceItems.0.serviceId')?.message).toContain(
      'nesta empresa',
    )
  })

  it('ambiente que não está no documento é 400, e a linha repetida também', async () => {
    await recusarOrcamento(
      {
        serviceItems: [
          linhaDeServico({
            quantity: 1,
            unitPriceCents: 100,
            environmentCode: '99999999-9999-4999-8999-999999999999',
          }),
        ],
      },
      'serviceItems.0.environmentCode',
    )
    await recusarOrcamento(
      {
        serviceItems: [
          linhaDeServico({ lineNumber: 1, quantity: 1, unitPriceCents: 100 }),
          linhaDeServico({ lineNumber: 1, quantity: 2, unitPriceCents: 100 }),
        ],
      },
      'serviceItems.1.lineNumber',
    )
  })

  it('a numeração da aba é PRÓPRIA: linha 1 de serviço convive com linha 1 de produto', async () => {
    const doc = await criarOrcamento({
      serviceItems: [linhaDeServico({ lineNumber: 1, quantity: 1, unitPriceCents: 1000 })],
    })
    expect(doc.items[0]?.lineNumber).toBe(1)
    expect(doc.serviceItems[0]?.lineNumber).toBe(1)
  })

  it('no modo `general` o desconto da linha de serviço é recusado, como o do item', async () => {
    await recusarOrcamento(
      {
        discountMode: 'general',
        discountPercent: DEZ_PORCENTO,
        items: [],
        serviceItems: [
          linhaDeServico({ quantity: 1, unitPriceCents: 100_000, discountPercent: DEZ_PORCENTO }),
        ],
      },
      'serviceItems.0.discountPercent',
    )
  })

  it('no modo `general` o desconto incide UMA vez sobre a soma das duas coleções', async () => {
    const doc = await criarOrcamento({
      discountMode: 'general',
      discountPercent: DEZ_PORCENTO,
      serviceItems: [linhaDeServico({ quantity: 1, unitPriceCents: 90_000 })],
    })
    // Produto 10.000 + serviço 90.000 = 100.000, menos 10% = 90.000. As linhas
    // valem o bruto; o desconto é do documento.
    expect(doc.serviceItems[0]?.totalCents).toBe(90_000)
    expect(doc.totalCents).toBe(90_000)
  })

  it('`PUT` sem `serviceItems` ESVAZIA a aba — ausente é vazio, nunca "preserva"', async () => {
    const doc = await criarOrcamento({
      serviceItems: [linhaDeServico({ quantity: 1, unitPriceCents: 1000 })],
    })
    expect(doc.serviceItems).toHaveLength(1)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/quotes/${doc.id}`,
      headers: { cookie },
      payload: corpoDeOrcamento(),
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Documento).serviceItems).toEqual([])
  })

  it('documento sem serviço nenhum devolve `[]`, e não a chave ausente', async () => {
    // O contrato declara `serviceItems` OBRIGATÓRIO no detalhe: omitir faria o
    // serializador do Fastify derrubar a resposta inteira com 500.
    const doc = await criarOrcamento()
    expect(doc.serviceItems).toEqual([])
  })
})

// --- 4. o pedido, e a conversão --------------------------------------------------

describe('4. a aba no pedido', () => {
  it('o pedido grava a aba com as mesmas regras do orçamento', async () => {
    const servico = await criar({
      code: 'PED-1',
      description: 'Instalação',
      electricianPercent: 20 * 10_000,
    })
    const r = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { cookie },
      payload: {
        ...corpoDeOrcamento(),
        expiresAt: undefined,
        serviceItems: [
          linhaDeServico({
            serviceId: servico.id,
            quantity: 1,
            unitPriceCents: 200_000,
            electricianPercent: null,
          }),
        ],
      },
    })
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as Documento
    expect(pedido.serviceItems[0]?.electricianPercent).toBe(200_000)
    expect(pedido.serviceItems[0]?.electricianAmountCents).toBe(40_000)
    expect(pedido.totalCents).toBe(210_000)
  })

  it('a CONVERSÃO copia a aba, com o percentual CONGELADO', async () => {
    const servico = await criar({
      code: 'CONV-1',
      description: 'Instalação',
      electricianPercent: 30 * 10_000,
    })
    const orcamento = await criarOrcamento({
      serviceItems: [
        linhaDeServico({
          serviceId: servico.id,
          quantity: 1,
          unitPriceCents: 100_000,
          electricianPercent: null,
        }),
      ],
    })
    expect(orcamento.serviceItems[0]?.electricianPercent).toBe(300_000)

    // O cadastro muda ENTRE o orçamento e a conversão. Converter é congelar o
    // que o cliente aprovou: reresolver a herança faria o instalador receber
    // outro valor por causa de um clique.
    const alterado = await app.inject({
      method: 'PUT',
      url: `/api/services/${servico.id}`,
      headers: { cookie },
      payload: corpoDeServico({
        code: 'CONV-1',
        description: 'Instalação',
        electricianPercent: 5 * 10_000,
      }),
    })
    expect(alterado.statusCode, alterado.body).toBe(200)

    const r = await app.inject({
      method: 'POST',
      url: `/api/quotes/${orcamento.id}/order`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as Documento
    expect(pedido.serviceItems).toHaveLength(1)
    expect(pedido.serviceItems[0]?.electricianPercent).toBe(300_000)
    expect(pedido.serviceItems[0]?.electricianAmountCents).toBe(30_000)
  })
})

// --- apoio -----------------------------------------------------------------------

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

/** Corpo mínimo válido do cadastro: os sete `required` do contrato. */
function corpoDeServico(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 'PADRAO',
    description: 'Serviço padrão',
    priceCents: 10_000,
    electricianPercent: 0,
    priceLocked: false,
    delivery: false,
    active: true,
    ...extra,
  }
}

async function criar(extra: Record<string, unknown>): Promise<Servico> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/services',
    headers: { cookie },
    payload: corpoDeServico(extra),
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Servico
}

async function listar(qs = ''): Promise<{ rows: Servico[]; total: number }> {
  const r = await app.inject({ method: 'GET', url: `/api/services${qs}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as { rows: Servico[]; total: number }
}

/**
 * O serviço que o cenário semeou naquela empresa.
 *
 * Lido pelo dono e ainda assim DENTRO de `comEmpresa`: com `FORCE ROW LEVEL
 * SECURITY`, nem o dono escapa da política, e sem o GUC declarado a consulta
 * volta vazia — em silêncio, que é o pior jeito de um helper falhar.
 */
async function servicoPorEmpresa(
  empresa: string,
  id: string,
): Promise<{ id: string; code: string }> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string; code: string }>(
      'SELECT id, code FROM services WHERE id = $1',
      [id],
    )
    return rows[0] as { id: string; code: string }
  })
}

/** Linha da aba: os seis `required` de `QuoteServiceItemWriteRequest`. */
function linhaDeServico(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lineNumber: 1,
    environmentCode: null,
    serviceId: null,
    description: 'Instalação',
    quantity: 1,
    unitPriceCents: 10_000,
    discountPercent: 0,
    electricianPercent: null,
    ...extra,
  }
}

function corpoDeOrcamento(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    customerId: banco.cenario.parceiroAbacaxi,
    issuedAt: '2026-08-18',
    projectName: 'Obra com serviço',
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

async function criarOrcamento(extra: Record<string, unknown> = {}): Promise<Documento> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie },
    payload: corpoDeOrcamento(extra),
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Documento
}

async function recusarOrcamento(
  extra: Record<string, unknown>,
  caminho: string,
): Promise<Array<{ path: string; message: string }>> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie },
    payload: corpoDeOrcamento(extra),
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
