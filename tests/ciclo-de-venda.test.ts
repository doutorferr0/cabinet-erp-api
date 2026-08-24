/**
 * O CICLO DE VIDA do documento de venda — a matriz percorrida CÉLULA A CÉLULA.
 *
 * O eixo que este arquivo mede e nenhum outro mede: **o modo de falhar aqui é o
 * 200**. Uma transição esquecida não estoura nem devolve erro estranho — ela
 * ACEITA. O pedido concluído recebe a alteração, a demonstração com peça na rua
 * é dada por encerrada, e quem lê o documento depois não tem como saber que
 * aquilo entrou fora de hora. Por isso a bateria não testa "os casos
 * interessantes": ela percorre os **quinze pares** (3 estados × 5 ações) e exige
 * de cada um a resposta que a matriz de `estado.ts` promete.
 *
 * O que fica de fora, de propósito:
 *
 * - **Papel e permissão.** Quem pode concluir é `tests/papeis.test.ts` — a borda
 *   responde antes de o handler existir, e repetir aqui mediria a borda duas
 *   vezes.
 * - **Isolamento.** `tests/isolamento.test.ts` mede a política sobre a tabela
 *   nova; este arquivo mede a máquina de estados sobre a borda HTTP. Os dois
 *   casos de empresa que ficam aqui são os que a máquina cria: transferir e
 *   concluir documento de OUTRA empresa é 404, não 409 — dizer 409 afirmaria que
 *   ele existe.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { MATRIZ } from '../src/modules/vendas/estado.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SALA = '11111111-1111-4111-8111-111111111111'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string
/** Dois Profissionais Externos da abacaxi — a transferência precisa de DE e PARA. */
let profissional: string
let outroProfissional: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
  profissional = await criarProfissional('Arquiteta Um')
  outroProfissional = await criarProfissional('Arquiteto Dois')
})

/**
 * Semeado pelo BANCO e não por rota: `/api/partners` grava o papel, mas semear
 * por HTTP faria cada caso depender da validação de cadastro para provar a
 * transferência — dois assuntos na mesma asserção.
 */
async function criarProfissional(nome: string): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    'INSERT INTO partners (legal_name, is_professional) VALUES ($1, true) RETURNING id',
    [nome],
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

async function chamar(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  payload?: unknown,
  comCookie = cookie,
) {
  return app.inject({ method, url, headers: { cookie: comCookie }, payload: payload as never })
}

function corpo(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    customerId: banco.cenario.parceiroAbacaxi,
    issuedAt: '2026-08-19',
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

/** Um pedido novo, no estado pedido. Cada caso nasce com o seu — estado é destrutivo. */
async function pedidoEm(
  estado: 'active' | 'concluded' | 'cancelled',
  extra: Record<string, unknown> = {},
): Promise<string> {
  const criado = await chamar('POST', '/api/orders', corpo(extra))
  expect(criado.statusCode, criado.body).toBe(201)
  const id = (criado.json() as { id: string }).id
  if (estado === 'concluded') {
    const r = await chamar('POST', `/api/orders/${id}/conclude`)
    expect(r.statusCode, r.body).toBe(200)
  }
  if (estado === 'cancelled') {
    const r = await chamar('POST', `/api/orders/${id}/cancel`)
    expect(r.statusCode, r.body).toBe(200)
  }
  return id
}

/** O pedido HTTP de cada ação da matriz, sobre um pedido de venda comum. */
const PEDIDO_DA_ACAO: Record<
  string,
  (id: string) => Promise<{ statusCode: number; body: string }>
> = {
  edit: (id) => chamar('PUT', `/api/orders/${id}`, corpo()),
  cancel: (id) => chamar('POST', `/api/orders/${id}/cancel`),
  conclude: (id) => chamar('POST', `/api/orders/${id}/conclude`),
  'demo-return': (id) => chamar('POST', `/api/orders/${id}/demo-return`),
  // Profissional DE VERDADE, e não o parceiro comum do cenário: com um
  // parceiro sem papel, a célula permitida (`active × transfer`) responderia
  // 400 por validação de campo e o caso passaria a medir outra coisa.
  transfer: (id) =>
    chamar('POST', `/api/orders/${id}/professional`, { professionalId: profissional }),
}

describe('a matriz de transição, célula a célula', () => {
  // As quinze células saem da PRÓPRIA matriz: acrescentar ação ou estado lá faz
  // o caso nascer aqui. Uma lista escrita à mão envelheceria calada — que é o
  // modo de falhar que este arquivo existe para não ter.
  const celulas = Object.entries(MATRIZ).flatMap(([estado, acoes]) =>
    Object.entries(acoes).map(([acao, recusa]) => ({ estado, acao, recusa })),
  )

  it('são 15 pares, e nenhum ficou de fora', () => {
    expect(celulas).toHaveLength(15)
  })

  it.each(celulas)('$estado × $acao', async ({ estado, acao, recusa }) => {
    const id = await pedidoEm(estado as 'active' | 'concluded' | 'cancelled')
    const r = await (
      PEDIDO_DA_ACAO[acao] as (id: string) => Promise<Awaited<ReturnType<typeof chamar>>>
    )(id)

    if (recusa === null) {
      // As células PERMITIDAS do `active` não respondem todas 200: `demo-return`
      // num pedido de VENDA é 409 por não ser demonstração, e essa recusa não é
      // da matriz — é da regra do tipo, medida no bloco próprio abaixo.
      expect([200, 409]).toContain(r.statusCode)
      return
    }
    expect(r.statusCode, r.body).toBe(409)
    const problema = r.json() as { type: string; detail: string }
    expect(problema.type).toBe('urn:cabinet:erro:transicao-invalida')
    // A frase é a da matriz, não uma genérica: "pedido cancelado" e "pedido
    // concluído" mandam o operador para saídas diferentes.
    expect(problema.detail).toBe(recusa)
  })
})

describe('a conclusão', () => {
  it('move para `concluded` e carimba a data de hoje quando ela está nula', async () => {
    const id = await pedidoEm('active')
    const r = await chamar('POST', `/api/orders/${id}/conclude`)

    expect(r.statusCode, r.body).toBe(200)
    const documento = r.json() as { status: string; closedAt: string | null }
    expect(documento.status).toBe('concluded')
    expect(documento.closedAt).not.toBeNull()
  })

  it('NÃO sobrescreve a data que o operador digitou', async () => {
    const id = await pedidoEm('active', { closedAt: '2026-08-01' })
    const r = await chamar('POST', `/api/orders/${id}/conclude`)

    expect(r.statusCode, r.body).toBe(200)
    // A data é dele; o botão só encerra. Sobrescrever apagaria a informação
    // dada para trocá-la pelo instante em que alguém clicou.
    expect((r.json() as { closedAt: string }).closedAt).toBe('2026-08-01')
  })

  it('pedido de outra empresa é 404, não 409 — 409 afirmaria que ele existe', async () => {
    const id = await pedidoEm('active')
    await trocarPara(banco.cenario.uva)
    const r = await chamar('POST', `/api/orders/${id}/conclude`)
    await trocarPara(banco.cenario.abacaxi)

    expect(r.statusCode, r.body).toBe(404)
  })

  /**
   * O ponto que este bloco existe para medir: **concluir é o instante em que a
   * venda vira dívida do cliente.**
   *
   * O financeiro sabia nascer do pedido desde o G6, e ninguém o fazia nascer — a
   * única chamada de `gerarContaAReceberDoPedido` no repositório estava na
   * bateria do próprio módulo. Um pedido concluído não cobrava ninguém, e nada
   * ficava vermelho por causa disso: a rota respondia 200, o documento ficava
   * `concluded`, e a falta só apareceria no dia em que alguém procurasse a
   * cobrança.
   */
  it('concluir faz nascer a conta a receber, amarrada ao pedido', async () => {
    const id = await pedidoEm('active')
    expect(await contaAReceberDe(id)).toBeUndefined()

    const r = await chamar('POST', `/api/orders/${id}/conclude`)
    expect(r.statusCode, r.body).toBe(200)

    const titulo = await contaAReceberDe(id)
    // 2 × R$ 499,00, sem desconto — o total do documento, não um número
    // digitado: a condição e o valor saem da linha de `orders`.
    expect(titulo?.direction).toBe('receivable')
    expect(Number(titulo?.total_cents)).toBe(99_800)
    // Pedido sem condição de pagamento é a venda à vista: uma parcela.
    expect(Number(titulo?.parcelas)).toBe(1)
  })

  /**
   * **O CR cobra o que foi ACORDADO, e não o que a condição diria hoje.**
   *
   * O pedido guarda o plano em `order_installments` (`0048`), montado por
   * `src/modules/pagamento/parcelamento.ts` — que aplica a POLÍTICA da empresa
   * (total mínimo para parcelar, valor mínimo da parcela, teto de parcelas) e
   * sabe resolver parcela de valor FIXO, coisa que `condicao.ts` recusa.
   *
   * Recalcular a condição na hora de cobrar daria DOIS cronogramas para o mesmo
   * documento, e o segundo é o que vira boleto. A política que colapsou "30/60/90"
   * em à vista na hora da venda voltaria a parcelar na hora de cobrar — e nada
   * ficaria vermelho: os dois planos são plausíveis, e só o cliente notaria.
   *
   * A asserção é de IGUALDADE contra a tabela do pedido, não contra números
   * escritos aqui: escrever `['2026-09-18', …]` mediria a política de hoje e
   * passaria a mentir no dia em que ela mudasse.
   */
  it('o CR segue o plano ACORDADO do pedido, não a condição recalculada', async () => {
    const id = await pedidoEm('active', {
      paymentTermId: banco.cenario.financeiroAbacaxi.condicao,
    })
    const acordado = await planoAcordadoDe(id)
    // Sem isto o caso passaria vazio contra vazio, que é a forma de uma guarda
    // de igualdade morrer calada.
    expect(acordado.length).toBeGreaterThan(0)

    const r = await chamar('POST', `/api/orders/${id}/conclude`)
    expect(r.statusCode, r.body).toBe(200)

    expect(await parcelasCobradasDe(id)).toEqual(acordado)
  })

  it('DEMONSTRAÇÃO concluída não cobra ninguém', async () => {
    const id = await pedidoEm('active', { type: 'demo', demoDueDate: '2026-09-30' })
    await chamar('POST', `/api/orders/${id}/demo-return`)

    const r = await chamar('POST', `/api/orders/${id}/conclude`)
    expect(r.statusCode, r.body).toBe(200)

    // Empréstimo devolvido encerra o empréstimo. Faturar a peça que voltou
    // cobraria do cliente uma venda que não houve — e o documento tem valor
    // preenchido, então nada aqui estouraria: sairia um título.
    expect(await contaAReceberDe(id)).toBeUndefined()
  })
})

type Parcela = { numero: number; vencimento: string; centavos: number }

/** O plano que a VENDA fechou — `order_installments`, escrito por `gravarPlano`. */
async function planoAcordadoDe(pedido: string): Promise<Parcela[]> {
  return comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{
      number: number
      due_date: string
      amount_cents: string
    }>(
      `SELECT number, to_char(due_date, 'YYYY-MM-DD') AS due_date, amount_cents
         FROM order_installments WHERE order_id = $1 ORDER BY number`,
      [pedido],
    )
    return rows.map((l) => ({
      numero: Number(l.number),
      vencimento: l.due_date,
      centavos: Number(l.amount_cents),
    }))
  })
}

/** O que o financeiro vai COBRAR — as parcelas do título gerado por este pedido. */
async function parcelasCobradasDe(pedido: string): Promise<Parcela[]> {
  return comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{
      sequence: number
      due_date: string
      amount_cents: string
    }>(
      `SELECT p.sequence, to_char(p.due_date, 'YYYY-MM-DD') AS due_date, p.amount_cents
         FROM financial_installments p
         JOIN financial_titles t ON t.id = p.title_id
        WHERE t.source_type = 'sale_order' AND t.source_id = $1
        ORDER BY p.sequence`,
      [pedido],
    )
    return rows.map((l) => ({
      numero: Number(l.sequence),
      vencimento: l.due_date,
      centavos: Number(l.amount_cents),
    }))
  })
}

/** O CR gerado por este pedido, se ele existir, com a contagem de parcelas. */
async function contaAReceberDe(
  pedido: string,
): Promise<{ direction: string; total_cents: string; parcelas: string } | undefined> {
  return comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{
      direction: string
      total_cents: string
      parcelas: string
    }>(
      `SELECT t.direction, t.total_cents, count(p.id) AS parcelas
         FROM financial_titles t
         LEFT JOIN financial_installments p ON p.title_id = t.id
        WHERE t.source_type = 'sale_order' AND t.source_id = $1
        GROUP BY t.id, t.direction, t.total_cents`,
      [pedido],
    )
    return rows[0]
  })
}

describe('a demonstração', () => {
  const demo = { type: 'demo', demoDueDate: '2026-09-30' }

  it('nasce com tipo e prazo, e a venda nasce sem os dois', async () => {
    const id = await pedidoEm('active', demo)
    const r = await chamar('GET', `/api/orders/${id}`)
    const documento = r.json() as { type: string; demoDueDate: string; demoReturnedAt: null }

    expect(documento.type).toBe('demo')
    expect(documento.demoDueDate).toBe('2026-09-30')
    expect(documento.demoReturnedAt).toBeNull()

    const venda = await chamar('GET', `/api/orders/${await pedidoEm('active')}`)
    expect((venda.json() as { type: string }).type).toBe('sale')
  })

  it('demonstração SEM prazo é 400 apontando o campo', async () => {
    const r = await chamar('POST', '/api/orders', corpo({ type: 'demo' }))

    expect(r.statusCode, r.body).toBe(400)
    const problema = r.json() as { type: string; fields: Array<{ path: string }> }
    expect(problema.type).toBe('urn:cabinet:erro:campos-invalidos')
    expect(problema.fields.map((f) => f.path)).toContain('demoDueDate')
  })

  it('venda COM prazo é 400 — a coluna não pode significar duas coisas', async () => {
    const r = await chamar('POST', '/api/orders', corpo({ demoDueDate: '2026-09-30' }))

    expect(r.statusCode, r.body).toBe(400)
    expect((r.json() as { fields: Array<{ path: string }> }).fields.map((f) => f.path)).toContain(
      'demoDueDate',
    )
  })

  it('concluir com a peça na rua é 409, e a URN é PRÓPRIA — a saída é acionável', async () => {
    const id = await pedidoEm('active', demo)
    const r = await chamar('POST', `/api/orders/${id}/conclude`)

    expect(r.statusCode, r.body).toBe(409)
    expect((r.json() as { type: string }).type).toBe('urn:cabinet:erro:demonstracao-em-aberto')
  })

  it('registrado o retorno, a conclusão passa — e o estado NÃO mudou junto', async () => {
    const id = await pedidoEm('active', demo)

    const voltou = await chamar('POST', `/api/orders/${id}/demo-return`)
    expect(voltou.statusCode, voltou.body).toBe(200)
    const depois = voltou.json() as { status: string; demoReturnedAt: string | null }
    expect(depois.demoReturnedAt).not.toBeNull()
    // Demonstração que voltou pode virar venda: concluir é decisão de quem
    // vendeu, não consequência de a peça ter voltado.
    expect(depois.status).toBe('active')

    const concluido = await chamar('POST', `/api/orders/${id}/conclude`)
    expect(concluido.statusCode, concluido.body).toBe(200)
  })

  it('devolver duas vezes é 409 — a segunda somaria a peça ao saldo de novo', async () => {
    const id = await pedidoEm('active', demo)
    await chamar('POST', `/api/orders/${id}/demo-return`)

    const denovo = await chamar('POST', `/api/orders/${id}/demo-return`)
    expect(denovo.statusCode, denovo.body).toBe(409)
    expect((denovo.json() as { type: string }).type).toBe('urn:cabinet:erro:transicao-invalida')
  })

  it('devolver pedido de VENDA é 409 — não há o que devolver', async () => {
    const id = await pedidoEm('active')
    const r = await chamar('POST', `/api/orders/${id}/demo-return`)

    expect(r.statusCode, r.body).toBe(409)
  })

  it('o TIPO não muda por PUT — trocar a letra deixaria saldo sem documento', async () => {
    const id = await pedidoEm('active')
    const r = await chamar('PUT', `/api/orders/${id}`, corpo(demo))

    expect(r.statusCode, r.body).toBe(409)
    expect((r.json() as { type: string }).type).toBe('urn:cabinet:erro:transicao-invalida')
  })
})

describe('o cancelamento com motivo', () => {
  async function motivo(nome: string): Promise<string> {
    const r = await chamar('POST', '/api/catalog-lookups', {
      kind: 'MOTIVO_CANCELAMENTO',
      name: nome,
      active: true,
    })
    expect(r.statusCode, r.body).toBe(201)
    return (r.json() as { id: string }).id
  }

  it('grava motivo, nota e data, e resolve o NOME na leitura', async () => {
    const id = await pedidoEm('active')
    const motivoId = await motivo('DESISTÊNCIA DO CLIENTE')

    const r = await chamar('POST', `/api/orders/${id}/cancel`, {
      reasonId: motivoId,
      note: 'cliente comprou do concorrente',
    })

    expect(r.statusCode, r.body).toBe(200)
    const documento = r.json() as {
      status: string
      cancelledAt: string | null
      cancelReasonId: string
      cancelReasonName: string
      cancelNote: string
    }
    expect(documento.status).toBe('cancelled')
    expect(documento.cancelReasonId).toBe(motivoId)
    expect(documento.cancelReasonName).toBe('DESISTÊNCIA DO CLIENTE')
    expect(documento.cancelNote).toBe('cliente comprou do concorrente')
    expect(documento.cancelledAt).not.toBeNull()
  })

  it('cancelar SEM corpo continua valendo — o contrato o declara opcional', async () => {
    const id = await pedidoEm('active')
    const r = await chamar('POST', `/api/orders/${id}/cancel`)

    expect(r.statusCode, r.body).toBe(200)
    const documento = r.json() as { cancelReasonId: string | null; cancelledAt: string | null }
    expect(documento.cancelReasonId).toBeNull()
    // Quando cancelou é fato; por que é opinião. A data existe mesmo sem motivo.
    expect(documento.cancelledAt).not.toBeNull()
  })

  it('motivo de OUTRO kind é 400 apontando o campo, e o documento fica ATIVO', async () => {
    const id = await pedidoEm('active')
    const marca = await chamar('POST', '/api/catalog-lookups', {
      kind: 'MARCA',
      name: 'EVOLED',
      active: true,
    })
    expect(marca.statusCode, marca.body).toBe(201)

    const r = await chamar('POST', `/api/orders/${id}/cancel`, {
      reasonId: (marca.json() as { id: string }).id,
    })

    expect(r.statusCode, r.body).toBe(400)
    expect((r.json() as { fields: Array<{ path: string }> }).fields.map((f) => f.path)).toContain(
      'reasonId',
    )
    // Recusa que grava metade é pior que recusa nenhuma.
    const relido = await chamar('GET', `/api/orders/${id}`)
    expect((relido.json() as { status: string }).status).toBe('active')
  })

  it('o mesmo vale para o ORÇAMENTO — a regra é uma só, e o módulo também', async () => {
    const criado = await chamar('POST', '/api/quotes', corpo())
    const id = (criado.json() as { id: string }).id
    const motivoId = await motivo('PREÇO')

    const r = await chamar('POST', `/api/quotes/${id}/cancel`, { reasonId: motivoId, note: 'caro' })

    expect(r.statusCode, r.body).toBe(200)
    const documento = r.json() as { cancelReasonName: string; cancelNote: string }
    expect(documento.cancelReasonName).toBe('PREÇO')
    expect(documento.cancelNote).toBe('caro')
  })
})

describe('a transferência entre profissionais, com trilha', () => {
  it('troca a indicação e abre vigência, com a anterior FECHADA', async () => {
    const id = await pedidoEm('active', { professionalId: profissional })

    const r = await chamar('POST', `/api/orders/${id}/professional`, {
      professionalId: outroProfissional,
      note: 'cliente pediu troca',
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as { professionalId: string }).professionalId).toBe(outroProfissional)

    const trilha = await chamar('GET', `/api/orders/${id}/professional-history`)
    expect(trilha.statusCode, trilha.body).toBe(200)
    const { rows, total } = trilha.json() as {
      rows: Array<{ professionalId: string; endedAt: string | null; note: string | null }>
      total: number
    }
    // Duas linhas: a de quem estava (fechada, nascida na transferência) e a de
    // quem entrou (aberta). Sem a primeira, a trilha diria que o pedido sempre
    // foi de quem é agora.
    expect(total).toBe(2)
    const corrente = rows.find((l) => l.endedAt === null)
    expect(corrente?.professionalId).toBe(outroProfissional)
    expect(corrente?.note).toBe('cliente pediu troca')
    expect(rows.find((l) => l.endedAt !== null)?.professionalId).toBe(profissional)
  })

  it('a mais recente vem primeiro, que é como a trilha se lê', async () => {
    const id = await pedidoEm('active', { professionalId: profissional })
    await chamar('POST', `/api/orders/${id}/professional`, {
      professionalId: outroProfissional,
    })
    await chamar('POST', `/api/orders/${id}/professional`, { professionalId: null })

    const trilha = await chamar('GET', `/api/orders/${id}/professional-history`)
    const { rows } = trilha.json() as { rows: Array<{ endedAt: string | null }> }
    expect(rows[0]?.endedAt).toBeNull()
  })

  it('transferir para o MESMO profissional é 409 — vigência de duração zero é ruído', async () => {
    const id = await pedidoEm('active', { professionalId: profissional })

    const r = await chamar('POST', `/api/orders/${id}/professional`, {
      professionalId: profissional,
    })

    expect(r.statusCode, r.body).toBe(409)
  })

  it('parceiro sem o papel de profissional é 400 apontando o campo', async () => {
    const id = await pedidoEm('active')

    const r = await chamar('POST', `/api/orders/${id}/professional`, {
      professionalId: banco.cenario.parceiroAbacaxi,
    })

    expect(r.statusCode, r.body).toBe(400)
    expect((r.json() as { fields: Array<{ path: string }> }).fields.map((f) => f.path)).toContain(
      'professionalId',
    )
  })

  it('`null` REMOVE a indicação, e isso é caso legítimo', async () => {
    const id = await pedidoEm('active', { professionalId: profissional })

    const r = await chamar('POST', `/api/orders/${id}/professional`, { professionalId: null })

    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as { professionalId: string | null }).professionalId).toBeNull()
  })

  it('o PUT do documento NÃO move a indicação — ela tem data, e o PUT não a tem', async () => {
    const id = await pedidoEm('active', { professionalId: profissional })

    const r = await chamar('PUT', `/api/orders/${id}`, corpo({ professionalId: outroProfissional }))

    expect(r.statusCode, r.body).toBe(200)
    // A escrita integral continua gravando o campo (é campo do contrato), mas
    // ela não abre vigência: a trilha continua vazia, e é isso que a
    // transferência existe para não deixar acontecer sem registro.
    const trilha = await chamar('GET', `/api/orders/${id}/professional-history`)
    expect((trilha.json() as { total: number }).total).toBe(0)
  })
})

describe('a revisão do orçamento', () => {
  async function orcamento(): Promise<string> {
    const r = await chamar('POST', '/api/quotes', corpo())
    expect(r.statusCode, r.body).toBe(201)
    return (r.json() as { id: string }).id
  }

  it('cria documento NOVO apontando o anterior, com os itens copiados', async () => {
    const id = await orcamento()

    const r = await chamar('POST', `/api/quotes/${id}/revise`)

    expect(r.statusCode, r.body).toBe(201)
    const revisao = r.json() as {
      id: string
      number: string
      revision: number
      revisionOfId: string
      revisionOfNumber: string
      items: unknown[]
      environments: unknown[]
      totalCents: number
    }
    expect(revisao.id).not.toBe(id)
    expect(revisao.revision).toBe(2)
    expect(revisao.revisionOfId).toBe(id)
    expect(revisao.items).toHaveLength(1)
    expect(revisao.environments).toHaveLength(1)
    // Preço CONGELADO: a revisão nasce com o total do anterior, e não com uma
    // conta refeita sobre o catálogo de hoje.
    expect(revisao.totalCents).toBe(99_800)

    const original = await chamar('GET', `/api/quotes/${id}`)
    const antes = original.json() as { status: string; revision: number }
    expect(antes.status).toBe('active')
    expect(antes.revision).toBe(1)
  })

  it('a emissão é HOJE e a validade recomeça — copiar faria nascer vencida', async () => {
    const id = await orcamento()
    const r = await chamar('POST', `/api/quotes/${id}/revise`)
    const revisao = r.json() as { issuedAt: string; expiresAt: string }

    const hoje = new Date().toISOString().slice(0, 10)
    expect(revisao.issuedAt).toBe(hoje)
    expect(revisao.expiresAt > revisao.issuedAt).toBe(true)
  })

  it('revisar duas vezes o mesmo orçamento é 409 — a cadeia não vira árvore', async () => {
    const id = await orcamento()
    await chamar('POST', `/api/quotes/${id}/revise`)

    const segunda = await chamar('POST', `/api/quotes/${id}/revise`)

    expect(segunda.statusCode, segunda.body).toBe(409)
    expect((segunda.json() as { type: string }).type).toBe('urn:cabinet:erro:orcamento-ja-revisado')
  })

  it('a revisão da revisão SAI da revisão — v3 aponta a v2', async () => {
    const id = await orcamento()
    const v2 = await chamar('POST', `/api/quotes/${id}/revise`)
    const idV2 = (v2.json() as { id: string }).id

    const v3 = await chamar('POST', `/api/quotes/${idV2}/revise`)

    expect(v3.statusCode, v3.body).toBe(201)
    const terceira = v3.json() as { revision: number; revisionOfId: string }
    expect(terceira.revision).toBe(3)
    expect(terceira.revisionOfId).toBe(idV2)
  })

  it('revisar orçamento cancelado é 409', async () => {
    const id = await orcamento()
    await chamar('POST', `/api/quotes/${id}/cancel`)

    const r = await chamar('POST', `/api/quotes/${id}/revise`)

    expect(r.statusCode, r.body).toBe(409)
    expect((r.json() as { type: string }).type).toBe('urn:cabinet:erro:transicao-invalida')
  })

  it('a revisão viaja na LISTAGEM — é lá que os dois do mesmo dia aparecem juntos', async () => {
    const id = await orcamento()
    const criada = await chamar('POST', `/api/quotes/${id}/revise`)
    const idRevisao = (criada.json() as { id: string }).id

    const lista = await chamar('GET', '/api/quotes?page=1&pageSize=100')
    const { rows } = lista.json() as {
      rows: Array<{ id: string; revision: number; revisionOfId: string | null }>
    }
    const linha = rows.find((l) => l.id === idRevisao)
    expect(linha?.revision).toBe(2)
    expect(linha?.revisionOfId).toBe(id)
  })
})

describe('o recorte por situação, que a listagem passou a publicar', () => {
  it('filtra por `status` e por `type` — sem eles a tela contaria no cliente', async () => {
    const concluido = await pedidoEm('concluded')
    await pedidoEm('active', { type: 'demo', demoDueDate: '2026-09-30' })

    const filtro = encodeURIComponent(
      JSON.stringify([{ field: 'status', value: 'concluded', operator: 'eq', variant: 'text' }]),
    )
    const r = await chamar('GET', `/api/orders?page=1&pageSize=100&filters=${filtro}`)

    expect(r.statusCode, r.body).toBe(200)
    const { rows } = r.json() as { rows: Array<{ id: string; status: string }> }
    expect(rows.map((l) => l.id)).toContain(concluido)
    expect(rows.every((l) => l.status === 'concluded')).toBe(true)

    const porTipo = encodeURIComponent(
      JSON.stringify([{ field: 'type', value: 'demo', operator: 'eq', variant: 'text' }]),
    )
    const demos = await chamar('GET', `/api/orders?page=1&pageSize=100&filters=${porTipo}`)
    const linhas = (demos.json() as { rows: Array<{ type: string }> }).rows
    expect(linhas.length).toBeGreaterThan(0)
    expect(linhas.every((l) => l.type === 'demo')).toBe(true)
  })
})
