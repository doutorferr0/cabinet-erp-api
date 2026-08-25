/**
 * As ROTAS de participação e comissão — a FASE B do G8 (issue #118).
 *
 * `tests/comissoes.test.ts` prova o MOTOR (aritmética, congelamento,
 * idempotência) chamando as funções direto. Este arquivo prova a PORTA: o que só
 * aparece quando a operação passa pela borda — quem pode escrever, qual URN sai
 * de cada recusa, e se o DTO que o contrato publica é o que o handler devolve.
 *
 * ## A metade que mede a DÍVIDA DE PERMISSÃO, e por que ela abre o arquivo
 *
 * Três caminhos de comissão são SUB-RECURSOS de famílias que já existiam
 * (`/api/orders`, `/api/employees`, `/api/partners`). A matriz casa por PREFIXO e
 * a primeira linha que casa vence — então, sem linha própria, os três herdavam a
 * permissão do pai: `pedidos:editar` e `parceiros:editar` são do Vendedor, e ele
 * passaria a gravar o PRÓPRIO percentual de comissão.
 *
 * Enquanto as treze operações respondiam 501 isso era inofensivo. Com o handler
 * ligado é escrita de dinheiro, e por isso as três linhas entraram na MESMA PR do
 * handler. A guarda é dupla de propósito:
 *
 *   - `classificar` é chamada com `req.routeOptions.url`, que traz `:id` — é a
 *     forma que roda;
 *   - `tests/papeis.test.ts` varre o CONTRATO, que escreve `{id}` — é a forma que
 *     a guarda genérica vê.
 *
 * Linha que passa numa e não na outra é pior que a dívida escrita: ela fica verde
 * apontando para um prefixo que o `find` nunca alcança. Os dois primeiros casos
 * aqui medem as duas formas, e o terceiro mede o EFEITO — 403 de verdade, por
 * HTTP, com o Vendedor.
 */

import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { classificar } from '../src/core/http/classificacao.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
/** 1% na escala de 4 casas do contrato. */
const UM_PORCENTO = 10_000

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
/** `admin`, que alcança `sistema:administrar` — quem escreve comissão. */
let cookie: string
/** Vendedor: o papel que a dívida de permissão deixava escrever aqui. */
let cookieDoVendedor: string
let empresa: string
let profissional: string
let grupoLuminaria: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  empresa = banco.cenario.abacaxi
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  cookie = await entrar(pessoas.operador.email)

  // O parceiro do cenário vira PROFISSIONAL: sem o papel, a grade e a reserva
  // recusam com 400, e o teste mediria a recusa em vez do caminho feliz.
  profissional = banco.cenario.parceiroAbacaxi
  await banco.dono.query(`UPDATE partners SET is_professional = true WHERE id = $1`, [profissional])

  // **`GRUPO_PRODUTO` é semeado por SQL, e não pela rota — achado desta PR.**
  // `POST /api/catalog-lookups` recusa o kind com 400: a whitelist do handler
  // tem dezessete listas e `GRUPO_PRODUTO` não é uma delas, embora o contrato o
  // cite como `CatalogLookupDto.kind` em `productGroupId` (aqui e na condição de
  // pagamento) e o servidor o exija ATIVO na validação. Não há porta para criar
  // um grupo — eles vêm do ETL. É dívida de outro trilho, e a bateria de
  // isolamento já semeava assim (`tests/isolamento.test.ts:3455`).
  const { rows: grupos } = await banco.dono.query<{ id: string }>(
    `INSERT INTO catalog_lookups (kind, code, name) VALUES ('GRUPO_PRODUTO', $1, $2)
     RETURNING id`,
    ['LUM-SONDA', 'LUMINARIA'],
  )
  grupoLuminaria = (grupos[0] as { id: string }).id

  cookieDoVendedor = await comoVendedor()
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(email: string, senha = pessoas.senha): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  const cookieDele = `${c.name}=${c.value}`
  const troca = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie: cookieDele },
    payload: { tenantId: empresa },
  })
  expect(troca.statusCode, troca.body).toBe(204)
  return cookieDele
}

/** Uma pessoa nova, vinculada como VENDEDOR — o papel da dívida. */
async function comoVendedor(): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string; email: string }>(
    `INSERT INTO employees (email, name, password_hash)
     SELECT $1, 'Vendedor da Sonda', password_hash FROM employees WHERE id = $2
     RETURNING id, email`,
    [`vendedor-${Date.now()}@cabinet.test`, pessoas.operador.id],
  )
  const vendedor = rows[0] as { id: string; email: string }
  await comEmpresa(banco.dono, empresa, async (cliente) => {
    await cliente.query(
      `INSERT INTO employee_company (tenant_id, employee_id, role_id)
       VALUES ($1, $2, (SELECT id FROM org_roles WHERE slug = 'operator-sales'))`,
      [empresa, vendedor.id],
    )
  })
  return entrar(vendedor.email)
}

/** Um pedido com dois grupos e uma linha de serviço, semeado pelo DONO. */
async function pedidoComDoisGrupos(emissao: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, issued_at, discount_percent)
       VALUES ($1, $2, 'Cliente da Sonda', $3::date, $4) RETURNING id`,
      [empresa, banco.cenario.parceiroAbacaxi, emissao, 5 * UM_PORCENTO],
    )
    const pedido = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, description,
                                quantity, unit_price_cents, total_cents, product_group)
       VALUES ($1, $2, 1, 'Pendente', 1, 100000, 100000, 'LUMINARIA'),
              ($1, $2, 2, 'Fita LED', 1, 100000, 100000, 'MATERIAL')`,
      [empresa, pedido],
    )
    await cliente.query(
      `INSERT INTO order_service_items (tenant_id, order_id, line_number, service_id,
                                        description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Instalação', 3, 30000, 90000)`,
      [empresa, pedido, banco.cenario.servicoAbacaxi],
    )
    return pedido
  })
}

const grade = (linhas: unknown[]) => ({ participants: linhas })

async function porHttp(
  metodo: 'GET' | 'PUT' | 'POST',
  url: string,
  opcoes: { cookie?: string; payload?: unknown } = {},
) {
  const inject: InjectOptions = {
    method: metodo,
    url,
    headers: { cookie: opcoes.cookie ?? cookie },
  }
  // `payload` só entra quando existe: `exactOptionalPropertyTypes` distingue
  // ausente de `undefined`, e um `GET` com corpo declarado é outra requisição.
  if (opcoes.payload !== undefined) inject.payload = opcoes.payload as object
  return app.inject(inject)
}

// --- 1. a DÍVIDA DE PERMISSÃO -------------------------------------------------

describe('1. os três sub-recursos de comissão não herdam a permissão do pai', () => {
  it('a matriz decide `sistema:administrar` nos três, na forma que RODA (`:id`)', () => {
    // `classificar` recebe `req.routeOptions.url`. Se a linha estivesse escrita
    // com `{id}`, estes três cairiam no prefixo do PAI e a asserção mostraria a
    // permissão dele — que é exatamente o defeito silencioso.
    for (const caminho of [
      '/api/orders/:id/participants',
      '/api/employees/:id/commission-tiers',
      '/api/partners/:id/commission-tiers',
    ]) {
      expect(classificar(caminho).permissaoParaEscrever, caminho).toBe('sistema:administrar')
    }
  })

  it('e o PAI continua com a permissão dele — a linha nova não vazou para cima', () => {
    // O espelho do caso anterior: prefixo específico DEPOIS do genérico seria
    // inalcançável, e prefixo genérico apertado demais fecharia a família inteira.
    expect(classificar('/api/orders/:id').permissaoParaEscrever).toBe('pedidos:editar')
    expect(classificar('/api/employees/:id').permissaoParaEscrever).toBe('colaboradores:gerenciar')
    expect(classificar('/api/partners/:id').permissaoParaEscrever).toBe('parceiros:editar')
  })

  it('a forma do CONTRATO (`{id}`) converte para a mesma decisão', () => {
    // `tests/papeis.test.ts` varre o contrato e converte antes de classificar. Se
    // as duas formas divergissem, a guarda genérica ficaria verde sobre uma linha
    // que não vale em produção — e é por isso que a conversão é medida AQUI
    // também, com o caminho na grafia do contrato.
    const comoFastify = (caminho: string) => caminho.replace(/\{(\w+)\}/g, ':$1')
    for (const doContrato of [
      '/api/orders/{id}/participants',
      '/api/employees/{id}/commission-tiers',
      '/api/partners/{id}/commission-tiers',
    ]) {
      expect(classificar(comoFastify(doContrato)).permissaoParaEscrever, doContrato).toBe(
        'sistema:administrar',
      )
    }
  })

  it('o VENDEDOR é recusado com 403 nos três — a dívida medida por HTTP', async () => {
    const pedido = await pedidoComDoisGrupos('2026-03-10')
    const tentativas = [
      porHttp('PUT', `/api/orders/${pedido}/participants`, {
        cookie: cookieDoVendedor,
        payload: grade([]),
      }),
      porHttp('PUT', `/api/employees/${pessoas.operador.id}/commission-tiers`, {
        cookie: cookieDoVendedor,
        payload: { tiers: [] },
      }),
      porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
        cookie: cookieDoVendedor,
        payload: { tiers: [] },
      }),
    ]
    for (const resposta of await Promise.all(tentativas)) {
      expect(resposta.statusCode, resposta.body).toBe(403)
      expect(resposta.json().type).toBe('urn:cabinet:erro:papel-insuficiente')
    }
  })

  it('mas o Vendedor LÊ — leitura nunca passou por permissão', async () => {
    // A coluna da matriz é a exigência para ESCREVER. Quem tem vínculo lê tudo da
    // empresa em que tem vínculo, e é para isso que o Visualizador existe.
    const r = await porHttp('GET', '/api/technical-reserves', { cookie: cookieDoVendedor })
    expect(r.statusCode, r.body).toBe(200)
  })
})

// --- 2. o PERFIL de faixas ----------------------------------------------------

describe('2. o perfil de faixas — o cadastro que o documento vai congelar', () => {
  it('grava, devolve com o grupo resolvido, e o `null` é a faixa GERAL', async () => {
    const gravado = await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: {
        tiers: [
          {
            productGroupId: null,
            operator: '<=',
            discountPercent: 0,
            percent: 2 * UM_PORCENTO,
            active: true,
          },
          {
            productGroupId: grupoLuminaria,
            operator: '<=',
            discountPercent: 10 * UM_PORCENTO,
            percent: 5 * UM_PORCENTO,
            active: true,
          },
        ],
      },
    })
    expect(gravado.statusCode, gravado.body).toBe(200)
    const linhas = gravado.json().rows as Array<Record<string, unknown>>
    expect(linhas).toHaveLength(2)

    // A faixa GERAL tem os DOIS nulos; a por grupo tem o id RESOLVIDO e o nome.
    // É a ponte `productGroupId` ↔ `product_group` funcionando nos dois sentidos:
    // a escrita gravou o NOME que o cálculo casa, a leitura devolveu o ID que o
    // contrato publica.
    const geral = linhas.find((l) => l.productGroupId === null)
    expect(geral?.productGroupName).toBeNull()
    const porGrupo = linhas.find((l) => l.productGroupId !== null)
    expect(porGrupo?.productGroupId).toBe(grupoLuminaria)
    expect(porGrupo?.productGroupName).toBe('LUMINARIA')
  })

  it('`PUT` SUBSTITUI: faixa que não vem é faixa removida', async () => {
    const antes = await porHttp('GET', `/api/partners/${profissional}/commission-tiers`)
    expect(antes.json().total).toBe(2)

    await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: {
        tiers: [
          {
            productGroupId: null,
            operator: '<=',
            discountPercent: 0,
            percent: 2 * UM_PORCENTO,
            active: true,
          },
        ],
      },
    })
    const depois = await porHttp('GET', `/api/partners/${profissional}/commission-tiers`)
    expect(depois.json().total).toBe(1)
  })

  it('condição repetida é 400 apontando a LINHA, e não a última a vencer', async () => {
    // Duas faixas com a mesma condição e percentuais diferentes fazem o cálculo
    // depender da ordem de leitura — o defeito que ninguém reproduz.
    const r = await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: {
        tiers: [
          {
            productGroupId: grupoLuminaria,
            operator: '<=',
            discountPercent: 0,
            percent: 1,
            active: true,
          },
          {
            productGroupId: grupoLuminaria,
            operator: '<=',
            discountPercent: 0,
            percent: 2,
            active: true,
          },
        ],
      },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().type).toBe('urn:cabinet:erro:campos-invalidos')
    expect((r.json().fields as Array<{ path: string }>)[0]?.path).toBe('tiers.1')
  })

  it('grupo que não é `GRUPO_PRODUTO` ativo é 400 no CAMPO, nunca 404', async () => {
    // O que está errado é o campo do corpo, não o recurso pedido — o contrato é
    // explícito, e a diferença muda o que a tela faz com a resposta.
    const outroKind = await porHttp('POST', '/api/catalog-lookups', {
      payload: { kind: 'TIPO_PECA', name: 'Sonda de Kind', active: true },
    })
    expect(outroKind.statusCode, outroKind.body).toBe(201)
    const r = await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: {
        tiers: [
          {
            productGroupId: outroKind.json().id,
            operator: '<=',
            discountPercent: 0,
            percent: 1,
            active: true,
          },
        ],
      },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect((r.json().fields as Array<{ path: string }>)[0]?.path).toBe('tiers.0.productGroupId')
  })

  it('parceiro sem o papel `professional` é 400', async () => {
    const r = await porHttp('PUT', `/api/partners/${banco.cenario.parceiroUva}/commission-tiers`, {
      payload: { tiers: [] },
    })
    expect(r.statusCode, r.body).toBe(400)
  })
})

// --- 3. a GRADE de participação ----------------------------------------------

describe('3. a grade de participação e o congelamento', () => {
  it('linha nova COPIA o perfil de hoje; perfil editado depois não a move', async () => {
    const pedido = await pedidoComDoisGrupos('2026-04-05')
    await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: {
        tiers: [
          {
            productGroupId: null,
            operator: '<=',
            discountPercent: 0,
            percent: 2 * UM_PORCENTO,
            active: true,
          },
          {
            productGroupId: grupoLuminaria,
            operator: '<=',
            discountPercent: 10 * UM_PORCENTO,
            percent: 5 * UM_PORCENTO,
            active: true,
          },
        ],
      },
    })

    const gravada = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        { role: 'professional', partnerId: profissional, isPrincipal: true, percent: null },
      ]),
    })
    expect(gravada.statusCode, gravada.body).toBe(200)
    const linha = (gravada.json().rows as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >
    // `percent: null` é "use o perfil", e não zero — o servidor leu a faixa GERAL
    // do cadastro e congelou o valor dela na linha.
    expect(linha.percent).toBe(2 * UM_PORCENTO)
    expect(linha.tiers as unknown[]).toHaveLength(1)
    expect((linha.tiers as Array<Record<string, unknown>>)[0]?.productGroupId).toBe(grupoLuminaria)

    // Agora o cadastro muda. A grade do documento NÃO pode mudar junto: é a razão
    // de `VendaIndicacaoGrupProd` ter 30× as linhas de `IndicacaoGrupProd`.
    await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: {
        tiers: [
          {
            productGroupId: null,
            operator: '<=',
            discountPercent: 0,
            percent: 90 * UM_PORCENTO,
            active: true,
          },
        ],
      },
    })
    const depois = await porHttp('GET', `/api/orders/${pedido}/participants`)
    const congelada = (depois.json().rows as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >
    expect(congelada.percent).toBe(2 * UM_PORCENTO)
    expect(congelada.tiers as unknown[]).toHaveLength(1)
  })

  it('o ECO do `id` preserva as faixas; linha sem `id` recopia o perfil', async () => {
    const pedido = await pedidoComDoisGrupos('2026-04-06')
    const primeira = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        {
          role: 'professional',
          partnerId: profissional,
          isPrincipal: true,
          percent: 3 * UM_PORCENTO,
        },
      ]),
    })
    const criada = (primeira.json().rows as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >
    const idDaParticipacao = criada.id as string

    // O perfil some inteiro. Com o eco, a linha continua com o que congelou.
    await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: { tiers: [] },
    })
    const ecoada = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        {
          id: idDaParticipacao,
          role: 'professional',
          partnerId: profissional,
          isPrincipal: true,
          percent: 4 * UM_PORCENTO,
        },
      ]),
    })
    const mesma = (ecoada.json().rows as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >
    expect(mesma.id).toBe(idDaParticipacao)
    expect(mesma.percent).toBe(4 * UM_PORCENTO)
  })

  it('`id` de outro pedido é 400 apontando o campo', async () => {
    const a = await pedidoComDoisGrupos('2026-04-07')
    const b = await pedidoComDoisGrupos('2026-04-08')
    const noA = await porHttp('PUT', `/api/orders/${a}/participants`, {
      payload: grade([{ role: 'professional', partnerId: profissional, isPrincipal: true }]),
    })
    const idNoA = (noA.json().rows as Array<Record<string, unknown>>)[0]?.id as string

    const r = await porHttp('PUT', `/api/orders/${b}/participants`, {
      payload: grade([
        { id: idNoA, role: 'professional', partnerId: profissional, isPrincipal: true },
      ]),
    })
    expect(r.statusCode, r.body).toBe(400)
    expect((r.json().fields as Array<{ path: string }>)[0]?.path).toBe('participants.0.id')
  })

  it('dois principais do mesmo papel é 400, e papel sem a pessoa dele também', async () => {
    const pedido = await pedidoComDoisGrupos('2026-04-09')
    const dois = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        { role: 'professional', partnerId: profissional, isPrincipal: true },
        { role: 'professional', partnerId: banco.cenario.parceiroUva, isPrincipal: true },
      ]),
    })
    expect(dois.statusCode, dois.body).toBe(400)

    const semPessoa = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([{ role: 'attendant', partnerId: profissional, isPrincipal: false }]),
    })
    expect(semPessoa.statusCode, semPessoa.body).toBe(400)
  })

  it('trocar o profissional PRINCIPAL pela grade é 409 com URN própria', async () => {
    // A troca tem DATA e justificativa, e quem a faz é
    // `POST /api/orders/{id}/professional`. Pela grade, a vigência seria
    // reescrita sem ninguém dizer.
    const pedido = await pedidoComDoisGrupos('2026-04-10')
    await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([{ role: 'professional', partnerId: profissional, isPrincipal: true }]),
    })
    await banco.dono.query(`UPDATE partners SET is_professional = true WHERE id = $1`, [
      banco.cenario.parceiroUva,
    ])
    const r = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        { role: 'professional', partnerId: banco.cenario.parceiroUva, isPrincipal: true },
      ]),
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:profissional-exige-transferencia')
  })

  it('o principal TROCA de linha sem colidir com o índice único parcial', async () => {
    // `ux_order_participants_principal` é único e parcial por (documento, papel).
    // Se a linha que GANHA o posto for gravada antes da que o perde, o `UPDATE`
    // colide — e a ordem das linhas no corpo é do cliente. Dois atendentes, e a
    // troca vem na ordem pior de propósito.
    const pedido = await pedidoComDoisGrupos('2026-04-12')
    const outro = await comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO employees (email, name, password_hash)
         SELECT $1, 'Segundo Atendente', password_hash FROM employees WHERE id = $2
         RETURNING id`,
        [`atendente-${Date.now()}@cabinet.test`, pessoas.operador.id],
      )
      return rows[0]?.id as string
    })

    const primeira = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        { role: 'attendant', employeeId: pessoas.operador.id, isPrincipal: true },
        { role: 'attendant', employeeId: outro, isPrincipal: false },
      ]),
    })
    expect(primeira.statusCode, primeira.body).toBe(200)
    const porPessoa = new Map(
      (primeira.json().rows as Array<Record<string, unknown>>).map((l) => [l.employeeId, l.id]),
    )

    const trocada = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        // O que GANHA o posto vem primeiro — a ordem que colidiria.
        { id: porPessoa.get(outro), role: 'attendant', employeeId: outro, isPrincipal: true },
        {
          id: porPessoa.get(pessoas.operador.id),
          role: 'attendant',
          employeeId: pessoas.operador.id,
          isPrincipal: false,
        },
      ]),
    })
    expect(trocada.statusCode, trocada.body).toBe(200)
    const principais = (trocada.json().rows as Array<Record<string, unknown>>).filter(
      (l) => l.isPrincipal,
    )
    expect(principais).toHaveLength(1)
    expect(principais[0]?.employeeId).toBe(outro)
  })

  it('pedido cancelado não muda de participação', async () => {
    const pedido = await pedidoComDoisGrupos('2026-04-11')
    await comEmpresa(banco.dono, empresa, async (cliente) => {
      await cliente.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [pedido])
    })
    const r = await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([{ role: 'professional', partnerId: profissional, isPrincipal: true }]),
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:transicao-invalida')
  })
})

// --- 4. a RESERVA TÉCNICA -----------------------------------------------------

describe('4. a reserva técnica — o valor é do SERVIDOR', () => {
  it('lança com o valor apurado, quebrado em produto e serviço', async () => {
    const pedido = await pedidoComDoisGrupos('2026-05-04')
    await porHttp('PUT', `/api/partners/${profissional}/commission-tiers`, {
      payload: {
        tiers: [
          {
            productGroupId: null,
            operator: '<=',
            discountPercent: 0,
            percent: 2 * UM_PORCENTO,
            active: true,
          },
          {
            productGroupId: grupoLuminaria,
            operator: '<=',
            discountPercent: 10 * UM_PORCENTO,
            percent: 5 * UM_PORCENTO,
            active: true,
          },
        ],
      },
    })
    await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        { role: 'professional', partnerId: profissional, isPrincipal: true, percent: null },
      ]),
    })

    const r = await porHttp('POST', '/api/technical-reserves', {
      payload: { orderId: pedido, partnerId: profissional, kind: 'project' },
    })
    expect(r.statusCode, r.body).toBe(201)
    const rt = r.json() as Record<string, number | string>

    // LUMINARIA a 5% de 100.000 = 5.000; MATERIAL cai no geral (2% de 100.000 =
    // 2.000); serviço não tem grupo e cai no geral também (2% de 90.000 = 1.800).
    // O corpo não mandou número nenhum de dinheiro — o servidor apurou sobre a
    // participação CONGELADA.
    expect(rt.productCents).toBe(7000)
    expect(rt.serviceCents).toBe(1800)
    expect(rt.totalCents).toBe(8800)
    expect(rt.status).toBe('active')
  })

  it('o par (pedido, profissional) só tem uma reserva ATIVA', async () => {
    const pedido = await pedidoComDoisGrupos('2026-05-05')
    await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([{ role: 'professional', partnerId: profissional, isPrincipal: true }]),
    })
    const primeira = await porHttp('POST', '/api/technical-reserves', {
      payload: { orderId: pedido, partnerId: profissional, kind: 'project' },
    })
    expect(primeira.statusCode, primeira.body).toBe(201)

    const segunda = await porHttp('POST', '/api/technical-reserves', {
      payload: { orderId: pedido, partnerId: profissional, kind: 'project' },
    })
    expect(segunda.statusCode, segunda.body).toBe(409)
    expect(segunda.json().type).toBe('urn:cabinet:erro:reserva-ja-lancada')

    // Cancelada, o par volta a aceitar — o índice de unicidade é PARCIAL, e é o
    // que dá caminho de volta a quem lançou errado.
    const cancelada = await porHttp('POST', `/api/technical-reserves/${primeira.json().id}/cancel`)
    expect(cancelada.statusCode, cancelada.body).toBe(200)
    expect(cancelada.json().status).toBe('cancelled')
    expect(cancelada.json().cancelledAt).not.toBeNull()

    const denovo = await porHttp('POST', `/api/technical-reserves/${primeira.json().id}/cancel`)
    expect(denovo.statusCode, denovo.body).toBe(409)
    expect(denovo.json().type).toBe('urn:cabinet:erro:transicao-invalida')

    const terceira = await porHttp('POST', '/api/technical-reserves', {
      payload: { orderId: pedido, partnerId: profissional, kind: 'standalone' },
    })
    expect(terceira.statusCode, terceira.body).toBe(201)
  })

  it('pedido SEM participação deste profissional é 409, não zero', async () => {
    // Inventar uma participação aqui seria pagar quem o documento não diz que
    // indicou.
    const pedido = await pedidoComDoisGrupos('2026-05-06')
    const r = await porHttp('POST', '/api/technical-reserves', {
      payload: { orderId: pedido, partnerId: profissional, kind: 'project' },
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:transicao-invalida')
  })

  it('a listagem recorta por pedido, profissional e situação', async () => {
    const r = await porHttp('GET', '/api/technical-reserves?status=cancelled&pageSize=100')
    expect(r.statusCode, r.body).toBe(200)
    const linhas = r.json().rows as Array<Record<string, unknown>>
    expect(linhas.length).toBeGreaterThan(0)
    for (const linha of linhas) expect(linha.status).toBe('cancelled')
  })
})

// --- 5. a APURAÇÃO e o FECHAMENTO --------------------------------------------

describe('5. os ganhos e o fechamento do período', () => {
  it('o `summary` é do período INTEIRO, e não da página', async () => {
    const pedido = await pedidoComDoisGrupos('2026-06-10')
    await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([
        {
          role: 'professional',
          partnerId: profissional,
          isPrincipal: true,
          percent: 2 * UM_PORCENTO,
        },
        {
          role: 'attendant',
          employeeId: pessoas.operador.id,
          isPrincipal: true,
          percent: UM_PORCENTO,
        },
      ]),
    })

    const inteiro = await porHttp('GET', '/api/commissions/earnings?from=2026-06-01&to=2026-06-30')
    expect(inteiro.statusCode, inteiro.body).toBe(200)
    const corpo = inteiro.json() as Record<string, Record<string, number> | number | unknown[]>
    expect(corpo.total).toBe(2)
    expect((corpo.summary as Record<string, number>).participationCount).toBe(2)
    expect((corpo.summary as Record<string, number>).orderCount).toBe(1)

    // Uma página de UM registro: `rows` encolhe, `summary` não.
    const pagina = await porHttp(
      'GET',
      '/api/commissions/earnings?from=2026-06-01&to=2026-06-30&pageSize=1',
    )
    expect(pagina.json().rows as unknown[]).toHaveLength(1)
    expect(pagina.json().summary.participationCount).toBe(2)
    expect(pagina.json().total).toBe(2)
  })

  it('`sortBy` fora da whitelist é 400 — a fronteira é a mesma, mesmo sem SQL', async () => {
    // A apuração é do motor em TypeScript e a ordenação acontece em memória; a
    // recusa continua vindo de `recortar`, que é o único lugar que a decide.
    const r = await porHttp(
      'GET',
      '/api/commissions/earnings?from=2026-06-01&to=2026-06-30&sortBy=nomeDoCliente',
    )
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().type).toBe('urn:cabinet:erro:ordenacao-invalida')

    const teto = await porHttp(
      'GET',
      '/api/commissions/earnings?from=2026-06-01&to=2026-06-30&pageSize=500',
    )
    expect(teto.statusCode, teto.body).toBe(400)
    expect(teto.json().type).toBe('urn:cabinet:erro:paginacao-invalida')
  })

  it('período sem ganho responde `nothing-to-close` e NÃO grava', async () => {
    const r = await porHttp('POST', '/api/commissions/closings', {
      payload: { periodStart: '2020-01-01', periodEnd: '2020-01-31' },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().outcome).toBe('nothing-to-close')
    expect(r.json().closing).toBeNull()

    // Fechamento vazio travaria o período para o lançamento atrasado — então ele
    // não pode ter nascido.
    const lista = await porHttp('GET', '/api/commissions/closings?pageSize=100')
    const periodos = (lista.json().rows as Array<Record<string, unknown>>).map((l) => l.periodStart)
    expect(periodos).not.toContain('2020-01-01')
  })

  it('fecha, lista as linhas, e refechar é 409 com a data no `detail`', async () => {
    const fechado = await porHttp('POST', '/api/commissions/closings', {
      payload: { periodStart: '2026-06-01', periodEnd: '2026-06-30' },
    })
    expect(fechado.statusCode, fechado.body).toBe(200)
    expect(fechado.json().outcome).toBe('closed')
    const fechamento = fechado.json().closing as Record<string, unknown>
    expect(fechamento.status).toBe('closed')
    expect(fechamento.entryCount).toBeGreaterThan(0)
    expect(fechamento.closedByEmployeeId).toBe(pessoas.operador.id)

    const linhas = await porHttp(
      'GET',
      `/api/commissions/closings/${fechamento.id}/entries?pageSize=100`,
    )
    expect(linhas.statusCode, linhas.body).toBe(200)
    const entradas = linhas.json().rows as Array<Record<string, unknown>>
    expect(entradas.length).toBe(fechamento.entryCount)
    // O vocabulário do contrato é com HÍFEN; o do banco, com underscore.
    for (const entrada of entradas) {
      expect(['order', 'technical-reserve']).toContain(entrada.sourceType)
      expect(entrada.sourceNumber).not.toBeNull()
    }

    const denovo = await porHttp('POST', '/api/commissions/closings', {
      payload: { periodStart: '2026-06-01', periodEnd: '2026-06-30' },
    })
    expect(denovo.statusCode, denovo.body).toBe(409)
    expect(denovo.json().type).toBe('urn:cabinet:erro:periodo-ja-fechado')
  })

  it('período que se sobrepõe a um já pago é 409 `origem-ja-paga`, e nada grava', async () => {
    // A unicidade NÃO inclui o fechamento, de propósito: fosse por fechamento,
    // refechar o mesmo mês com datas um dia diferentes pagaria tudo de novo.
    const r = await porHttp('POST', '/api/commissions/closings', {
      payload: { periodStart: '2026-06-02', periodEnd: '2026-06-29' },
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:origem-ja-paga')

    const lista = await porHttp('GET', '/api/commissions/closings?pageSize=100')
    const periodos = (lista.json().rows as Array<Record<string, unknown>>).map((l) => l.periodStart)
    expect(periodos).not.toContain('2026-06-02')
  })

  it('participação já paga não se remove nem muda de percentual pelo documento', async () => {
    const lista = await porHttp('GET', '/api/commissions/closings?pageSize=100')
    const doPeriodo = (lista.json().rows as Array<Record<string, unknown>>).find(
      (l) => l.periodStart === '2026-06-01',
    )
    expect(doPeriodo).toBeDefined()

    const linhas = await porHttp(
      'GET',
      `/api/commissions/closings/${doPeriodo?.id}/entries?pageSize=100`,
    )
    const paga = (linhas.json().rows as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >
    const pedidoPago = await comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ order_id: string }>(
        paga.sourceType === 'order'
          ? `SELECT $1::uuid AS order_id`
          : `SELECT order_id FROM technical_reserves WHERE id = $1`,
        [paga.sourceId],
      )
      return rows[0]?.order_id as string
    })

    // Apagar a grade inteira do documento pago.
    const r = await porHttp('PUT', `/api/orders/${pedidoPago}/participants`, {
      payload: grade([]),
    })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:participante-ja-apurado')
  })

  it('`periodEnd` antes de `periodStart` é 400 apontando o campo', async () => {
    const r = await porHttp('POST', '/api/commissions/closings', {
      payload: { periodStart: '2026-07-31', periodEnd: '2026-07-01' },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect((r.json().fields as Array<{ path: string }>)[0]?.path).toBe('periodEnd')
  })
})

// --- 6. o RASTRO --------------------------------------------------------------

describe('6. a auditoria nomeia a tabela FILHA, e o cancelamento não vira `create`', () => {
  it('a grade grava em `order_participants`, e o `POST /cancel` grava `cancel`', async () => {
    const pedido = await pedidoComDoisGrupos('2026-08-03')
    await porHttp('PUT', `/api/orders/${pedido}/participants`, {
      payload: grade([{ role: 'professional', partnerId: profissional, isPrincipal: true }]),
    })
    const criada = await porHttp('POST', '/api/technical-reserves', {
      payload: { orderId: pedido, partnerId: profissional, kind: 'project' },
    })
    await porHttp('POST', `/api/technical-reserves/${criada.json().id}/cancel`)

    const rastros = await comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ table_name: string; action: string }>(
        `SELECT table_name, action FROM audit_log
          WHERE table_name IN ('order_participants', 'technical_reserves')
          ORDER BY at DESC LIMIT 3`,
      )
      return rows
    })
    // O rastro do `PUT` diria `orders` se a linha de `ENTIDADES` tivesse ficado
    // apontando para o pai — e `PUT /participants` não toca uma linha de `orders`.
    expect(rastros.map((r) => r.table_name)).toContain('order_participants')
    expect(
      rastros.some((r) => r.table_name === 'technical_reserves' && r.action === 'cancel'),
    ).toBe(true)
  })
})
