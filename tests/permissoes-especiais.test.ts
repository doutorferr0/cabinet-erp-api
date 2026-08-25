/**
 * As EXCEÇÕES da venda — `SisPermissaoEspecial` do legado, medida por HTTP.
 *
 * `permissoes.test.ts` mede o catálogo por CAMINHO: toda permissão é exigida por
 * alguma família da matriz, e a borda recusa antes do handler. As permissões
 * FINAS não cabem naquela régua porque não são do caminho — são do CORPO: o
 * mesmo `POST /api/quotes`, com o mesmo `orcamento:editar`, grava com 8% de
 * desconto e é recusado com 30%.
 *
 * **Este arquivo é o preço da folga.** `PERMISSOES_FINAS` deixa uma permissão
 * viver no catálogo sem linha na matriz; em troca, cada entrada dela é obrigada a
 * ter cenário AQUI — um corpo que pede a exceção, medido nos dois sentidos (403
 * sem a permissão, gravação com ela) e com o registro de auditoria conferido. Uma
 * lista de nomes sem enforcement por trás é exatamente a fantasia que a régua
 * original existe para impedir, e sem estes casos ela teria só mudado de lugar.
 *
 * O caso `toda permissão fina tem cenário` é o que fecha o laço: permissão nova
 * em `PERMISSOES_FINAS` sem cenário reprova aqui, nomeando — não em revisão.
 *
 * ## O que se mede, e por quê
 *
 * 1. **403 com Problem Details**, `type` = `urn:cabinet:erro:papel-insuficiente`.
 *    URN que já existe no contrato, de propósito: URN nova é mudança de contrato,
 *    e contrato entra por PR no front.
 * 2. **A gravação de quem TEM a permissão**, com o valor pedido de volta na
 *    resposta — sem isso, "403 para todo mundo" passaria nos dois casos.
 * 3. **O registro em `audit_log`**, que é o que faz a exceção ser *auditada* e
 *    não só permitida. A tabela tinha 0 linhas até esta fase (achado 1 da api#95).
 * 4. **O silêncio**: venda sem exceção não escreve auditoria. Auditoria que
 *    registra tudo é auditoria que ninguém lê.
 * 5. **A ordem 400 → 403**: corpo inválido continua sendo 400 mesmo pedindo
 *    exceção, senão a tela mandaria pedir autorização para quem digitou errado.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PERMISSOES_FINAS, type Permissao } from '../src/core/auth/permissoes.ts'
import { protegerSenha } from '../src/core/auth/senha.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SENHA = 'senha-de-teste-123'
const SALA = '11111111-1111-4111-8111-111111111111'

/** O preço que `tests/apoio/banco.ts` põe em `product_tenant` para a abacaxi. */
const PRECO_DE_TABELA = 49_900

let banco: Banco
let app: FastifyInstance
/** Papel montado por checkbox: vende, e não tem exceção nenhuma. */
let vendedor: string
/** O mesmo papel MAIS uma exceção — um cookie por permissão fina. */
const comExcecao = new Map<Permissao, string>()
/** O modo e a conta que a baixa do cenário do financeiro usa. */
let modoDeQuitacao: string
let contaDeDestino: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  modoDeQuitacao = banco.cenario.financeiroAbacaxi.modo
  contaDeDestino = banco.cenario.financeiroAbacaxi.contaBancaria

  vendedor = await pessoaComPapel('vendedor', [])
  for (const fina of PERMISSOES_FINAS) {
    comExcecao.set(fina, await pessoaComPapel(`excecao-${fina.split(':')[1]}`, [fina]))
  }
}, 180_000)

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

/**
 * Cria o papel como o admin o criaria — `org_roles` + checkbox — e entra com ele.
 *
 * Todos os papéis daqui têm `orcamento:editar` e `pedidos:editar`: sem elas a
 * borda recusaria por FAMÍLIA e o 403 mediria a matriz, não a exceção. É a
 * diferença que este arquivo existe para provar — mesma família, mesmo método,
 * corpos diferentes.
 */
async function pessoaComPapel(rotulo: string, excecoes: readonly Permissao[]): Promise<string> {
  // O slug é curto e sorteado só para não colidir com os cinco templates da
  // `0031`; ele não viaja mais para o vínculo. Desde a `0054` quem guarda a
  // atribuição é `employee_company.role_id`, e é o `id` devolvido aqui que
  // percorre o resto desta função — inclusive o INSERT do vínculo lá embaixo.
  const slug = `p-${randomUUID().slice(0, 8)}`
  const papel = await banco.dono.query<{ id: string }>(
    `INSERT INTO org_roles (slug, name, description, kind)
     VALUES ($1, $2, 'Criado por checkbox, como o admin criaria.', 'custom')
     RETURNING id`,
    // O `name` leva o slug junto: `ux_org_roles_name` é único e `Vendedor` já
    // existe como template de fábrica da `0031`.
    [slug, `${rotulo} ${slug}`],
  )
  const papelId = papel.rows[0]?.id
  if (papelId === undefined) throw new Error(`org_roles não devolveu id para ${rotulo}`)
  // As quatro de ACESSO que todo papel daqui tem: sem elas a borda recusaria por
  // FAMÍLIA, e o 403 mediria a matriz em vez da exceção — que é a diferença que
  // este arquivo existe para provar.
  for (const permissao of [
    'orcamento:editar',
    'pedidos:editar',
    'financeiro:editar',
    'financeiro:quitar',
    ...excecoes,
  ]) {
    await banco.dono.query(
      'INSERT INTO org_role_permissions (role_id, permission) VALUES ($1, $2)',
      [papelId, permissao],
    )
  }

  const hash = await protegerSenha(SENHA)
  const { rows } = await banco.dono.query<{ id: string; email: string }>(
    `INSERT INTO employees (email, name, password_hash, must_change_password)
     VALUES ($1, $2, $3, false) RETURNING id, email`,
    [`${slug}@cabinet.test`, `Pessoa ${rotulo}`, hash],
  )
  const pessoa = rows[0]
  if (!pessoa) throw new Error(`seed não devolveu ${rotulo}`)
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      'INSERT INTO employee_company (tenant_id, employee_id, role_id) VALUES ($1, $2, $3)',
      [banco.cenario.abacaxi, pessoa.id, papelId],
    )
  })

  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: pessoa.email, password: SENHA },
  })
  expect(login.statusCode, login.body).toBe(200)
  const c = login.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  const cookie = `${c.name}=${c.value}`

  const troca = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: banco.cenario.abacaxi },
  })
  expect(troca.statusCode, troca.body).toBe(204)
  return cookie
}

type Resposta = Awaited<ReturnType<FastifyInstance['inject']>>

function chamar(
  cookie: string,
  metodo: 'POST' | 'PUT',
  url: string,
  corpo: Record<string, unknown>,
): Promise<Resposta> {
  return app.inject({ method: metodo, url, headers: { cookie }, payload: corpo })
}

/** Corpo mínimo válido, sem exceção nenhuma: item à mão, sem desconto. */
function corpoBase(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    customerId: banco.cenario.parceiroAbacaxi,
    issuedAt: '2026-08-22',
    projectName: 'Obra da Prova',
    discountMode: 'product',
    discountPercent: 0,
    environments: [{ code: SALA, name: 'Sala', order: 1 }],
    items: [
      {
        lineNumber: 1,
        environmentCode: SALA,
        description: 'Item à mão',
        quantity: 1,
        unit: 'UN',
        unitPriceCents: 10_000,
        discountPercent: 0,
      },
    ],
    ...extra,
  }
}

/**
 * As linhas de auditoria daquele documento, lidas com o RLS ligado.
 *
 * Desde a api#107 TODA mutação de domínio grava uma linha derivada do caminho
 * (`create`/`update`), então "sem auditoria" deixou de significar tabela vazia.
 * Os casos daqui perguntam por `overridesDe`, que filtra `action = 'override'` —
 * é a pergunta que o log tem de saber responder: quem furou o quê.
 */
async function auditoriaDe(linhaId: string): Promise<Array<Record<string, unknown>>> {
  return await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<Record<string, unknown>>(
      `SELECT action, table_name, row_id, employee_id, payload
         FROM audit_log WHERE row_id = $1 ORDER BY at`,
      [linhaId],
    )
    return rows
  })
}

/** Só as linhas de EXCEÇÃO — as derivadas da escrita ficam de fora. */
async function overridesDe(linhaId: string): Promise<Array<Record<string, unknown>>> {
  return (await auditoriaDe(linhaId)).filter((l) => l.action === 'override')
}

// --- os cenários, um por permissão fina ---------------------------------------

type Cenario = {
  /** O que a exceção significa, em uma frase — vai para o nome do caso. */
  descricao: string
  /**
   * O caminho que recebe o corpo.
   *
   * **Era fixo em `/api/quotes` até a fase B do G7**, e a generalização é o que
   * a régua deste arquivo pedia por escrito: a lista de permissões finas é do
   * CATÁLOGO, não do módulo de venda, e `financeiro:quitacao-a-menor` é a
   * primeira que não fura uma regra de orçamento. Um `Partial<Record>` que só
   * soubesse falar com uma rota deixaria toda fina de outro módulo sem cenário
   * possível — e a permissão sairia da régua por impossibilidade, não por
   * decisão.
   *
   * Recebe o resultado do `preparo`, quando há: o caminho da baixa carrega o id
   * da parcela, que só existe depois de o título nascer.
   */
  caminho: (preparado: string) => string
  /** A tabela que o `audit_log` tem de nomear no override. */
  tabela: string
  /** O que precisa existir ANTES do corpo. Devolve o id que o caminho usa. */
  preparo?: (cookie: string) => Promise<string>
  /** Um corpo que PEDE a exceção, e nada mais. */
  corpo: (preparado: string) => Record<string, unknown>
  /** O campo que o 403 tem de nomear. */
  campo: string
  /** Conferência do que gravou, para o caso não passar só por status. */
  confereGravado: (documento: Record<string, unknown>) => void
  /**
   * O id do documento que o override aponta.
   *
   * Nas duas de venda é o `id` da resposta; na baixa também. Fica explícito para
   * que um cenário cujo override aponte outra linha (o lote, por exemplo) possa
   * dizê-lo em vez de o laço presumir.
   */
  linhaAuditada?: (resposta: Record<string, unknown>) => string
}

const CENARIO: Partial<Record<Permissao, Cenario>> = {
  'venda:desconto-acima-do-teto': {
    caminho: () => '/api/quotes',
    tabela: 'quotes',
    descricao: 'desconto de 30% ao cliente, com o teto em 10%',
    corpo: () => corpoBase({ discountMode: 'general', discountPercent: 300_000 }),
    campo: 'discountPercent',
    confereGravado: (doc) => {
      expect(doc.discountPercent).toBe(300_000)
      expect(doc.totalCents).toBe(7000) // 10000 − 30%
    },
  },
  'venda:alterar-valor': {
    caminho: () => '/api/quotes',
    tabela: 'quotes',
    descricao: 'vender a variante por metade do preço de tabela',
    corpo: () =>
      corpoBase({
        items: [
          {
            lineNumber: 1,
            environmentCode: SALA,
            variantId: banco.cenario.varianteAbacaxi,
            description: 'Variante do catálogo, por outro preço',
            quantity: 1,
            unit: 'UN',
            unitPriceCents: PRECO_DE_TABELA / 2,
            discountPercent: 0,
          },
        ],
      }),
    campo: 'items.0.unitPriceCents',
    confereGravado: (doc) => {
      const itens = doc.items as Array<{ unitPriceCents: number }>
      expect(itens[0]?.unitPriceCents).toBe(PRECO_DE_TABELA / 2)
    },
  },
  /**
   * A permissão especial **nº 45** do legado, e a primeira fina que não é de
   * venda: `PERMITIR QUITAÇÃO COM VALOR A MENOS QUE O VALOR DO VENCIMENTO`.
   *
   * O corpo é uma baixa que abate MENOS que o saldo — o mesmo
   * `POST .../settlements` que grava com o valor cheio para qualquer papel. É a
   * forma exata das outras duas: mesmo caminho, mesmo método, mesma permissão de
   * acesso, e o que muda é o CORPO.
   *
   * O `preparo` existe porque a baixa precisa de uma parcela viva, e ela nasce de
   * um título — que o papel do cenário tem de poder criar. Por isso
   * `financeiro:editar` e `financeiro:quitar` entram em `pessoaComPapel`: sem
   * elas a borda recusaria por FAMÍLIA, e o 403 mediria a matriz em vez da
   * exceção.
   */
  'financeiro:quitacao-a-menor': {
    caminho: (parcela) => `/api/financial-installments/${parcela}/settlements`,
    tabela: 'financial_settlements',
    preparo: async (cookie) => criarTituloParaBaixa(cookie),
    corpo: () => ({
      settledOn: '2027-01-15',
      // O saldo é 10.000; abater 9.000 encerra a diferença, e é isso que a
      // permissão autoriza.
      amountCents: 9_000,
      paymentModeId: modoDeQuitacao,
      bankAccountId: contaDeDestino,
    }),
    campo: 'amountCents',
    confereGravado: (baixa) => {
      expect(baixa.amountCents).toBe(9_000)
      expect(baixa.bankAccountId).toBe(contaDeDestino)
    },
    descricao: 'quitar a parcela por menos que o saldo',
  },
}

describe('0. a lista de permissões finas e os cenários se cobrem', () => {
  it('toda permissão fina tem cenário nesta bateria', () => {
    // O laço que sustenta a folga dada em `permissoes.test.ts`. Fina nova sem
    // cenário reprova aqui, nomeando — e sem este caso, acrescentar um nome a
    // `PERMISSOES_FINAS` bastaria para tirar a permissão da régua do catálogo
    // sem escrever enforcement nenhum.
    const semCenario = PERMISSOES_FINAS.filter((p) => CENARIO[p] === undefined)
    expect(
      semCenario,
      'Permissão em `PERMISSOES_FINAS` sem cenário: ela saiu da régua por caminho de ' +
        '`permissoes.test.ts` e não entrou em nenhuma outra. Ou entra o cenário aqui (com o ' +
        'corpo que a pede), ou a permissão sai da lista.',
    ).toEqual([])
  })

  it('a bateria foi lida de verdade — há fina, não zero', () => {
    // Sem isto, `PERMISSOES_FINAS` esvaziada deixaria o caso acima verde para
    // sempre, varrendo lista vazia. É o modo de falha que `procedencia.test.ts`
    // já pagou uma vez neste repo.
    expect(PERMISSOES_FINAS.length).toBeGreaterThanOrEqual(2)
  })
})

// --- 1. as duas metades, geradas do catálogo ----------------------------------

describe('1. cada exceção recusa quem não a tem e grava para quem tem', () => {
  for (const fina of PERMISSOES_FINAS) {
    const cenario = CENARIO[fina]
    if (cenario === undefined) continue

    it(`${fina}: sem a permissão é 403 com Problem Details (${cenario.descricao})`, async () => {
      const alvo = await preparar(cenario, vendedor)
      const r = await chamar(vendedor, 'POST', cenario.caminho(alvo), cenario.corpo(alvo))
      expect(r.statusCode, r.body).toBe(403)
      const problema = r.json()
      expect(problema.type).toBe('urn:cabinet:erro:papel-insuficiente')
      expect(problema.title).toBe('Papel insuficiente')
      expect(problema.status).toBe(403)
      // O `detail` nomeia o campo e a permissão: sem isso a tela sabe que
      // recusou e não sabe qual linha da grade destravar.
      expect(problema.detail).toContain(cenario.campo)
      expect(problema.detail).toContain(fina)
      expect(r.headers['content-type']).toContain('application/problem+json')
    })

    it(`${fina}: com a permissão grava, e o audit_log registra`, async () => {
      const cookie = comExcecao.get(fina) as string
      const alvo = await preparar(cenario, cookie)
      const r = await chamar(cookie, 'POST', cenario.caminho(alvo), cenario.corpo(alvo))
      expect(r.statusCode, r.body).toBe(201)
      const documento = r.json()
      cenario.confereGravado(documento)

      const registros = await overridesDe(
        cenario.linhaAuditada?.(documento) ?? (documento.id as string),
      )
      const desta = registros.filter(
        (l) => (l.payload as { permission?: string }).permission === fina,
      )
      expect(desta.length, `sem registro de auditoria para ${fina}`).toBe(1)
      const linha = desta[0] as Record<string, unknown>
      expect(linha.action).toBe('override')
      expect(linha.table_name).toBe(cenario.tabela)
      const payload = linha.payload as Record<string, unknown>
      expect(payload.field).toBe(cenario.campo)
      // Pedido e limite juntos: "fulano furou o teto" sem os números é frase, não
      // registro — daqui a um ano ninguém reconstrói de quanto foi.
      expect(String(payload.requested).length).toBeGreaterThan(0)
      expect(String(payload.limit).length).toBeGreaterThan(0)
    })

    it(`${fina}: a linha da ESCRITA continua no log, ao lado da exceção`, async () => {
      // `gravarRastros` usa o rastro derivado do caminho só quando o handler não
      // declara nenhum (`req.rastros ?? [{}]`). Declarar apenas os overrides
      // faria a linha `create` do documento sumir — a venda excepcional ficaria
      // com MENOS rastro que a comum, que é o contrário do que se quer.
      const cookie = comExcecao.get(fina) as string
      const alvo = await preparar(cenario, cookie)
      const r = await chamar(cookie, 'POST', cenario.caminho(alvo), cenario.corpo(alvo))
      expect(r.statusCode, r.body).toBe(201)
      const todas = await auditoriaDe(cenario.linhaAuditada?.(r.json()) ?? (r.json().id as string))
      expect(todas.some((l) => l.action === 'create')).toBe(true)
      expect(todas.some((l) => l.action === 'override')).toBe(true)
    })

    it(`${fina}: a recusa não deixa nada gravado`, async () => {
      const antes = await contarLinhas(cenario.tabela)
      const alvo = await preparar(cenario, vendedor)
      const r = await chamar(vendedor, 'POST', cenario.caminho(alvo), cenario.corpo(alvo))
      expect(r.statusCode).toBe(403)
      expect(await contarLinhas(cenario.tabela)).toBe(antes)
    })
  }
})

/** O `preparo` do cenário, quando ele tem um. Sem preparo, o alvo é vazio. */
async function preparar(cenario: Cenario, cookie: string): Promise<string> {
  return cenario.preparo === undefined ? '' : cenario.preparo(cookie)
}

/**
 * Um título a PAGAR com uma parcela de R$ 100,00 — o sujeito da baixa a menor.
 *
 * A PAGAR e não a receber porque o parceiro do cenário partilhado é fornecedor,
 * e a direção é conferida contra o papel da parte.
 */
async function criarTituloParaBaixa(cookie: string): Promise<string> {
  const r = await chamar(cookie, 'POST', '/api/financial-titles', {
    direction: 'payable',
    partnerId: banco.cenario.parceiroAbacaxi,
    issuedAt: '2027-01-01',
    installments: [{ sequence: 1, dueDate: '2027-01-15', amountCents: 10_000 }],
  })
  expect(r.statusCode, r.body).toBe(201)
  const parcela = (r.json() as { installments: Array<{ id: string }> }).installments[0]?.id
  if (parcela === undefined) throw new Error('o título nasceu sem parcela')
  return parcela
}

async function contarLinhas(tabela: string): Promise<number> {
  return await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    // A tabela vem de `CENARIO`, que é literal deste arquivo — não há caminho
    // por onde um nome de fora chegue aqui.
    const { rows } = await cliente.query<{ n: string }>(`SELECT count(*) AS n FROM ${tabela}`)
    return Number(rows[0]?.n ?? 0)
  })
}

// --- 2. o 403 é da EXCEÇÃO, não do papel --------------------------------------

describe('2. o mesmo papel que é recusado com exceção escreve sem ela', () => {
  it('o vendedor sem exceção nenhuma grava a venda normal', async () => {
    // Este é o contra-caso que separa "a exceção recusou" de "o papel não
    // escreve aqui". Sem ele, um erro na matriz por caminho passaria por
    // enforcement de exceção funcionando.
    const r = await chamar(vendedor, 'POST', '/api/quotes', corpoBase())
    expect(r.statusCode, r.body).toBe(201)
    expect(r.json().totalCents).toBe(10_000)
  })

  it('venda sem exceção não escreve linha nenhuma de auditoria', async () => {
    // Auditoria que registra tudo é auditoria que ninguém lê. `action` =
    // `override` só existe quando alguém de fato furou alguma coisa.
    const r = await chamar(vendedor, 'POST', '/api/quotes', corpoBase())
    expect(r.statusCode, r.body).toBe(201)
    expect(await overridesDe(r.json().id)).toEqual([])
  })

  it('exatamente no teto NÃO é exceção — o limite é inclusivo', async () => {
    const r = await chamar(
      vendedor,
      'POST',
      '/api/quotes',
      corpoBase({ discountMode: 'general', discountPercent: 100_000 }),
    )
    expect(r.statusCode, r.body).toBe(201)
    expect(await overridesDe(r.json().id)).toEqual([])
  })

  it('item do catálogo pelo preço de tabela NÃO é exceção', async () => {
    const r = await chamar(
      vendedor,
      'POST',
      '/api/quotes',
      corpoBase({
        items: [
          {
            lineNumber: 1,
            environmentCode: SALA,
            variantId: banco.cenario.varianteAbacaxi,
            description: 'Pelo preço de tabela',
            quantity: 1,
            unit: 'UN',
            unitPriceCents: PRECO_DE_TABELA,
            discountPercent: 0,
          },
        ],
      }),
    )
    expect(r.statusCode, r.body).toBe(201)
    expect(await overridesDe(r.json().id)).toEqual([])
  })

  it('item À MÃO por qualquer preço NÃO é exceção — não há tabela a furar', async () => {
    // `variant_id` nulável é caso real e previsto pelo contrato. Exigir
    // permissão aqui transformaria "vendi um serviço avulso" em "furei o preço",
    // e o registro de auditoria viraria ruído.
    const r = await chamar(
      vendedor,
      'POST',
      '/api/quotes',
      corpoBase({
        items: [
          {
            lineNumber: 1,
            environmentCode: SALA,
            description: 'Serviço avulso',
            quantity: 1,
            unit: 'UN',
            unitPriceCents: 1,
            discountPercent: 0,
          },
        ],
      }),
    )
    expect(r.statusCode, r.body).toBe(201)
    expect(await overridesDe(r.json().id)).toEqual([])
  })
})

// --- 3. a ordem das recusas, e o 403 que fala de todas ------------------------

describe('3. 400 antes de 403, e a recusa nomeia tudo que faltou', () => {
  it('corpo inválido continua 400, mesmo pedindo exceção', async () => {
    // Inverter isto mandaria "peça autorização" para quem digitou 130% de
    // desconto — e a pessoa iria pedir.
    //
    // O cliente é um UUID BEM FORMADO que não existe nesta empresa, de propósito:
    // um `customerId` ausente pararia no validador de schema do contrato, antes
    // do handler, e o caso mediria o Fastify em vez da ordem que ele existe para
    // provar. Assim o erro nasce em `conferir()`, no mesmo handler que confere a
    // exceção logo depois.
    const r = await chamar(
      vendedor,
      'POST',
      '/api/quotes',
      corpoBase({
        discountMode: 'general',
        discountPercent: 300_000,
        customerId: randomUUID(),
      }),
    )
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().type).toBe('urn:cabinet:erro:campos-invalidos')
    expect(r.json().fields[0].path).toBe('customerId')
  })

  it('desconto acima de 100% é 400 e não 403 — papel nenhum autoriza absurdo', async () => {
    const cookie = comExcecao.get('venda:desconto-acima-do-teto') as string
    const r = await chamar(
      cookie,
      'POST',
      '/api/quotes',
      corpoBase({ discountMode: 'general', discountPercent: 1_000_001 }),
    )
    expect(r.statusCode, r.body).toBe(400)
  })

  it('as DUAS exceções de uma vez saem juntas no mesmo 403', async () => {
    // Uma por requisição faria o operador tirar o desconto, reenviar, e
    // descobrir o preço — o mesmo laço que o `fields[]` do 400 evita.
    const r = await chamar(
      vendedor,
      'POST',
      '/api/quotes',
      corpoBase({
        discountMode: 'general',
        discountPercent: 300_000,
        items: [
          {
            lineNumber: 1,
            environmentCode: SALA,
            variantId: banco.cenario.varianteAbacaxi,
            description: 'Duas exceções na mesma venda',
            quantity: 1,
            unit: 'UN',
            unitPriceCents: 1_000,
            discountPercent: 0,
          },
        ],
      }),
    )
    expect(r.statusCode, r.body).toBe(403)
    const detalhe = r.json().detail as string
    expect(detalhe).toContain('venda:desconto-acima-do-teto')
    expect(detalhe).toContain('venda:alterar-valor')
  })

  it('ter UMA das duas não basta — a que falta ainda recusa', async () => {
    const cookie = comExcecao.get('venda:desconto-acima-do-teto') as string
    const r = await chamar(
      cookie,
      'POST',
      '/api/quotes',
      corpoBase({
        discountMode: 'general',
        discountPercent: 300_000,
        items: [
          {
            lineNumber: 1,
            environmentCode: SALA,
            variantId: banco.cenario.varianteAbacaxi,
            description: 'Preço furado por quem só pode furar desconto',
            quantity: 1,
            unit: 'UN',
            unitPriceCents: 1_000,
            discountPercent: 0,
          },
        ],
      }),
    )
    expect(r.statusCode, r.body).toBe(403)
    const detalhe = r.json().detail as string
    expect(detalhe).toContain('venda:alterar-valor')
    expect(detalhe).not.toContain('venda:desconto-acima-do-teto')
  })
})

// --- 4. o PEDIDO obedece à mesma regra, e a conversão não a reexige -----------

describe('4. orçamento e pedido são a mesma política', () => {
  it('o pedido recusa a exceção pelo mesmo 403', async () => {
    // O teto é o MESMO (`Par_LimitDescCli`), e é por isso que a conferência mora
    // num arquivo só: duas cópias viram duas políticas, e a mais frouxa ganha —
    // basta orçar pelo caminho que não confere e converter.
    const r = await chamar(
      vendedor,
      'POST',
      '/api/orders',
      corpoBase({ discountMode: 'general', discountPercent: 300_000 }),
    )
    expect(r.statusCode, r.body).toBe(403)
    expect(r.json().type).toBe('urn:cabinet:erro:papel-insuficiente')
  })

  it('o pedido com a exceção grava e audita em `orders`', async () => {
    const cookie = comExcecao.get('venda:desconto-acima-do-teto') as string
    const r = await chamar(
      cookie,
      'POST',
      '/api/orders',
      corpoBase({ discountMode: 'general', discountPercent: 300_000 }),
    )
    expect(r.statusCode, r.body).toBe(201)
    const registros = await overridesDe(r.json().id)
    expect(registros.length).toBe(1)
    expect(registros[0]?.table_name).toBe('orders')
  })

  it('converter orçamento autorizado NÃO reexige a exceção de quem converte', async () => {
    // A autorização é do DOCUMENTO, e já foi dada quando ele foi gravado — está
    // no `audit_log`. Reexigi-la na conversão faria o vendedor ver o orçamento
    // aprovado pelo gerente e não conseguir fechá-lo.
    const gerente = comExcecao.get('venda:desconto-acima-do-teto') as string
    const orcamento = await chamar(
      gerente,
      'POST',
      '/api/quotes',
      corpoBase({ discountMode: 'general', discountPercent: 300_000 }),
    )
    expect(orcamento.statusCode, orcamento.body).toBe(201)

    const conversao = await app.inject({
      method: 'POST',
      url: `/api/quotes/${orcamento.json().id}/order`,
      headers: { cookie: vendedor },
    })
    expect(conversao.statusCode, conversao.body).toBe(201)
    expect(conversao.json().discountPercent).toBe(300_000)
  })
})

// --- 5. a alteração (PUT) obedece igual -------------------------------------

describe('5. o PUT confere a exceção como o POST', () => {
  it('alterar um orçamento normal para acima do teto é 403', async () => {
    const criado = await chamar(vendedor, 'POST', '/api/quotes', corpoBase())
    expect(criado.statusCode, criado.body).toBe(201)
    const id = criado.json().id

    const r = await chamar(
      vendedor,
      'PUT',
      `/api/quotes/${id}`,
      corpoBase({ discountMode: 'general', discountPercent: 300_000 }),
    )
    expect(r.statusCode, r.body).toBe(403)

    // E o documento continua como estava: o 403 sai antes do UPDATE, e o
    // `onSend` faz ROLLBACK porque 403 não é 2xx.
    const depois = await app.inject({
      method: 'GET',
      url: `/api/quotes/${id}`,
      headers: { cookie: vendedor },
    })
    expect(depois.json().discountPercent).toBe(0)
  })

  it('com a exceção, o PUT grava e audita a alteração', async () => {
    const cookie = comExcecao.get('venda:desconto-acima-do-teto') as string
    const criado = await chamar(cookie, 'POST', '/api/quotes', corpoBase())
    const id = criado.json().id
    expect(await overridesDe(id)).toEqual([])

    const r = await chamar(
      cookie,
      'PUT',
      `/api/quotes/${id}`,
      corpoBase({ discountMode: 'general', discountPercent: 300_000 }),
    )
    expect(r.statusCode, r.body).toBe(200)
    expect((await overridesDe(id)).length).toBe(1)
  })
})
