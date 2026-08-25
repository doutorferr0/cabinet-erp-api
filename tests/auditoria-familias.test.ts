/**
 * Que TODA família servida escreve rastro — e que a lista não envelhece calada.
 *
 * `tests/auditoria.test.ts` prova o MECANISMO: que o rastro é fiel (ator,
 * empresa, entidade, verbo), que escrita recusada não deixa registro, e que
 * rastro que não entra derruba a mutação. Ele o faz com as famílias que existiam
 * quando foi escrito — parceiro, produto, estoque, papel, orçamento, pedido.
 *
 * Este arquivo mede outra coisa: a COBERTURA. O mecanismo é derivado do caminho,
 * então família nova nasce auditada sem ninguém lembrar — mas "nasce auditada" é
 * uma promessa do desenho, e promessa de desenho é exatamente o que se verifica
 * uma vez e nunca mais. Entre a `0001` e hoje entraram treze famílias servidas
 * (obra, tarefa, atividade, serviço, depósito, condição de pagamento, política
 * de parcelamento, perfil de custo, índice, tabela do fornecedor, lookup, lista
 * "A fazer", entrega) e **nenhuma tinha uma linha provando que o rastro sai**.
 * Nenhuma delas estava errada; simplesmente ninguém tinha olhado.
 *
 * ## Por que uma tabela de casos, e não treze `it()` escritos à mão
 *
 * Porque a pergunta que interessa não é "esta família grava?", é "sobrou alguma
 * família servida sem prova?". Um `it()` por família responde a primeira e é
 * MUDO para a segunda: a décima quarta família entra, ninguém escreve o caso, e
 * o arquivo continua verde dizendo treze verdades sobre um mundo de quatorze.
 *
 * ## A guarda DESCOBRE, não afirma
 *
 * `familiasDeMutacao` varre o contrato. Toda família com caminho de mutação ou
 * tem caso aqui, ou responde **501** — e quem decide qual das duas é a SONDA, no
 * ar, contra o servidor de verdade. Não há allowlist a manter. Declaração de
 * ausência ("compras ainda não é servida") não tem quem a invalide — foi assim
 * que a sonda de 501 ficou cega por três famílias, e é o modo de falha que este
 * arquivo recusa de propósito.
 *
 * **E isso não é teoria: a guarda cobrou no primeiro CI.** A api#192 ligou os 14
 * handlers de compras enquanto esta bateria rodava. `/api/purchase-orders` e
 * `/api/purchase-requests` deixaram de responder 501, a guarda ficou vermelha
 * dizendo o nome das duas, e os casos delas entraram no mesmo commit. Uma
 * allowlist teria continuado verde — a lista diria "compras é 501" e ninguém
 * teria motivo para reler.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const CONTRATO = path.join(process.cwd(), 'contracts', 'openapi-v1.json')

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

/** Sufixo por caso: código repetido é 409, e 409 não grava rastro nenhum. */
let seq = 0

type Resposta = Awaited<ReturnType<FastifyInstance['inject']>>

type Linha = {
  tenant_id: string
  employee_id: string | null
  table_name: string
  row_id: string | null
  action: string
  payload: Record<string, unknown>
}

/**
 * Uma família servida e a escrita mais barata que a exercita.
 *
 * `preparar` existe porque o preparo TAMBÉM grava. Criar o pedido que o romaneio
 * precisa deixa rastro em `orders`, e medir a janela inteira faria o caso da
 * entrega passar com o rastro do pedido — o falso positivo mais fácil de
 * escrever aqui. A medição começa depois do preparo, e só a escrita declarada
 * cai dentro dela.
 */
type Caso = {
  /** A família, na forma do contrato — é por ela que a guarda cruza. */
  familia: string
  /** A tabela que o rastro TEM de nomear. Sub-recurso nomeia a FILHA. */
  tabela: string
  /** O verbo esperado: o derivado do método, ou o que o handler declarou. */
  acao: string
  preparar?: () => Promise<string>
  escrever: (preparado: string) => Promise<Resposta>
}

const CASOS: readonly Caso[] = [
  {
    familia: '/api/activities',
    tabela: 'activities',
    acao: 'create',
    escrever: () =>
      post('/api/activities', {
        entityType: 'partner',
        entityId: banco.cenario.parceiroAbacaxi,
        kind: 'call',
        title: `Ligar para o cliente ${seq++}`,
      }),
  },
  {
    familia: '/api/catalog-lookups',
    tabela: 'catalog_lookups',
    acao: 'create',
    escrever: () =>
      post('/api/catalog-lookups', {
        kind: 'AMBIENTE',
        name: `AUD-AMB-${seq++}`,
        active: true,
      }),
  },
  {
    familia: '/api/cost-profiles',
    tabela: 'cost_profiles',
    acao: 'create',
    escrever: () =>
      post('/api/cost-profiles', {
        supplierId: banco.cenario.parceiroAbacaxi,
        name: `AUD-CUSTO-${seq++}`,
      }),
  },
  {
    familia: '/api/crm',
    tabela: 'crm_lost_reasons',
    acao: 'create',
    escrever: () => post('/api/crm/lost-reasons', { name: `AUD-PERDA-${seq++}`, active: true }),
  },
  {
    familia: '/api/deliveries',
    tabela: 'deliveries',
    acao: 'create',
    // O romaneio precisa de um pedido com item LIBERADO, e os dois passos gravam.
    // Por isso são preparo: a janela medida começa no `POST /api/deliveries`.
    preparar: async () => {
      const pedido = await criarPedido()
      const liberado = await post(`/api/orders/${pedido}/items/1/release`, { quantity: 4 })
      expect(liberado.statusCode, liberado.body).toBe(200)
      return pedido
    },
    escrever: (pedido) => post('/api/deliveries', { orderId: pedido }),
  },
  {
    familia: '/api/employees',
    tabela: 'employees',
    acao: 'create',
    escrever: () =>
      post('/api/employees', {
        name: `Colaborador Auditado ${seq}`,
        document: null,
        email: `aud-colab-${seq++}@exemplo.test`,
        phone: null,
        active: true,
      }),
  },
  {
    familia: '/api/installment-policy',
    tabela: 'installment_policy',
    acao: 'update',
    escrever: () =>
      put('/api/installment-policy', {
        minTotalToInstallCents: 100_000,
        minInstallmentCents: 20_000,
        maxInstallments: 6,
      }),
  },
  {
    familia: '/api/orders',
    tabela: 'orders',
    acao: 'create',
    escrever: () => post('/api/orders', corpoDeDocumento()),
  },
  {
    familia: '/api/partners',
    tabela: 'partners',
    acao: 'create',
    escrever: () => post('/api/partners', corpoDeParceiro()),
  },
  {
    familia: '/api/payment-terms',
    tabela: 'payment_terms',
    acao: 'create',
    escrever: () =>
      post('/api/payment-terms', {
        name: `AUD-COND-${seq++}`,
        active: true,
        // Uma parcela de 100%: "à vista" é dado, não ausência de dado — e a soma
        // dos percentuais tem de fechar `1000000` exato, senão é 400 e não grava.
        installments: [{ number: 1, daysAfterIssue: 0, percent: 1_000_000 }],
      }),
  },
  {
    familia: '/api/price-indexes',
    tabela: 'price_indexes',
    acao: 'create',
    // O índice é único por fornecedor, então cada caso precisa do seu — reusar o
    // parceiro do cenário daria 409 na segunda rodada do arquivo.
    preparar: async () => {
      const r = await post('/api/partners', corpoDeParceiro({ isSupplier: true }))
      expect(r.statusCode, r.body).toBe(201)
      return (r.json() as { id: string }).id
    },
    escrever: (fornecedor) =>
      post('/api/price-indexes', { supplierId: fornecedor, indexValue: 25_600 }),
  },
  {
    familia: '/api/products',
    tabela: 'products',
    acao: 'create',
    escrever: () =>
      post('/api/products', {
        code: `AUD-PROD-${seq++}`,
        description: 'Produto auditado',
        active: true,
      }),
  },
  // COMPRAS entrou pela api#192 enquanto esta bateria rodava, e a guarda abaixo
  // acusou as duas famílias no primeiro CI — que é exatamente o dia em que ela
  // tinha de acusar. Os dois casos são o preço da acusação, pagos no MESMO
  // commit que a viu.
  {
    familia: '/api/purchase-requests',
    tabela: 'purchase_requests',
    acao: 'create',
    preparar: () => criarFornecedor(),
    escrever: (fornecedor) =>
      post('/api/purchase-requests', {
        issuedAt: '2026-08-24',
        items: [
          {
            lineNumber: 1,
            variantId: banco.cenario.varianteAbacaxi,
            description: 'Reposição auditada',
            quantity: 4,
            destination: 'stock',
            supplierId: fornecedor,
          },
        ],
      }),
  },
  {
    familia: '/api/purchase-orders',
    tabela: 'purchase_orders',
    acao: 'create',
    // A ordem agrupa linha de um PEDIDO de compra, então o preparo é a cadeia
    // inteira: fornecedor, pedido, e só então a ordem. Os dois primeiros gravam
    // rastro próprio — por isso ficam fora da janela medida.
    preparar: async () => {
      const fornecedor = await criarFornecedor()
      const r = await post('/api/purchase-requests', {
        issuedAt: '2026-08-24',
        items: [
          {
            lineNumber: 1,
            variantId: banco.cenario.varianteAbacaxi,
            description: 'Reposição da ordem auditada',
            quantity: 4,
            destination: 'stock',
            supplierId: fornecedor,
          },
        ],
      })
      expect(r.statusCode, r.body).toBe(201)
      return `${fornecedor}|${(r.json() as { id: string }).id}`
    },
    escrever: (preparado) => {
      const [fornecedor, pedido] = preparado.split('|')
      return post('/api/purchase-orders', {
        supplierId: fornecedor,
        buyingTenantId: banco.cenario.abacaxi,
        orderedAt: '2026-08-24',
        expectedAt: '2026-09-23',
        discountPercent: 0,
        surchargeCents: 0,
        items: [
          {
            lineNumber: 1,
            sourceRequestId: pedido,
            sourceLineNumber: 1,
            quantity: 2,
            unitCostCents: 45_000,
          },
        ],
      })
    },
  },
  {
    familia: '/api/quotes',
    tabela: 'quotes',
    acao: 'create',
    escrever: () => post('/api/quotes', corpoDeDocumento()),
  },
  {
    familia: '/api/roles',
    tabela: 'org_roles',
    acao: 'create',
    escrever: () =>
      post('/api/roles', {
        name: `AUD-PAPEL-${seq++}`,
        description: null,
        permissions: ['parceiros:editar'],
        active: true,
      }),
  },
  {
    familia: '/api/services',
    tabela: 'services',
    acao: 'create',
    escrever: () =>
      post('/api/services', {
        code: `AUD-SERV-${seq++}`,
        description: 'Instalação auditada',
        priceCents: 15_000,
        electricianPercent: null,
        priceLocked: false,
        delivery: false,
        active: true,
      }),
  },
  {
    familia: '/api/stock-locations',
    tabela: 'stock_locations',
    acao: 'create',
    escrever: () =>
      post('/api/stock-locations', {
        parentId: null,
        code: `AUD-DEP-${seq++}`,
        name: 'Depósito auditado',
        active: true,
      }),
  },
  {
    familia: '/api/table-prices',
    tabela: 'variant_table_prices',
    acao: 'update',
    preparar: async () => {
      const r = await post('/api/partners', corpoDeParceiro({ isSupplier: true }))
      expect(r.statusCode, r.body).toBe(201)
      return (r.json() as { id: string }).id
    },
    escrever: (fornecedor) =>
      put(`/api/table-prices/${banco.cenario.varianteAbacaxi}`, {
        prices: [{ supplierId: fornecedor, tablePriceCents: 90_000 }],
      }),
  },
  {
    familia: '/api/tasks',
    tabela: 'tasks',
    acao: 'create',
    escrever: () =>
      post('/api/tasks', {
        title: `Tarefa auditada ${seq++}`,
        description: null,
        status: 'todo',
        priority: 'medium',
      }),
  },
  {
    familia: '/api/todos',
    tabela: 'todos',
    acao: 'update',
    // A lista "A fazer" não tem rota de criação no contrato — só `PATCH`. A linha
    // entra pelo banco, como `tests/tarefas.test.ts` já faz, e o que se mede é o
    // rastro do PATCH.
    preparar: () =>
      comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>(
          'INSERT INTO todos (tenant_id, title) VALUES ($1,$2) RETURNING id',
          [banco.cenario.abacaxi, `Auditar ${seq++}`],
        )
        return rows[0]?.id as string
      }),
    escrever: (todo) => patch(`/api/todos/${todo}`, { done: true }),
  },
  {
    familia: '/api/variants',
    tabela: 'stock_movements',
    acao: 'create',
    escrever: () =>
      post(`/api/variants/${banco.cenario.varianteAbacaxi}/stock-movements`, {
        delta: 3,
        reason: 'entrada auditada',
      }),
  },
  {
    familia: '/api/works',
    tabela: 'works',
    acao: 'create',
    escrever: () =>
      post('/api/works', {
        customerId: banco.cenario.parceiroAbacaxi,
        description: `OBRA AUDITADA ${seq++}`,
        workType: null,
        address: null,
        active: true,
      }),
  },
]

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  // O ator entra como `owner`, e não é conforto. Com papel menor, a escrita de
  // família que ele não alcança pararia na BORDA com 403 — antes do handler,
  // antes do rastro — e o caso mediria a matriz de permissões em vez da
  // auditoria. Pior: na SONDA, o 403 esconderia o 501 que ela procura. Quem mede
  // permissão é `tests/papeis.test.ts`.
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      `UPDATE employee_company SET role_id = (SELECT id FROM org_roles WHERE slug = 'owner')
        WHERE tenant_id = $1 AND employee_id = $2`,
      [banco.cenario.abacaxi, pessoas.operador.id],
    )
  })

  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: pessoas.operador.email, password: pessoas.senha },
  })
  expect(login.statusCode, login.body).toBe(200)
  const c = login.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  cookie = `${c.name}=${c.value}`
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

// --- 1. cada família servida grava, de verdade, no banco ----------------------

describe('1. toda família servida deixa rastro', () => {
  it.each(CASOS.map((c) => [c.familia, c] as const))(
    '%s grava a tabela, o verbo, o ator e a empresa',
    async (_familia, caso) => {
      const preparado = caso.preparar ? await caso.preparar() : ''
      // A medição começa AQUI: o que o preparo gravou fica de fora da janela.
      const marca = await quantosRastros()

      const r = await caso.escrever(preparado)
      expect(r.statusCode, r.body).toBeLessThan(300)

      const novos = await rastrosDesde(marca)
      // Casa pela DUPLA, e não só pela tabela, porque uma escrita pode deixar
      // mais de uma linha na mesma tabela: a venda com exceção de preço grava
      // `1 + N` (a escrita, e uma `override` por teto furado). Procurar só a
      // tabela acharia qualquer uma das irmãs, e o caso passaria ou falharia
      // conforme a ordem de leitura — que é indefinida entre linhas do mesmo
      // instante.
      const meu = novos.find((l) => l.table_name === caso.tabela && l.action === caso.acao)

      // A mensagem nomeia o que se viu, e não só o que faltou: rastro gravado na
      // tabela ERRADA e rastro não gravado falham igual aqui, e a diferença entre
      // os dois é a primeira coisa que quem lê o vermelho precisa saber.
      expect(
        meu,
        `nenhum rastro \`${caso.tabela}:${caso.acao}\` para ${caso.familia}. ` +
          `Gravado: ${novos.map((l) => `${l.table_name}:${l.action}`).join(', ') || '(nada)'}`,
      ).toBeDefined()
      // Ator e empresa são o que faz o log responder "QUEM fez", que é a pergunta
      // inteira. Uma linha com `employee_id` nulo é registro de que algo mudou —
      // e isso o próprio dado já dizia.
      expect(meu?.employee_id).toBe(pessoas.operador.id)
      expect(meu?.tenant_id).toBe(banco.cenario.abacaxi)
      // `entidadeNaoDeclarada` é a marca do improviso: o caminho não casou linha
      // em `ENTIDADES` e a tabela saiu de um palpite sobre o texto da URL.
      expect(meu?.payload?.entidadeNaoDeclarada).toBeUndefined()
    },
  )
})

// --- 2. a guarda: sobrou família servida sem prova? ---------------------------

describe('2. a cobertura não envelhece calada', () => {
  it('toda família de mutação do contrato tem caso aqui, ou responde 501', async () => {
    expect(
      await familiasServidasSemProva(new Set(CASOS.map((c) => c.familia))),
      'Família com caminho de mutação que NÃO responde 501 e não tem caso em `CASOS`. ' +
        'Ou ela ganhou handler e ninguém provou que o rastro sai, ou a sonda parou de alcançar ' +
        'o resolvedor de operação. Nos dois casos a resposta é uma linha em `CASOS`, no MESMO ' +
        'commit que ligou o handler — auditoria é a dívida que encarece com o TEMPO de espera.',
    ).toEqual([])
  })

  it('a varredura leu o contrato de verdade — famílias, não zero', () => {
    // Sem este piso, o dia em que `paths` mudar de forma a guarda acha zero
    // família, "nenhuma sem prova" fica verde para sempre, e ninguém descobre. É
    // o modo de falha que `tests/procedencia.test.ts` já pagou uma vez.
    expect(familiasDeMutacao().length).toBeGreaterThanOrEqual(20)
  })

  it('a guarda sabe reprovar — sem nenhum caso, ela acusa as famílias SERVIDAS', async () => {
    // Guarda de presença falha em silêncio: se a sonda parar de alcançar o
    // resolvedor de operação (uma mudança na borda, um parâmetro de tipo novo no
    // caminho), TUDO passa a parecer 501 e o item 1 fica verde para sempre — sem
    // nunca mais cobrar caso nenhum. Aqui ela roda com a lista VAZIA de casos: o
    // que responde 501 continua invisível, e o que é servido de verdade tem de
    // aparecer. É a mesma falsificação que `cobertura-do-contrato` faz com mapas
    // de mentira, com a diferença de que esta vai pelo ar.
    const acusadas = await familiasServidasSemProva(new Set())
    const nomes = acusadas.map((a) => a.split(' ')[0])

    expect(nomes, 'a sonda não vê como servida uma família que é servida').toContain(
      '/api/partners',
    )
    expect(nomes).toContain('/api/products')
    // E o outro lado: família em 501 não pode virar acusação, senão a guarda
    // cobraria caso de escrita para rota que não existe. `goods-receipts` é uma
    // das que estão em 501 hoje — no dia em que ganhar handler, este caso
    // reprova junto com o de cima, e a resposta aos dois é a mesma: uma linha
    // em `CASOS`.
    expect(nomes, 'família em 501 não é dívida de auditoria').not.toContain('/api/goods-receipts')
  })

  it('todo caso aponta família que o contrato realmente publica', () => {
    // A outra ponta: caso que sobrevive a uma família RENOMEADA passaria a medir
    // nada, verde, para sempre — e a família nova entraria sem prova nenhuma.
    const doContrato = new Set(familiasDeMutacao().map((f) => f.familia))
    const orfas = CASOS.map((c) => c.familia).filter((f) => !doContrato.has(f))
    expect(orfas, 'Caso em `CASOS` cuja família saiu do contrato.').toEqual([])
  })
})

// --- apoio --------------------------------------------------------------------

/**
 * As famílias que o servidor ATENDE e para as quais `comCaso` não tem prova.
 *
 * A pergunta "esta família é servida?" não se responde lendo lista nenhuma — nem
 * o mapa de handlers, nem a allowlist de 501, que são justamente as duas coisas
 * que envelhecem. Responde-se perguntando ao servidor: quem devolve 501 não é
 * servido, quem devolve outra coisa é.
 *
 * A sonda vai **sem corpo**, de propósito. O Fastify não valida body AUSENTE,
 * então a requisição atravessa a validação de schema e chega ao resolvedor de
 * operação, que é onde o 501 mora. Corpo inventado seria 400 — e 400 esconde
 * 501, que foi exatamente como a sonda do G4 ficou cega quando o primeiro
 * parâmetro de caminho não-uuid foi publicado.
 */
async function familiasServidasSemProva(comCaso: ReadonlySet<string>): Promise<string[]> {
  const servidas: string[] = []
  for (const familia of familiasDeMutacao()) {
    if (comCaso.has(familia.familia)) continue
    const r = await app.inject({ method: 'POST', url: familia.sonda, headers: { cookie } })
    if (r.statusCode === 501) continue
    // O `type` do problem+json entra na acusação porque o STATUS sozinho não
    // distingue os dois motivos possíveis de não ser 501 — a família ganhou
    // handler (a dívida que se quer cobrar) ou a sonda morreu antes de chegar
    // nele (a guarda medindo a si mesma). A URN diz qual dos dois é, sem
    // ninguém ter de reproduzir o caso.
    const urn = (r.json() as { type?: string } | null)?.type ?? '(sem type)'
    servidas.push(`${familia.familia} (${r.statusCode} ${urn})`)
  }
  return servidas
}

/**
 * As famílias com caminho de MUTAÇÃO no contrato, e por onde sondá-las.
 *
 * Família = os dois primeiros trechos do caminho (`/api/crm`, `/api/orders`),
 * que é o mesmo recorte que `ENTIDADES` e a matriz de papéis usam. Mais fino que
 * isso faria a guarda cobrar caso para cada sub-recurso; mais grosso juntaria
 * tudo em `/api`.
 *
 * A sonda prefere o caminho SEM parâmetro — a coleção. Quando não há, o
 * parâmetro entra com um valor do TIPO que o contrato declara: uuid onde é uuid,
 * `1` onde é inteiro. Trocar todo parâmetro por uuid é o que cegou a sonda de
 * 501 quando `{lineNumber}` foi publicado — o inteiro recebia uuid, a validação
 * respondia 400 antes do handler, e 400 lê-se como "servida".
 */
function familiasDeMutacao(): Array<{ familia: string; sonda: string }> {
  const contrato = JSON.parse(readFileSync(CONTRATO, 'utf8')) as {
    paths: Record<string, Record<string, { parameters?: Array<Record<string, unknown>> }>>
  }
  const porFamilia = new Map<string, string[]>()

  for (const [caminho, operacoes] of Object.entries(contrato.paths)) {
    if (!caminho.startsWith('/api/')) continue
    const temMutacao = ['post', 'put', 'patch', 'delete'].some((m) => m in operacoes)
    if (!temMutacao) continue
    const familia = `/${caminho.split('/').slice(1, 3).join('/')}`
    const lista = porFamilia.get(familia) ?? []
    lista.push(caminho)
    porFamilia.set(familia, lista)
  }

  return [...porFamilia]
    .map(([familia, caminhos]) => {
      const escolhido = [...caminhos].sort(
        (a, b) => contaParametros(a) - contaParametros(b) || a.length - b.length,
      )[0] as string
      return { familia, sonda: concretizar(escolhido, contrato.paths[escolhido] ?? {}) }
    })
    .sort((a, b) => a.familia.localeCompare(b.familia))
}

function contaParametros(caminho: string): number {
  return (caminho.match(/\{/g) ?? []).length
}

/** O caminho com os parâmetros preenchidos por um valor do tipo declarado. */
function concretizar(caminho: string, operacoes: Record<string, unknown>): string {
  const parametros = Object.values(operacoes)
    .flatMap((op) => (op as { parameters?: unknown[] })?.parameters ?? [])
    .filter(Boolean) as Array<{ name?: string; in?: string; schema?: { type?: string } }>

  return caminho.replace(/\{([^}]+)\}/g, (_todo, nome: string) => {
    const declarado = parametros.find((p) => p.in === 'path' && p.name === nome)
    return declarado?.schema?.type === 'integer' ? '1' : randomUUID()
  })
}

function post(url: string, payload: unknown): Promise<Resposta> {
  return app.inject({ method: 'POST', url, headers: { cookie }, payload: payload as never })
}

function put(url: string, payload: unknown): Promise<Resposta> {
  return app.inject({ method: 'PUT', url, headers: { cookie }, payload: payload as never })
}

function patch(url: string, payload: unknown): Promise<Resposta> {
  return app.inject({ method: 'PATCH', url, headers: { cookie }, payload: payload as never })
}

function corpoDeParceiro(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const n = seq++
  return {
    document: `${String(10_000_000_000_000 + n)}`.slice(0, 14),
    legalName: `AUDITADO ${n} LTDA`,
    tradeName: `Auditado ${n}`,
    email: null,
    isCustomer: true,
    isSupplier: false,
    isProfessional: false,
    code: `AUD-P-${n}`,
    paymentTerms: null,
    active: true,
    ...extra,
  }
}

/** Um documento de uma linha — serve de orçamento e de pedido, que têm o mesmo corpo. */
function corpoDeDocumento(): Record<string, unknown> {
  return {
    customerId: banco.cenario.parceiroAbacaxi,
    discountMode: 'product',
    discountPercent: 0,
    environments: [],
    items: [
      {
        lineNumber: 1,
        environmentCode: null,
        variantId: banco.cenario.varianteAbacaxi,
        description: 'Peça auditada',
        quantity: 4,
        unitPriceCents: 10_000,
        discountPercent: 0,
      },
    ],
  }
}

/**
 * Um fornecedor com prazo de entrega, pela porta do banco.
 *
 * Compras exige `delivery_days` para calcular a previsão de chegada, e o
 * caminho HTTP do parceiro não é o assunto deste caso — semear aqui deixa a
 * janela medida com a escrita de compras e nada mais.
 */
async function criarFornecedor(): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_supplier, delivery_days)
     VALUES ($1, true, 30) RETURNING id`,
    [`FORNECEDOR AUDITADO ${seq++}`],
  )
  return rows[0]?.id as string
}

async function criarPedido(): Promise<string> {
  const r = await post('/api/orders', corpoDeDocumento())
  expect(r.statusCode, r.body).toBe(201)
  return (r.json() as { id: string }).id
}

/**
 * Quantas linhas o log já tem. A janela é medida por CONTAGEM e não por relógio:
 * `at` tem a resolução do `now()` da transação, e duas escritas do mesmo caso
 * podem cair no mesmo instante.
 */
async function quantosRastros(): Promise<number> {
  return comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ n: string }>('SELECT count(*) AS n FROM audit_log')
    return Number(rows[0]?.n ?? 0)
  })
}

/**
 * As linhas gravadas depois da marca.
 *
 * A leitura vai por `comEmpresa`: `audit_log` tem `FORCE ROW LEVEL SECURITY`, e
 * consultar pelo pool cru, sem o GUC, devolve zero linhas em SILÊNCIO — um caso
 * que espera achar rastro passaria a medir a política em vez da auditoria.
 */
async function rastrosDesde(marca: number): Promise<Linha[]> {
  return comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<Linha>(
      `SELECT tenant_id, employee_id, table_name, row_id, action, payload
         FROM audit_log ORDER BY at, table_name OFFSET $1`,
      [marca],
    )
    return rows
  })
}
