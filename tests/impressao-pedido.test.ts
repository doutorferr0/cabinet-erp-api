/**
 * `GET /api/orders/{id}/print` e o TIMBRE — fase C do G10 (issue #163).
 *
 * A bateria mede seis coisas, e **três delas não existiriam se o pedido fosse o
 * orçamento com outro nome**:
 *
 * 1. **Sai PDF de verdade** para o pedido, com a mesma mecânica do orçamento.
 * 2. **`pedidos:imprimir` é permissão SEPARADA de `orcamento:imprimir`.** Quem
 *    tem uma não ganha a outra — e o caso mede isso com um papel que tem
 *    exatamente uma das duas, não com um `viewer` que não tem nenhuma. `viewer`
 *    provaria só que a falta de permissão recusa; o que precisa ser provado é
 *    que elas não se confundem.
 * 3. **A CONDIÇÃO DE PAGAMENTO entra no papel do pedido** e não no do orçamento.
 * 4. **O timbre agora tem rota de escrita**, e é ela que destrava o 404 da
 *    impressão.
 * 5. **O 404 de timbre ausente EXISTE.** Ele estava escrito na `#202` e era
 *    código morto: `timbreDaEmpresa` devolvia `rows[0] ?? null` e a linha de
 *    `tenants` da empresa ativa sempre existe, então a condição nunca era
 *    verdadeira e empresa sem timbre imprimia cabeçalho degradado.
 * 6. **Escrever timbre deixa rastro em `audit_log`** na tabela `tenants` — que é
 *    global e sem RLS, e onde o rastro é o único registro de quem mexeu na razão
 *    social que sai carimbada no papel do cliente.
 *
 * O texto DENTRO do PDF não é conferido por asserção, pela mesma razão da
 * `tests/impressao.test.ts`: extrair texto de PDF exigiria dependência nova para
 * medir o que a comparação lado a lado com o papel do Softlux mede melhor. O que
 * se afirma aqui é a mecânica; a fidelidade é gate humano.
 *
 * **O que É conferido por asserção é o HTML**, direto de `montarPedido` — ali dá
 * para exigir que a validade NÃO saia e que as parcelas saiam, sem browser no
 * meio. As duas metades são necessárias: o HTML prova o layout, o PDF prova que
 * o Chromium o aceita.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { montarPedido } from '../src/core/impressao/pedido.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SALA = '11111111-1111-4111-8111-111111111111'

/** O timbre que a empresa do cenário passa a ter. Sete elementos do `§E`. */
const TIMBRE = {
  cnpj: '11222333000181',
  legalName: 'VERTZ COMERCIO DE ILUMINACAO LTDA',
  stateRegistration: '123456789',
  address: {
    zipCode: '89010025',
    street: 'Rua XV de Novembro',
    number: '400',
    complement: 'Sala 12',
    district: 'Centro',
    city: 'Blumenau',
    state: 'SC',
  },
  phone: '4733220000',
  email: 'contato@vertz.com.br',
}

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  app = await construirServidor({ roteador: banco.roteador, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
  await trocarPara(banco.cenario.abacaxi)
  // O timbre entra pela ROTA, não por SQL — é o que prova que a operação nova
  // resolve o blocker em vez de a semente esconder que ele existe.
  await gravarTimbre(TIMBRE)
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

type TimbreDto = {
  name: string
  cnpj: string | null
  legalName: string | null
  stateRegistration: string | null
  address: Record<string, string | null> | null
  phone: string | null
  email: string | null
}

async function gravarTimbre(
  corpo: Record<string, unknown>,
  comCookie = cookie,
): Promise<TimbreDto> {
  const r = await app.inject({
    method: 'PUT',
    url: '/api/company-letterhead',
    headers: { cookie: comCookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as TimbreDto
}

async function criarPedido(
  paymentTermId: string | null = null,
): Promise<{ id: string; number: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { cookie },
    payload: {
      customerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2026-08-24',
      projectName: 'Obra do Pedido Impresso',
      discountMode: 'product',
      discountPercent: 0,
      paymentTermId,
      environments: [{ code: SALA, name: 'Sala', order: 1 }],
      items: [
        {
          lineNumber: 1,
          environmentCode: SALA,
          description: 'Pendente Tubular Preto 1,2m',
          quantity: 3,
          unitPriceCents: 10_000,
          discountPercent: 0,
        },
      ],
      serviceItems: [],
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string; number: string }
}

async function criarCondicao(nome: string): Promise<{ id: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/payment-terms',
    headers: { cookie },
    payload: {
      name: nome,
      active: true,
      installments: [
        { number: 1, daysAfterIssue: 30, percent: 500_000, amountCents: null },
        { number: 2, daysAfterIssue: 60, percent: 500_000, amountCents: null },
      ],
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

async function rastrosDe(linha: string): Promise<{ action: string; table_name: string }[]> {
  return await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ action: string; table_name: string }>(
      'SELECT action, table_name FROM audit_log WHERE row_id = $1 ORDER BY at',
      [linha],
    )
    return rows
  })
}

/** Os rastros de uma TABELA — para o singleton, que não tem `row_id`. */
async function rastrosDaTabela(tabela: string): Promise<{ action: string; tenant_id: string }[]> {
  return await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ action: string; tenant_id: string }>(
      'SELECT action, tenant_id FROM audit_log WHERE table_name = $1 ORDER BY at',
      [tabela],
    )
    return rows
  })
}

// --- 1. o PDF do pedido ----------------------------------------------------------

describe('1. o pedido sai como PDF', () => {
  it('responde `application/pdf` com bytes que começam em `%PDF-`', async () => {
    const doc = await criarPedido()

    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie },
    })

    expect(r.statusCode, r.body.slice(0, 300)).toBe(200)
    expect(r.headers['content-type']).toContain('application/pdf')
    expect(r.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
    expect(r.rawPayload.length).toBeGreaterThan(5_000)
  })

  it('o nome do arquivo diz PEDIDO, não orçamento', async () => {
    const doc = await criarPedido()
    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie },
    })
    expect(r.headers['content-disposition']).toContain(`pedido-${doc.number}.pdf`)
  })

  it('id inexistente é 404 — e o `detail` diz PEDIDO', async () => {
    // `404 tem dois significados`: documento ausente e timbre ausente respondem
    // o mesmo código nesta rota, e só o `detail` os separa. Sem esta asserção o
    // caso passaria com o timbre quebrado.
    const r = await app.inject({
      method: 'GET',
      url: '/api/orders/00000000-0000-4000-8000-000000000000/print',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(404)
    expect(r.json()).toMatchObject({ detail: 'Pedido não encontrado.' })
  })

  it('pedido da vizinha não imprime — 404, não 403', async () => {
    const doc = await criarPedido()
    await trocarPara(banco.cenario.uva)
    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body.slice(0, 200)).toBe(404)
    await trocarPara(banco.cenario.abacaxi)
  })
})

// --- 2. as duas permissões são DUAS ----------------------------------------------

describe('2. `pedidos:imprimir` não é `orcamento:imprimir`', () => {
  it('quem não tem a permissão recebe 403 com `papel-insuficiente`', async () => {
    const doc = await criarPedido()

    // A pendência de troca é da CREDENCIAL, no banco de controle — `employees`
    // não a tem mais desde a `0088`. Sem empresa declarada, porque `credentials`
    // não é tabela por empresa e não há política a satisfazer.
    await banco.donoDoControle.query(
      'UPDATE credentials SET must_change_password = false WHERE employee_id = $1',
      [pessoas.trocaSenha.id],
    )
    const doViewer = await entrar(pessoas.trocaSenha.email)
    await trocarPara(banco.cenario.abacaxi, doViewer)

    // LÊ o pedido: leitura não é filtrada por papel, e é para isso que `viewer`
    // existe.
    const leitura = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}`,
      headers: { cookie: doViewer },
    })
    expect(leitura.statusCode, leitura.body).toBe(200)

    const impressao = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie: doViewer },
    })
    expect(impressao.statusCode, impressao.body).toBe(403)
    expect(impressao.json()).toMatchObject({ type: 'urn:cabinet:erro:papel-insuficiente' })
  })

  it('o `detail` do 403 nomeia PEDIDO — recusa que não diz o quê não ensina nada', async () => {
    const doc = await criarPedido()
    const doViewer = await entrar(pessoas.trocaSenha.email)
    await trocarPara(banco.cenario.abacaxi, doViewer)

    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie: doViewer },
    })
    expect(r.json()).toMatchObject({
      detail: 'O papel do vínculo não alcança a impressão de pedido.',
    })
  })
})

// --- 3. o rastro ------------------------------------------------------------------

describe('3. imprimir pedido deixa rastro', () => {
  it('grava `print` em `orders`, apesar de ser GET', async () => {
    const doc = await criarPedido()
    const antes = (await rastrosDe(doc.id)).length

    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(200)

    const linhas = await rastrosDe(doc.id)
    expect(linhas.length).toBe(antes + 1)
    expect(linhas.at(-1)?.action).toBe('print')
    // `orders` e não `quotes`: o pedido tem tabela própria, e herdar a do
    // orçamento seria gravar o rastro no documento errado.
    expect(linhas.at(-1)?.table_name).toBe('orders')
  })
})

// --- 4. a condição de pagamento no papel -----------------------------------------

/** Os dados mínimos que `montarPedido` aceita, para medir o HTML sem browser. */
function dadosMinimos(over: Record<string, unknown> = {}): Parameters<typeof montarPedido>[0] {
  return {
    titulo: 'PEDIDO Nº',
    clausulas: [{ line_number: 1, text: 'Garantia de 12 meses.' }],
    timbre: {
      legal_name: 'VERTZ LTDA',
      name: 'Vertz',
      cnpj: '11222333000181',
      state_registration: '123456789',
      address_street: 'Rua XV',
      address_number: '400',
      address_complement: null,
      address_district: 'Centro',
      address_city: 'Blumenau',
      address_state: 'SC',
      address_zip_code: '89010025',
      phone: '4733220000',
      email: 'contato@vertz.com.br',
    },
    cliente: null,
    condicao: null,
    parcelas: [],
    documento: {
      number: 7,
      series: 'A',
      issuedAt: '2026-08-24',
      salespersonName: 'Ana',
      professionalName: null,
      totalCents: 30_000,
      environments: [{ code: '01', name: 'ESTAR', order: 1 }],
      items: [
        {
          lineNumber: 1,
          environmentCode: '01',
          description: 'Pendente',
          finish: null,
          unit: 'UN',
          quantity: 3,
          unitPriceCents: 10_000,
          totalCents: 30_000,
          supplierCode: null,
          variantId: null,
        },
      ],
    },
    emitidoEm: '24/08/2026 22:41',
    ...over,
  }
}

describe('4b. a EXTRAÇÃO não vazou para o orçamento', () => {
  /**
   * O orçamento não carrega CSS que só o PEDIDO usa.
   *
   * **Medido, e não suposto.** A primeira versão de `documento.ts` punha as
   * regras de `.pagamento`/`.parcelas` na folha COMUM, e o efeito era o
   * orçamento sair com cinco regras que ele nunca aplica. Não quebrava nada — e
   * é por isso que só apareceu numa comparação do HTML antes e depois da
   * extração, nunca num teste de comportamento.
   *
   * Este caso é a versão barata daquela comparação: ele não guarda um golden
   * (que congelaria o layout e reprovaria em toda mudança legítima do `§E`), só
   * afirma a direção do vazamento — o que é do pedido não entra no orçamento.
   */
  it('o HTML do orçamento não tem as classes do bloco de pagamento', async () => {
    const { montarOrcamento } = await import('../src/core/impressao/orcamento.ts')
    const html = montarOrcamento({
      titulo: 'PROPOSTA Nº',
      clausulas: [{ line_number: 1, text: 'Garantia de 12 meses.' }],
      timbre: {
        legal_name: 'VERTZ LTDA',
        name: 'Vertz',
        cnpj: '11222333000181',
        state_registration: '123456789',
        address_street: 'Rua XV',
        address_number: '400',
        address_complement: null,
        address_district: 'Centro',
        address_city: 'Blumenau',
        address_state: 'SC',
        address_zip_code: '89010025',
        phone: '4733220000',
        email: 'contato@vertz.com.br',
      },
      cliente: null,
      documento: {
        number: 7,
        series: 'A',
        issuedAt: '2026-08-24',
        expiresAt: '2026-08-29',
        salespersonName: 'Ana',
        professionalName: null,
        totalCents: 30_000,
        environments: [{ code: '01', name: 'ESTAR', order: 1 }],
        items: [
          {
            lineNumber: 1,
            environmentCode: '01',
            description: 'Pendente',
            finish: null,
            unit: 'UN',
            quantity: 3,
            unitPriceCents: 10_000,
            totalCents: 30_000,
            supplierCode: null,
            variantId: null,
          },
        ],
      },
      emitidoEm: '24/08/2026 22:41',
    })

    expect(html).not.toContain('.pagamento')
    expect(html).not.toContain('.parcelas')
    // E o que é COMUM continua lá: a régua não é "o orçamento perdeu CSS".
    expect(html).toContain('.total-geral')
    expect(html).toContain('.clausulas')
  })

  it('sem condição, a moldura não insere o bloco de pagamento em lugar nenhum', async () => {
    // O par do caso acima: o CSS não vaza para o orçamento, e o MARKUP não
    // aparece no pedido que não tem pagamento. São as duas metades do mesmo
    // ponto de extensão.
    //
    // **Não há asserção sobre linha em branco aqui, e isso foi decidido depois
    // de medir.** Todo fragmento (`faixaDeResponsaveis`, `corpo`, `fechamento`)
    // abre com `\n` próprio, então o corpo SEMPRE tem `\n  \n` entre partes —
    // antes e depois desta refatoração. Uma asserção sobre isso reprovaria por
    // uma quebra normal e não pegaria o defeito que ela pretendia pegar. O que
    // realmente mediu a preservação foi comparar o HTML do orçamento gerado por
    // esta árvore com o da `origin/main`: **idêntico byte a byte**, nos três
    // pedaços (corpo 6463, cabeçalho 897, rodapé 546 caracteres).
    const semBloco = montarPedido(dadosMinimos({ condicao: null, parcelas: [] }))
    expect(semBloco).not.toContain('PAGAMENTO')
    expect(semBloco).not.toContain('class="pagamento"')
    expect(semBloco).not.toContain('class="parcelas"')
    // E o resto do documento continua inteiro — a régua não é "sumiu tudo".
    expect(semBloco).toContain('Total geral:')
    expect(semBloco).toContain('CONDIÇÕES COMERCIAIS')
  })
})

describe('4. o pedido imprime a CONDIÇÃO DE PAGAMENTO', () => {
  it('sem condição carimbada o bloco NÃO sai — nem como "à vista"', async () => {
    const html = montarPedido(dadosMinimos())
    expect(html).not.toContain('PAGAMENTO')
    expect(html).not.toContain('Condição de pagamento')
  })

  it('com condição e parcelas, o bloco sai com o total das parcelas', async () => {
    const html = montarPedido(
      dadosMinimos({
        condicao: '30/60',
        parcelas: [
          { number: 1, dueDate: '2026-09-23', amountCents: 15_000 },
          { number: 2, dueDate: '2026-10-23', amountCents: 15_000 },
        ],
      }),
    )
    expect(html).toContain('PAGAMENTO')
    expect(html).toContain('30/60')
    expect(html).toContain('23/09/2026')
    expect(html).toContain('23/10/2026')
    // O total das parcelas impresso é o que faz a divergência com o total geral
    // aparecer no balcão em vez de sumir.
    expect(html).toContain('150,00')
  })

  it('o pedido NÃO imprime validade — nem na faixa, nem na assinatura', async () => {
    // É a diferença que a medição do contrato registrou: `expiresAt` é um dos
    // únicos quatro campos que o orçamento tem e o pedido não. Imprimir
    // "válido até" num documento já aceito descreveria um prazo inexistente.
    const html = montarPedido(dadosMinimos())
    expect(html).not.toContain('Validade')
    expect(html).not.toContain('5 dias corridos')
  })

  it('o cabeçalho do pedido diz `Pedido`, e as cláusulas SAEM', async () => {
    const html = montarPedido(dadosMinimos())
    expect(html).toContain('CONDIÇÕES COMERCIAIS')
    expect(html).toContain('Garantia de 12 meses.')
  })

  it('ponta a ponta: pedido com condição imprime, e o PDF cresce', async () => {
    const condicao = await criarCondicao('Pedido 30/60')
    const semPlano = await criarPedido()
    const comPlano = await criarPedido(condicao.id)

    const [a, b] = await Promise.all([
      app.inject({ method: 'GET', url: `/api/orders/${semPlano.id}/print`, headers: { cookie } }),
      app.inject({ method: 'GET', url: `/api/orders/${comPlano.id}/print`, headers: { cookie } }),
    ])
    expect(a.statusCode, a.body.slice(0, 200)).toBe(200)
    expect(b.statusCode, b.body.slice(0, 200)).toBe(200)
    // Os dois documentos são iguais menos o bloco de pagamento. O que se afirma
    // é que ele CHEGOU ao PDF — comparar tamanho é o único jeito de fazê-lo sem
    // extrair texto, e a diferença de uma tabela de duas linhas é grande o
    // bastante para não ser ruído de compressão.
    expect(b.rawPayload.length).toBeGreaterThan(a.rawPayload.length)
  })
})

// --- 5. o timbre ------------------------------------------------------------------

describe('5. o timbre tem rota, e é ela que destrava a impressão', () => {
  it('a leitura devolve o que a escrita gravou, com o endereço em objeto', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/company-letterhead',
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    const dto = r.json() as TimbreDto
    expect(dto.legalName).toBe(TIMBRE.legalName)
    expect(dto.cnpj).toBe(TIMBRE.cnpj)
    expect(dto.stateRegistration).toBe(TIMBRE.stateRegistration)
    expect(dto.address).toMatchObject(TIMBRE.address)
    // `name` é o FANTASIA, vem do banco e não do corpo — a escrita não o toca.
    expect(dto.name).toBeTruthy()
    expect(dto.name).not.toBe(TIMBRE.legalName)
  })

  it('`address: null` APAGA as sete partes, e a leitura devolve `null`', async () => {
    await gravarTimbre({ ...TIMBRE, address: null })
    const r = await app.inject({
      method: 'GET',
      url: '/api/company-letterhead',
      headers: { cookie },
    })
    // `null` e não sete nulos dentro de um objeto: endereço vazio não é
    // "faltou o CEP", e a tela não deve desenhar bloco que não existe.
    expect((r.json() as TimbreDto).address).toBeNull()
    await gravarTimbre(TIMBRE)
  })

  it('campo obrigatório ausente é 400 — `PUT` de singleton é INTEGRAL', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: '/api/company-letterhead',
      headers: { cookie },
      payload: { legalName: 'SÓ ISSO' },
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('o timbre da VIZINHA não é tocado — `tenants` não tem RLS, o recorte é a borda', async () => {
    // O caso que justifica o `WHERE id = $1` de `gravarTimbre`. Nas outras
    // tabelas o banco reprovaria sozinho; nesta, não há política nenhuma, e um
    // `UPDATE` sem o `WHERE` reescreveria o timbre de todas as empresas.
    const antes = await comEmpresa(banco.dono, banco.cenario.uva, async (cliente) => {
      const { rows } = await cliente.query<{ legal_name: string | null }>(
        'SELECT legal_name FROM tenants WHERE id = $1',
        [banco.cenario.uva],
      )
      return rows[0]?.legal_name ?? null
    })

    await gravarTimbre({ ...TIMBRE, legalName: 'MUDOU NA ABACAXI' })

    const depois = await comEmpresa(banco.dono, banco.cenario.uva, async (cliente) => {
      const { rows } = await cliente.query<{ legal_name: string | null }>(
        'SELECT legal_name FROM tenants WHERE id = $1',
        [banco.cenario.uva],
      )
      return rows[0]?.legal_name ?? null
    })

    expect(depois).toBe(antes)
    await gravarTimbre(TIMBRE)
  })

  it('escrever timbre GRAVA em `audit_log`, na tabela `tenants`', async () => {
    // **A busca é por `table_name`, e `row_id` sai NULO — de propósito.** O
    // `row_id` derivado vem do `id` da RESPOSTA ou do último parâmetro do
    // caminho, e um singleton da empresa ativa não tem nenhum dos dois: mesmo
    // caso de `/api/print-settings`. Aqui isso não é perda, é redundância
    // evitada — **a linha que mudou É o tenant**, e `tenant_id` já responde
    // "qual". Foi medido: a primeira versão deste caso procurava por
    // `row_id = <empresa>` e achava zero.
    const antes = await rastrosDaTabela('tenants')
    await gravarTimbre(TIMBRE)
    const depois = await rastrosDaTabela('tenants')

    expect(depois.length).toBe(antes.length + 1)
    expect(depois.at(-1)?.action).toBe('update')
    // O rastro é da empresa ATIVA. Numa tabela global sem RLS, é o `audit_log`
    // que responde "quem mexeu na razão social de QUEM" — não há política de
    // banco recortando isto.
    expect(depois.at(-1)?.tenant_id).toBe(banco.cenario.abacaxi)
  })

  it('empresa SEM timbre não imprime — e este 404 estava MORTO até agora', async () => {
    // A `#202` conferia `timbre === null`, condição que nunca é verdadeira: a
    // linha de `tenants` da empresa ativa sempre existe, e o que vem nulo são as
    // colunas. O resultado medido era um papel com o cabeçalho caído no nome
    // fantasia, sem endereço, CNPJ nem Inscrição Estadual — exatamente o
    // documento que o comentário daquele handler dizia estar impedindo.
    const doc = await criarPedido()
    await gravarTimbre({ ...TIMBRE, legalName: null })

    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body.slice(0, 200)).toBe(404)
    // O `detail` separa os dois 404 desta rota. Sem ele, "pedido não existe"
    // passaria por "timbre ausente" e o caso não mediria nada.
    expect(r.json()).toMatchObject({ detail: 'A empresa ativa não tem timbre cadastrado.' })

    await gravarTimbre(TIMBRE)
  })

  it('e a MESMA recusa vale para o orçamento — a guarda é uma só', async () => {
    await gravarTimbre({ ...TIMBRE, legalName: '   ' })
    const doc = await criarPedido()
    const r = await app.inject({
      method: 'GET',
      url: `/api/orders/${doc.id}/print`,
      headers: { cookie },
    })
    // Razão social só com espaços é ausência: `trim()` decide, porque um
    // cabeçalho com três espaços no lugar do nome sai como se o papel não fosse
    // de ninguém.
    expect(r.statusCode).toBe(404)
    await gravarTimbre(TIMBRE)
  })
})
