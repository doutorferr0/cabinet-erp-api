/**
 * `audit_log` — que a escrita acontece, que ela é FIEL, e que ela não é opcional.
 *
 * A tabela existia desde a `0001` com o pacote de isolamento inteiro e zero
 * linhas (achado 1 da issue #95). Uma bateria que só provasse "escreveu" não
 * mediria o que interessa: rastro existe para ser lido depois de o dado ter
 * mudado, então o que se prova aqui é o CONTEÚDO — ator, empresa, entidade, ação
 * — e as três formas de ele mentir:
 *
 *   1. **rastro fantasma**: escrita recusada que deixa registro do que não
 *      aconteceu (casos de 400/404/409);
 *   2. **verbo errado**: `POST /quotes/{id}/cancel` gravado como `create`,
 *      que é a leitura invertida do que houve;
 *   3. **rastro pulado**: mutação que commita sem registro. É o caso da prova
 *      negativa, e é o único jeito de saber que o mecanismo não é decorativo.
 *
 * E o rastro é dado POR EMPRESA como qualquer outro: o de uma não aparece na
 * outra, e isso é o RLS da própria tabela, não um `WHERE` deste arquivo.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ENTIDADES,
  entidadeDoCaminho,
  restoDepoisDoPrefixo,
} from '../src/core/auditoria/entidades.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco, vincular } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

/** Um ambiente qualquer: `code` é id de `catalog_lookups`, sem FK para lá. */
const SALA = '33333333-3333-4333-8333-333333333333'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

type Linha = {
  tenant_id: string
  employee_id: string | null
  table_name: string
  row_id: string | null
  action: string
  payload: Record<string, unknown>
  at: Date
}

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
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

/**
 * O log da empresa, lido pelo caminho normal — `comEmpresa`, com o GUC.
 *
 * Ler como DONO não escapa da política: `audit_log` tem `FORCE ROW LEVEL
 * SECURITY` e o dono também é submetido. Sem declarar empresa, esta consulta
 * devolveria zero linhas e todo caso deste arquivo ficaria verde por engano.
 */
async function rastrosDe(empresa: string): Promise<Linha[]> {
  const { rows } = await comEmpresa(banco.dono, empresa, (cliente) =>
    cliente.query<Linha>('SELECT * FROM audit_log ORDER BY at, table_name'),
  )
  return rows
}

/** Só o que entrou DEPOIS de um marco. Os casos dividem o mesmo banco. */
async function rastrosDesde(empresa: string, marco: number): Promise<Linha[]> {
  return (await rastrosDe(empresa)).slice(marco)
}

async function quantosRastros(empresa: string): Promise<number> {
  return (await rastrosDe(empresa)).length
}

let seq = 0
/** `document` é UNIQUE no grupo, e os casos compartilham banco. */
function documento(): string {
  seq += 1
  return String(70_000_000_000_000 + seq).padStart(14, '0')
}

function corpoDeParceiro(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    document: documento(),
    legalName: 'Auditada LTDA',
    tradeName: 'Auditada',
    isCustomer: true,
    isSupplier: false,
    isProfessional: false,
    email: 'auditada@cabinet.test',
    code: null,
    paymentTerms: null,
    active: true,
    ...extra,
  }
}

// --- 1. o rastro básico: quem, onde, o quê, qual ação -------------------------

describe('mutação de domínio vira linha em audit_log', () => {
  it('criar parceiro grava ator, empresa, entidade, linha e ação', async () => {
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: corpoDeParceiro(),
    })
    expect(r.statusCode, r.body).toBe(201)
    const criado = r.json() as { id: string }

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    const rastro = novos[0] as Linha
    expect(rastro.tenant_id).toBe(banco.cenario.abacaxi)
    expect(rastro.employee_id).toBe(pessoas.operador.id)
    expect(rastro.table_name).toBe('partners')
    // O id não está no CAMINHO de uma criação — sai do corpo da resposta. É o
    // que faz os caminhos de criação nascerem auditados sem linha em cada
    // handler, e é a metade do mecanismo que mais depende de prova.
    expect(rastro.row_id).toBe(criado.id)
    expect(rastro.action).toBe('create')
    expect(rastro.payload).toMatchObject({
      op: 'CreatePartner',
      method: 'POST',
      path: '/api/partners',
      status: 201,
    })
    // O corpo do pedido NÃO viaja: `audit_log` é append-only por `GRANT`, então
    // nada aqui pode ser corrigido nem apagado depois. Um `legalName` gravado
    // aqui ficaria fora do alcance de qualquer pedido de exclusão.
    expect(JSON.stringify(rastro.payload)).not.toContain('Auditada')
  })

  it('atualizar grava `update` com o id do caminho', async () => {
    const criado = await criarParceiro()
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: corpoDeParceiro({ document: null, legalName: 'Auditada Editada LTDA' }),
    })
    expect(r.statusCode, r.body).toBe(200)

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    expect(novos[0]).toMatchObject({
      table_name: 'partners',
      row_id: criado.id,
      action: 'update',
    })
  })

  it('sub-recurso grava a tabela do FILHO e o id do filho, não os do pai', async () => {
    const pai = await criarParceiro()
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'POST',
      url: `/api/partners/${pai.id}/contacts`,
      headers: { cookie },
      payload: { name: 'Contato Auditado', active: true },
    })
    expect(r.statusCode, r.body).toBe(201)
    const contato = r.json() as { id: string }

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    expect(novos[0]).toMatchObject({ table_name: 'partner_contacts', row_id: contato.id })
    expect(novos[0]?.row_id).not.toBe(pai.id)
  })

  it('leitura não grava rastro nenhum', async () => {
    const antes = await quantosRastros(banco.cenario.abacaxi)
    for (const url of ['/api/partners', '/api/quotes', '/api/products']) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie } })
      expect(r.statusCode, r.body).toBe(200)
    }
    expect(await quantosRastros(banco.cenario.abacaxi)).toBe(antes)
  })
})

// --- 2. o rastro fantasma: o que NÃO aconteceu não entra ----------------------

describe('escrita recusada não deixa rastro', () => {
  it('400 de validação, 404 de id inexistente e 409 de documento repetido', async () => {
    const existente = await criarParceiro()
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const invalido = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: { legalName: '' },
    })
    expect(invalido.statusCode).toBe(400)

    const inexistente = await app.inject({
      method: 'PUT',
      url: '/api/partners/00000000-0000-0000-0000-000000000000',
      headers: { cookie },
      payload: corpoDeParceiro(),
    })
    expect(inexistente.statusCode).toBe(404)

    const repetido = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: corpoDeParceiro({ document: (await documentoDe(existente.id)) ?? documento() }),
    })
    expect(repetido.statusCode).toBe(409)

    expect(await quantosRastros(banco.cenario.abacaxi)).toBe(antes)
  })

  it('403 de papel insuficiente não grava — a recusa é antes do handler', async () => {
    // A pessoa `trocaSenha` é `viewer` na abacaxi. Ela nem chega ao handler: a
    // borda recusa no `preHandler`, e a transação sai por ROLLBACK.
    const antes = await quantosRastros(banco.cenario.abacaxi)
    const outro = await entrar(pessoas.trocaSenha.email)
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie: outro },
      payload: corpoDeParceiro(),
    })
    // `mustChangePassword` responde antes do papel; qualquer um dos dois é 403.
    expect(r.statusCode).toBe(403)
    expect(await quantosRastros(banco.cenario.abacaxi)).toBe(antes)
  })
})

// --- 3. o verbo: `POST` nem sempre é criação ----------------------------------

describe('a ação registrada é a do domínio, não a do método', () => {
  it('cancelar orçamento é `cancel`, e não `create`', async () => {
    const orcamento = await criarOrcamento()
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'POST',
      url: `/api/quotes/${orcamento.id}/cancel`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    expect(novos[0]).toMatchObject({
      table_name: 'quotes',
      row_id: orcamento.id,
      action: 'cancel',
    })
  })

  it('converter orçamento grava em `orders`, com o id do PEDIDO e a origem', async () => {
    const orcamento = await criarOrcamento()
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'POST',
      url: `/api/quotes/${orcamento.id}/order`,
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(201)
    const pedido = r.json() as { id: string }

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    const rastro = novos[0] as Linha
    // A travessia: o caminho é da família do ORÇAMENTO e a escrita é em `orders`.
    // Sem a linha em `ENTIDADES`, "quem criou este pedido" não teria resposta.
    expect(rastro.table_name).toBe('orders')
    expect(rastro.row_id).toBe(pedido.id)
    expect(rastro.row_id).not.toBe(orcamento.id)
    expect(rastro.action).toBe('convert')
    expect(rastro.payload).toMatchObject({ quoteId: orcamento.id })
  })
})

// --- 4. o papel auditado é a identidade estável --------------------------------

describe('vínculo de colaborador audita a identidade estável do papel', () => {
  it('POST /link por roleId registra o papel resolvido em employee_company', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const pessoa = await criarPessoaSemVinculo()
    const papel = await papelPorSlug('operator-sales')
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'POST',
      url: `/api/employees/${pessoa}/link`,
      headers: { cookie },
      payload: corpoDoVinculo(papel.id),
    })
    expect(r.statusCode, r.body).toBe(201)

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    expect(novos[0]).toMatchObject({
      table_name: 'employee_company',
      row_id: pessoa,
      action: 'link',
      payload: { op: 'LinkEmployee', roleId: papel.id },
    })
  })

  it('PUT /link por roleId registra o papel resolvido em employee_company', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const pessoa = await criarPessoaSemVinculo()
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await vincular(cliente, banco.cenario.abacaxi, pessoa, 'viewer')
    })
    const papel = await papelPorSlug('owner')
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'PUT',
      url: `/api/employees/${pessoa}/link`,
      headers: { cookie },
      payload: corpoDoVinculo(papel.id),
    })
    expect(r.statusCode, r.body).toBe(200)

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    expect(novos[0]).toMatchObject({
      table_name: 'employee_company',
      row_id: pessoa,
      action: 'update',
      payload: { op: 'UpdateEmployeeLink', roleId: papel.id },
    })
  })
})

// --- 5. os módulos nomeados no DoD --------------------------------------------

describe('os módulos que já existem escrevem rastro', () => {
  it('produto e variante — o cadastro-mestre da organização', async () => {
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const produto = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { cookie },
      payload: { code: `AUD-P${seq++}`, description: 'Produto Auditado', active: true },
    })
    expect(produto.statusCode, produto.body).toBe(201)
    const criado = produto.json() as { id: string }

    const variante = await app.inject({
      method: 'POST',
      url: `/api/products/${criado.id}/variants`,
      headers: { cookie },
      payload: {
        finish: 'Preto',
        size: `AUD-${seq++}`,
        active: true,
        priceCents: null,
        minStock: null,
      },
    })
    expect(variante.statusCode, variante.body).toBe(201)

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos.map((l) => `${l.table_name}:${l.action}`)).toEqual([
      'products:create',
      'product_variants:create',
    ])
  })

  it('movimento de estoque grava o kardex e a MEDIDA do movimento', async () => {
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteAbacaxi}/stock-movements`,
      headers: { cookie },
      payload: { delta: 7, reason: 'entrada auditada' },
    })
    expect(r.statusCode, r.body).toBe(201)
    const movimento = r.json() as { id: string }

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos).toHaveLength(1)
    expect(novos[0]).toMatchObject({ table_name: 'stock_movements', row_id: movimento.id })
    // `delta` é medida da operação, não conteúdo de cadastro: é o que responde
    // "quem tirou 40 peças" sem consultar o próprio kardex.
    expect(novos[0]?.payload).toMatchObject({
      variantId: banco.cenario.varianteAbacaxi,
      delta: 7,
    })
  })

  it('papel grava DOIS rastros: o papel e o conjunto de permissões', async () => {
    const antes = await quantosRastros(banco.cenario.abacaxi)

    const r = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { cookie },
      payload: {
        name: `Papel Auditado ${seq++}`,
        description: null,
        permissions: ['parceiros:editar'],
        active: true,
      },
    })
    expect(r.statusCode, r.body).toBe(201)
    const papel = r.json() as { id: string }

    const novos = await rastrosDesde(banco.cenario.abacaxi, antes)
    expect(novos.map((l) => l.table_name).sort()).toEqual(['org_role_permissions', 'org_roles'])

    // O poder é o que se audita. `org_roles` guarda o NOME do papel; o que ele
    // pode fazer mora na outra tabela, e um rastro só não diria o que mudou.
    const permissoes = novos.find((l) => l.table_name === 'org_role_permissions') as Linha
    expect(permissoes.row_id).toBeNull()
    expect(permissoes.payload).toMatchObject({
      roleId: papel.id,
      permissoes: ['parceiros:editar'],
    })
  })
})

// --- 6. o rastro é dado por empresa -------------------------------------------

describe('o rastro não atravessa empresa', () => {
  it('o que a abacaxi registrou a uva não vê', async () => {
    await trocarPara(banco.cenario.uva)
    const naUva = await criarParceiro()
    await trocarPara(banco.cenario.abacaxi)

    const daUva = await rastrosDe(banco.cenario.uva)
    const daAbacaxi = await rastrosDe(banco.cenario.abacaxi)

    expect(daUva.some((l) => l.row_id === naUva.id)).toBe(true)
    expect(daAbacaxi.some((l) => l.row_id === naUva.id)).toBe(false)
    // O recorte é do banco, não deste teste: nenhuma linha lida com o GUC de uma
    // empresa carrega o `tenant_id` da outra.
    expect(daUva.every((l) => l.tenant_id === banco.cenario.uva)).toBe(true)
  })
})

// --- 7. a prova negativa: o mecanismo sabe DERRUBAR o pedido ------------------

describe('rastro que não entra desfaz a mutação', () => {
  it('sem `INSERT` em audit_log, a escrita sai 500 e NÃO persiste', async () => {
    // O `GRANT` é a única coisa que muda. Nem o teste nem o servidor sabem da
    // sabotagem — se o mecanismo fosse decorativo (rastro em conexão à parte, ou
    // erro engolido), este caso continuaria verde com 201.
    await banco.dono.query('REVOKE INSERT ON audit_log FROM cabinet_app')
    try {
      const corpo = corpoDeParceiro({ legalName: 'Fantasma LTDA' })
      const r = await app.inject({
        method: 'POST',
        url: '/api/partners',
        headers: { cookie },
        payload: corpo,
      })
      expect(r.statusCode, r.body).toBe(500)

      // E o parceiro não ficou: a auditoria e a escrita estão na mesma transação.
      const busca = await app.inject({
        method: 'GET',
        url: `/api/partners?q=${encodeURIComponent('Fantasma')}`,
        headers: { cookie },
      })
      expect(busca.statusCode, busca.body).toBe(200)
      expect((busca.json() as { total: number }).total).toBe(0)
    } finally {
      await banco.dono.query('GRANT INSERT ON audit_log TO cabinet_app')
    }
  })

  it('e volta a funcionar quando o `GRANT` volta — a sabotagem foi desfeita', async () => {
    const antes = await quantosRastros(banco.cenario.abacaxi)
    await criarParceiro()
    expect(await quantosRastros(banco.cenario.abacaxi)).toBe(antes + 1)
  })
})

// --- 8. as guardas do mapa de entidades ---------------------------------------

describe('o mapa de entidades cobre o contrato', () => {
  const contrato = lerContrato()

  /**
   * Caminho de mutação PUBLICADO no contrato, sem handler e sem tabela.
   *
   * Não é o mesmo caso de "esqueci a linha": operação que responde **501** nunca
   * chega a gravar rastro, então não há o que mentir. Declará-la no mapa
   * exigiria escolher agora o nome da tabela do trilho alheio — e a outra guarda
   * daqui reprova, com razão, nome que aponta para lugar nenhum.
   *
   * **Medição (2026-08-22, contrato sincronizado do web `885102c4`):** o bloco de
   * pagamento entrou na cópia com o `sync` do G13; `payment_terms` e
   * `installment_policy` não existem em `migrations/` (busca por `CREATE TABLE
   * payment` devolve zero) e as cinco operações estão em `AINDA_SEM_HANDLER` de
   * `tests/cobertura-do-contrato.test.ts`, com dono: **S4b, api#103**.
   *
   * Sai daqui junto com a migração — e é a guarda de cima que cobra: no dia em
   * que o handler existir, o caminho volta a exigir linha no mapa.
   */
  const SEM_HANDLER_E_SEM_TABELA: readonly string[] = [
    // IMPRESSÃO e ETIQUETAS, herdadas pelo `sync:contract` que destravou o
    // `check:contract` desta PR — a quarta vez que a mesma história se repete.
    // `git grep -E "label_layout|print_setting"` em `src/` e `migrations/`
    // devolve ZERO: não há módulo, não há tabela, e as oito operações respondem
    // 501, nomeadas em `AINDA_SEM_HANDLER` com dono. Declarar a linha no mapa
    // agora exigiria escolher o nome da tabela de um trilho alheio, e a guarda
    // de baixo reprovaria — com razão — nome que aponta para lugar nenhum.
    //
    // **Os SEIS de comissão saíram desta lista nesta PR**, e é o ciclo
    // funcionando: a `0044` já tinha as tabelas e a FASE B do G8 (api#118)
    // trouxe os handlers, então os caminhos voltaram a exigir linha no mapa —
    // e as linhas de `ENTIDADES` passaram a nomear a tabela FILHA.
    '/api/label-layouts',
    '/api/label-layouts/:id',
    '/api/print-settings',
    '/api/payment-terms',
    '/api/payment-terms/:id',
    '/api/installment-policy',
    // O bloco de COMPRAS (G2, web#316) chegou entre dois `sync:contract` desta
    // mesma sessão, pela mesma razão: quem sincroniza herda tudo o que o front
    // publicou desde a última cópia. `git grep purchase` em `src/` devolve zero
    // — não há módulo, não há tabela, e as catorze operações respondem 501.
    '/api/purchase-requests',
    '/api/purchase-requests/:id',
    '/api/purchase-requests/:id/cancel',
    '/api/purchase-orders',
    '/api/purchase-orders/:id',
    '/api/purchase-orders/:id/cancel',
    '/api/purchase-orders/:id/send',
    '/api/purchase-orders/:id/reschedule',
    // COMISSÕES (web#337) e PERFIL DE CUSTO (web#335), herdadas pelo
    // `sync:contract` da FASE A do G4 — pela terceira vez a mesma história:
    // quem sincroniza herda tudo o que o front publicou desde a última cópia.
    //
    // **Medição (2026-08-24):** `git grep -E "commission|cost_profile|
    // technical_reserve"` em `src/` e `migrations/` devolve ZERO — não há
    // módulo, não há tabela, e as 18 operações respondem 501, nomeadas em
    // `AINDA_SEM_HANDLER` com dono. Declarar a linha no mapa agora exigiria
    // escolher o nome da tabela de um trilho alheio, e a guarda de baixo
    // reprovaria — com razão — nome que aponta para lugar nenhum.

    // HERDADAS do `sync:contract` da FASE A do G4 (api#186). Quatro trilhos:
    // recebimento (web#343), perfil de custo (web#335), comissoes (web#337) e
    // indice de preco (web#338). O contrato e COPIA e nao se escolhe aos
    // pedacos: trazer a entrega trouxe as quatro junto. Nenhuma tem modulo nem
    // tabela no api, e todas respondem 501.
    '/api/goods-receipts',
    '/api/goods-receipts/:id',
    '/api/goods-receipts/:id/check',
    '/api/goods-receipts/:id/post',
    // HERDADAS do `sync:contract` da FASE C do G10 (api#163) — pela quarta vez a
    // mesma história. Dois trilhos: ciclo de credencial/suporte (`web#366`) e
    // financeiro/caixa (G7, `web#340`/`web#358`).
    //
    // **E aqui elas se dividem em DUAS metades, por uma razão medida.**
    //
    // As de SUPORTE ficam nesta lista porque `support_grants` **não existe**:
    // varredura em `src/core/db/schema.gerado.ts` não acha tabela com `grant`,
    // `support`, `credential` nem `token`. Declarar linha no mapa exigiria
    // inventar o nome da tabela de um trilho alheio, e a guarda de baixo
    // reprovaria — com razão — nome que aponta para lugar nenhum.
    '/api/platform/support-grants',
    '/api/platform/support-grants/:id/revoke',
    // As de EMPLOYEE são caminho de AÇÃO sobre uma tabela que EXISTE, e por isso
    // NÃO entram aqui: elas ganharam linha própria em `ENTIDADES`. Herdar
    // `employees` do pai em silêncio é indistinguível de esquecer, e foi assim
    // que a conversão passou verde gravando na tabela errada.
    //
    // As de FINANCEIRO também não entram: `financial_titles`,
    // `financial_installments`, `financial_settlements`, `cash_movements` e
    // `cash_transfers` **existem no schema** — a fase A do G7 já criou as
    // tabelas, só não há handler. Tabela que existe tem nome certo a declarar, e
    // deixá-las aqui seria esconder num "sem tabela" o que tem tabela.
  ]

  it('todo caminho de mutação de domínio tem linha declarada', async () => {
    const semLinha = caminhosDeMutacao(contrato)
      .filter((url) => !SEM_HANDLER_E_SEM_TABELA.includes(url))
      .filter((url) => !entidadeDoCaminho(url).declarada)
    // Reprova NOMEANDO: caminho novo sem linha aqui grava rastro com a tabela
    // marcada por `?`, que funciona e mente. Reprovar em CI é o que impede que a
    // primeira notícia disso seja uma auditoria de verdade, meses depois.
    expect(semLinha).toEqual([])
  })

  it('caminho de AÇÃO não herda a tabela do pai em silêncio', async () => {
    // O caso acima, sozinho, é uma guarda que NÃO ENXERGA — medido: apagar a
    // linha de `/api/quotes/:id/order` o deixa verde, porque o caminho passa a
    // casar com o prefixo `/api/quotes` e `declarada` continua verdadeira. A
    // conversão passaria a gravar `quotes` em vez de `orders` sem uma asserção
    // vermelha em lugar nenhum.
    //
    // O que distingue os dois casos é a FORMA do resto: `/:id` é o mesmo
    // recurso, `/:id/order` é outra coisa. Então todo caminho cujo resto tem
    // trecho fixo declara a sua tabela, e "a mesma do pai" vira decisão escrita.
    const herdando = caminhosDeMutacao(contrato).filter((url) => {
      const resto = restoDepoisDoPrefixo(url)
      return resto?.split('/').some((t) => t !== '' && !t.startsWith(':')) === true
    })
    expect(herdando).toEqual([])
  })

  it('toda tabela do mapa existe no banco', async () => {
    const { rows } = await banco.dono.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    )
    const existentes = new Set(rows.map((l) => l.tablename))
    const fantasmas = ENTIDADES.map(([, tabela]) => tabela).filter((t) => !existentes.has(t))
    // Tabela renomeada por migração deixa o mapa apontando para um nome que não
    // existe mais. O rastro continua sendo gravado (a coluna é texto livre) e
    // passa a apontar para lugar nenhum — falha silenciosa clássica.
    expect(fantasmas).toEqual([])
  })

  it('nenhuma entrada é inalcançável por outra acima dela', () => {
    // Mesma armadilha da matriz de `classificacao.ts`, que já teve linha morta na
    // `main` por um dia: entrada coberta por um prefixo anterior nunca é lida, e
    // mudar a tabela dela não muda nada — ninguém descobre por quê.
    const mortas = ENTIDADES.filter(([prefixo], i) =>
      ENTIDADES.slice(0, i).some(([anterior]) => prefixo.startsWith(anterior)),
    ).map(([prefixo]) => prefixo)
    expect(mortas).toEqual([])
  })
})

// --- apoio ---------------------------------------------------------------------

async function criarParceiro(): Promise<{ id: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/partners',
    headers: { cookie },
    payload: corpoDeParceiro(),
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

async function criarPessoaSemVinculo(): Promise<string> {
  const sufixo = randomUUID().slice(0, 8)
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO employees (email, name, password_hash)
     VALUES ($1, $2, 'nao-e-hash-de-verdade') RETURNING id`,
    [`audit-link-${sufixo}@cabinet.test`, `Pessoa auditada ${sufixo}`],
  )
  const id = rows[0]?.id
  if (!id) throw new Error('pessoa sem vínculo não foi criada')
  return id
}

async function papelPorSlug(slug: string): Promise<{ id: string }> {
  const { rows } = await banco.dono.query<{ id: string }>(
    'SELECT id FROM org_roles WHERE slug = $1 AND active',
    [slug],
  )
  const papel = rows[0]
  if (!papel) throw new Error(`papel ativo não encontrado: ${slug}`)
  return papel
}

function corpoDoVinculo(roleId: string): Record<string, unknown> {
  return { roleId, active: true }
}

async function documentoDe(id: string): Promise<string | null> {
  const r = await app.inject({ method: 'GET', url: `/api/partners/${id}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return (r.json() as { document: string | null }).document
}

async function criarOrcamento(): Promise<{ id: string }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/quotes',
    headers: { cookie },
    payload: {
      customerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2026-08-18',
      projectName: 'Obra Auditada',
      discountMode: 'product',
      discountPercent: 0,
      environments: [{ code: SALA, name: 'Sala', order: 1 }],
      items: [
        {
          lineNumber: 1,
          environmentCode: SALA,
          description: 'Item Auditado',
          quantity: 1,
          unitPriceCents: 1000,
          discountPercent: 0,
        },
      ],
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as { id: string }
}

type Contrato = { paths: Record<string, Record<string, unknown>> }

function lerContrato(): Contrato {
  const caminho = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')
  return JSON.parse(readFileSync(caminho, 'utf8')) as Contrato
}

const MUTACOES = ['post', 'put', 'patch', 'delete']

/** Os caminhos de mutação de DOMÍNIO, na forma do Fastify (`{id}` vira `:id`). */
function caminhosDeMutacao(contrato: Contrato): string[] {
  const saida = new Set<string>()
  for (const [caminho, item] of Object.entries(contrato.paths)) {
    // `/auth` e `/health` não são domínio: não têm empresa declarada, e sem
    // empresa não há linha possível em `audit_log` (`tenant_id` é `NOT NULL`).
    if (!caminho.startsWith('/api/')) continue
    if (!MUTACOES.some((metodo) => metodo in item)) continue
    saida.add(caminho.replace(/\{(\w+)\}/g, ':$1'))
  }
  return [...saida].sort()
}
