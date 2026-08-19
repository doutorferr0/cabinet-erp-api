/**
 * `/api/activities` — a atividade polimórfica do painel.
 *
 * O que este arquivo mede, e que nenhum outro recurso do backend exercita:
 *
 * 1. **O alvo é um PAR.** `entityType` sem `entityId` (e vice-versa) é 400; alvo
 *    inexistente é 404 — e os QUATRO tipos são conferidos contra a tabela de
 *    verdade: `partner` por `partner_tenant`, `quote` por `quotes`,
 *    `opportunity` por `crm_opportunities` (a 0019) e `purchaseOrder` por
 *    `orders` (a 0016). Alvo de OUTRA empresa é 404 junto — a consulta já vem
 *    recortada pela política, e confirmar a existência abriria o dado da
 *    vizinha.
 * 2. **O PUT substitui o registro inteiro, mas o alvo não muda.** Corpo com alvo
 *    diferente é 400; `doneAt` não se escreve por ele.
 * 3. **`done` carimba no servidor.** Concluir a já concluída é 409, e não há
 *    como desconcluir.
 * 4. **A ordem padrão é a do painel** — pendentes por prazo crescente, sem prazo
 *    por último, concluídas da mais recente para a mais antiga.
 *
 * **Falsificado à mão:** com `subirBanco('rls-off')` os casos de recorte do
 * grupo 4 reprovam — a atividade da abacaxi aparece no painel da uva.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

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

async function trocarPara(empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

type Atividade = {
  id: string
  entityType: string
  entityId: string
  kind: string
  title: string
  dueDate: string | null
  assigneeEmployeeId: string | null
  assigneeName: string | null
  doneAt: string | null
  notes: string | null
}

/** Um alvo que EXISTE nesta empresa: o parceiro vinculado à abacaxi do cenário. */
function alvoParceiro(): { entityType: string; entityId: string } {
  return { entityType: 'partner', entityId: banco.cenario.parceiroAbacaxi }
}

async function criar(corpo: Record<string, unknown>): Promise<Atividade> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/activities',
    headers: { cookie },
    payload: { kind: 'task', ...alvoParceiro(), ...corpo },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Atividade
}

async function painel(consulta = ''): Promise<{ rows: Atividade[]; total: number }> {
  const r = await app.inject({
    method: 'GET',
    url: `/api/activities${consulta}`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as { rows: Atividade[]; total: number }
}

async function concluir(id: string): Promise<Atividade> {
  const r = await app.inject({
    method: 'POST',
    url: `/api/activities/${id}/done`,
    headers: { cookie },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Atividade
}

/** Um orçamento da abacaxi, semeado direto — serve de alvo do tipo `quote`. */
async function semearOrcamento(): Promise<string> {
  return comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO quotes (tenant_id, customer_id, customer_name, total_cents)
       VALUES ($1, $2, 'Cliente de Teste', 0) RETURNING id`,
      [banco.cenario.abacaxi, banco.cenario.parceiroAbacaxi],
    )
    return rows[0]?.id as string
  })
}

/** Um pedido da abacaxi, semeado direto — serve de alvo do tipo `purchaseOrder`. */
async function semearPedido(): Promise<string> {
  return comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, total_cents)
       VALUES ($1, $2, 'Cliente de Teste', 0) RETURNING id`,
      [banco.cenario.abacaxi, banco.cenario.parceiroAbacaxi],
    )
    return rows[0]?.id as string
  })
}

/**
 * Uma oportunidade, na empresa pedida — serve de alvo do tipo `opportunity`.
 * Funil e estágio nascem juntos porque `crm_opportunities` exige os dois; o
 * recorte por empresa é o que o teste mede, então a empresa é parâmetro.
 */
async function semearOportunidade(empresa: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows: funil } = await cliente.query<{ id: string }>(
      `INSERT INTO crm_pipelines (tenant_id, name) VALUES ($1, 'Funil de Teste') RETURNING id`,
      [empresa],
    )
    const { rows: estagio } = await cliente.query<{ id: string }>(
      `INSERT INTO crm_stages (tenant_id, pipeline_id, name) VALUES ($1, $2, 'Aberto') RETURNING id`,
      [empresa, funil[0]?.id as string],
    )
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO crm_opportunities (tenant_id, name, pipeline_id, stage_id)
       VALUES ($1, 'Negócio de Teste', $2, $3) RETURNING id`,
      [empresa, funil[0]?.id as string, estagio[0]?.id as string],
    )
    return rows[0]?.id as string
  })
}

// --- 1. criar e listar ---------------------------------------------------------

describe('1. criar e listar', () => {
  it('agenda sobre um parceiro e a linha aparece no painel', async () => {
    const atividade = await criar({
      title: 'Ligar sobre o orçamento',
      dueDate: '2026-09-01',
      notes: 'Cliente pediu retorno à tarde',
    })

    expect(atividade.entityType).toBe('partner')
    expect(atividade.entityId).toBe(banco.cenario.parceiroAbacaxi)
    expect(atividade.dueDate).toBe('2026-09-01')
    expect(atividade.doneAt).toBeNull()

    const lista = await painel()
    const ids = lista.rows.map((a) => a.id)
    expect(ids).toContain(atividade.id)
    expect(lista.total).toBeGreaterThanOrEqual(1)
  })

  it('aceita orçamento como alvo — e o recorte por registro funciona', async () => {
    const orcamento = await semearOrcamento()
    const doOrcamento = await criar({
      entityType: 'quote',
      entityId: orcamento,
      kind: 'meeting',
      title: 'Apresentar a proposta',
    })
    await criar({ title: 'Do parceiro, não do orçamento' })

    const recorte = await painel(`?entityType=quote&entityId=${orcamento}`)
    expect(recorte.rows.map((a) => a.id)).toEqual([doOrcamento.id])
  })

  it('`entityType` e `entityId` andam JUNTOS — um sem o outro é 400', async () => {
    for (const consulta of [`?entityType=partner`, `?entityId=${randomUUID()}`]) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/activities${consulta}`,
        headers: { cookie },
      })
      expect(r.statusCode, consulta).toBe(400)
    }
  })

  it('alvo inexistente é 404, qualquer que seja o tipo', async () => {
    // uuid válido que não está em tabela nenhuma: os quatro ramos do
    // `exigirAlvo` consultam e não acham.
    for (const entityType of ['partner', 'quote', 'opportunity', 'purchaseOrder']) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/activities',
        headers: { cookie },
        payload: { entityType, entityId: randomUUID(), kind: 'call', title: 'Alvo fantasma' },
      })
      expect(r.statusCode, entityType).toBe(404)
      expect(r.json(), entityType).toMatchObject({ type: 'urn:cabinet:erro:nao-encontrado' })
    }
  })

  it('aceita oportunidade como alvo — e a da outra empresa é 404', async () => {
    const daAbacaxi = await semearOportunidade(banco.cenario.abacaxi)
    const daUva = await semearOportunidade(banco.cenario.uva)

    const r = await app.inject({
      method: 'POST',
      url: '/api/activities',
      headers: { cookie },
      payload: {
        entityType: 'opportunity',
        entityId: daAbacaxi,
        kind: 'call',
        title: 'Retornar para o negócio',
      },
    })
    expect(r.statusCode, r.body).toBe(201)

    // Recorte: a oportunidade da uva EXISTE, mas não nesta empresa — 404, como
    // o parceiro sem vínculo. Com o RLS sabotado este caso reprova.
    const atravessado = await app.inject({
      method: 'POST',
      url: '/api/activities',
      headers: { cookie },
      payload: {
        entityType: 'opportunity',
        entityId: daUva,
        kind: 'call',
        title: 'Alvo da vizinha',
      },
    })
    expect(atravessado.statusCode).toBe(404)
  })

  it('aceita pedido como alvo (`purchaseOrder` → `orders`)', async () => {
    const pedido = await semearPedido()
    const r = await app.inject({
      method: 'POST',
      url: '/api/activities',
      headers: { cookie },
      payload: {
        entityType: 'purchaseOrder',
        entityId: pedido,
        kind: 'task',
        title: 'Conferir o recebimento',
      },
    })
    expect(r.statusCode, r.body).toBe(201)
    expect(r.json()).toMatchObject({ entityType: 'purchaseOrder', entityId: pedido })
  })

  it('parceiro do GRUPO sem vínculo nesta empresa é 404, não alvo válido', async () => {
    // O parceiro da uva existe no cadastro do grupo, mas não é desta empresa.
    // 404 e não 400: confirmar que o cadastro existe abriria o dado da vizinha.
    const r = await app.inject({
      method: 'POST',
      url: '/api/activities',
      headers: { cookie },
      payload: {
        ...alvoParceiro(),
        entityId: banco.cenario.parceiroUva,
        kind: 'call',
        title: 'Alvo da vizinha',
      },
    })
    expect(r.statusCode).toBe(404)
  })

  it('título vazio é 400 com o campo apontado', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/activities',
      headers: { cookie },
      payload: { ...alvoParceiro(), kind: 'task', title: '   ' },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:campos-invalidos' })
    expect((r.json().fields as Array<{ path: string }>).map((f) => f.path)).toContain('title')
  })

  it('`kind` e `entityType` fora do enum são 400 do SCHEMA do contrato', async () => {
    // Divisão de trabalho: o `enum` é conferido pelo glue, antes do handler.
    const r = await app.inject({
      method: 'POST',
      url: '/api/activities',
      headers: { cookie },
      payload: { ...alvoParceiro(), kind: 'visita', title: 'Tipo inventado' },
    })
    expect(r.statusCode).toBe(400)
  })
})

// --- 2. os recortes da listagem -------------------------------------------------

describe('2. os recortes do painel', () => {
  it('`open` separa pendente de concluída; ausente traz os dois', async () => {
    const pendente = await criar({ title: 'Ainda espera alguém' })
    const concluida = await concluir((await criar({ title: 'Já era' })).id)

    const abertas = await painel('?open=true')
    expect(abertas.rows.map((a) => a.id)).toContain(pendente.id)
    expect(abertas.rows.map((a) => a.id)).not.toContain(concluida.id)

    const fechadas = await painel('?open=false')
    expect(fechadas.rows.map((a) => a.id)).toContain(concluida.id)
    expect(fechadas.rows.map((a) => a.id)).not.toContain(pendente.id)
  })

  it('`assigneeEmployeeId` recorta pelo responsável, e o nome vem resolvido', async () => {
    const minha = await criar({
      title: 'Só minha',
      assigneeEmployeeId: banco.cenario.funcionario,
    })
    await criar({ title: 'De ninguém' })

    expect(minha.assigneeEmployeeId).toBe(banco.cenario.funcionario)
    // O painel mostra gente, não uuid — o nome é resolvido pelo servidor.
    expect(minha.assigneeName).toBe('Operador de Teste')

    const recorte = await painel(`?assigneeEmployeeId=${banco.cenario.funcionario}`)
    const ids = recorte.rows.map((a) => a.id)
    expect(ids).toContain(minha.id)
    for (const linha of recorte.rows) {
      expect(linha.assigneeEmployeeId).toBe(banco.cenario.funcionario)
    }
  })

  it('responsável sem vínculo nesta empresa é 400 com o campo apontado', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/activities',
      headers: { cookie },
      payload: {
        ...alvoParceiro(),
        kind: 'task',
        title: 'Responsável estranho',
        assigneeEmployeeId: randomUUID(),
      },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:campos-invalidos' })
    expect((r.json().fields as Array<{ path: string }>).map((f) => f.path)).toContain(
      'assigneeEmployeeId',
    )
  })

  it('a ordem padrão é a do painel: pendente por prazo, sem prazo por último, concluída depois', async () => {
    const marca = randomUUID().slice(0, 6)
    const semPrazo = await criar({ title: `Sem prazo ${marca}` })
    const maisTarde = await criar({ title: `Prazo longe ${marca}`, dueDate: '2026-12-01' })
    const maisCedo = await criar({ title: `Prazo perto ${marca}`, dueDate: '2026-09-01' })
    const feita = await concluir((await criar({ title: `Concluída ${marca}` })).id)

    const { rows } = await painel(`?q=${marca}`)
    expect(rows.map((a) => a.id)).toEqual([maisCedo.id, maisTarde.id, semPrazo.id, feita.id])
  })

  it('`sortBy` fora da whitelist é 400, nunca ordenação ignorada', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/activities?sortBy=notes',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
  })

  it('`q` procura no título ignorando caixa e acento', async () => {
    const marca = randomUUID().slice(0, 6)
    const atividade = await criar({ title: `Confirmar ENTREGA ${marca}` })
    const achou = await painel(`?q=${encodeURIComponent(`entrega ${marca}`)}`)
    expect(achou.rows.map((a) => a.id)).toEqual([atividade.id])
  })

  it('`%` digitado é texto procurado, não curinga', async () => {
    expect((await painel('?q=%25')).rows).toEqual([])
  })
})

// --- 3. PUT: substitui inteiro, mas o alvo não muda ----------------------------

describe('3. PUT substitui a atividade INTEIRA', () => {
  it('remarca prazo e troca responsável; campo ausente é apagado', async () => {
    const atividade = await criar({
      title: 'Original',
      dueDate: '2026-09-01',
      notes: 'Observação que vai sumir',
    })

    const r = await app.inject({
      method: 'PUT',
      url: `/api/activities/${atividade.id}`,
      headers: { cookie },
      payload: {
        ...alvoParceiro(),
        kind: 'call',
        title: 'Reagendada',
        dueDate: '2026-10-15',
        assigneeEmployeeId: banco.cenario.funcionario,
        // `notes` AUSENTE: PUT é substituição, e ausente apaga.
      },
    })
    expect(r.statusCode, r.body).toBe(200)
    const atualizada = r.json() as Atividade
    expect(atualizada.title).toBe('Reagendada')
    expect(atualizada.kind).toBe('call')
    expect(atualizada.dueDate).toBe('2026-10-15')
    expect(atualizada.assigneeEmployeeId).toBe(banco.cenario.funcionario)
    expect(atualizada.notes).toBeNull()
  })

  it('mudar o ALVO é 400 — a atividade pertence ao registro onde nasceu', async () => {
    const atividade = await criar({ title: 'Não se reponta' })
    const r = await app.inject({
      method: 'PUT',
      url: `/api/activities/${atividade.id}`,
      headers: { cookie },
      payload: {
        entityType: 'partner',
        entityId: randomUUID(),
        kind: 'task',
        title: 'Tentando mudar de dono',
      },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:campos-invalidos' })
    expect((r.json().fields as Array<{ path: string }>).map((f) => f.path)).toContain('entityId')
  })

  it('PUT não carimba `doneAt` — concluída continua concluída na data de antes', async () => {
    const feita = await concluir((await criar({ title: 'Já concluída' })).id)
    const r = await app.inject({
      method: 'PUT',
      url: `/api/activities/${feita.id}`,
      headers: { cookie },
      payload: { ...alvoParceiro(), kind: 'email', title: 'Reabrindo pelo PUT?' },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((r.json() as Atividade).doneAt).toBe(feita.doneAt)
  })

  it('id que não existe é 404', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/activities/${randomUUID()}`,
      headers: { cookie },
      payload: { ...alvoParceiro(), kind: 'task', title: 'Fantasma' },
    })
    expect(r.statusCode).toBe(404)
  })
})

// --- 4. done: o servidor carimba ------------------------------------------------

describe('4. concluir é verbo próprio', () => {
  it('carimba `doneAt` com a hora do SERVIDOR', async () => {
    const antes = new Date()
    const feita = await concluir((await criar({ title: 'Carimbo' })).id)

    expect(feita.doneAt).not.toBeNull()
    const carimbo = new Date(feita.doneAt as string)
    expect(carimbo.getTime()).toBeGreaterThanOrEqual(antes.getTime() - 5000)
    expect(carimbo.getTime()).toBeLessThanOrEqual(Date.now() + 5000)
  })

  it('concluir a já concluída é 409 — o carimbo não se repete', async () => {
    const feita = await concluir((await criar({ title: 'Uma vez só' })).id)
    const r = await app.inject({
      method: 'POST',
      url: `/api/activities/${feita.id}/done`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(409)

    // E o carimbo original sobrevive à tentativa.
    const { rows } = await painel(`?open=false&q=${encodeURIComponent('Uma vez só')}`)
    expect(rows.find((a) => a.id === feita.id)?.doneAt).toBe(feita.doneAt)
  })

  it('id que não existe é 404', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/activities/${randomUUID()}/done`,
      headers: { cookie },
    })
    expect(r.statusCode).toBe(404)
  })
})

// --- 5. o recorte por empresa ----------------------------------------------------

describe('5. atividade é da EMPRESA ATIVA', () => {
  it('a da abacaxi não aparece na uva, nem pelo PUT, nem pelo done', async () => {
    const daAbacaxi = await criar({ title: 'Só da abacaxi' })

    await trocarPara(banco.cenario.uva)
    expect((await painel()).rows.map((a) => a.id)).not.toContain(daAbacaxi.id)

    // 404, e não 403: dizer "existe, mas não é sua" contaria à uva que a abacaxi
    // tem uma atividade com aquele id.
    const put = await app.inject({
      method: 'PUT',
      url: `/api/activities/${daAbacaxi.id}`,
      headers: { cookie },
      payload: {
        entityType: 'partner',
        entityId: banco.cenario.parceiroUva,
        kind: 'task',
        title: 'Invasão',
      },
    })
    expect(put.statusCode).toBe(404)
    const done = await app.inject({
      method: 'POST',
      url: `/api/activities/${daAbacaxi.id}/done`,
      headers: { cookie },
    })
    expect(done.statusCode).toBe(404)

    await trocarPara(banco.cenario.abacaxi)
    // Positivo depois do negativo: de volta na dona, a atividade segue pendente
    // e com o título original — a vizinha não mexeu nela.
    const { rows } = await painel(`?q=${encodeURIComponent('Só da abacaxi')}`)
    expect(rows[0]).toMatchObject({ title: 'Só da abacaxi', doneAt: null })
  })

  it('sem empresa ativa: lista VAZIA na leitura, 409 nas três escritas', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    const leitura = await app.inject({
      method: 'GET',
      url: '/api/activities',
      headers: { cookie: semEmpresa },
    })
    expect(leitura.statusCode).toBe(200)
    expect(leitura.json()).toEqual({ rows: [], total: 0 })

    const escritas = [
      {
        method: 'POST' as const,
        url: '/api/activities',
        payload: { ...alvoParceiro(), kind: 'task', title: 'Sem empresa' },
      },
      {
        method: 'PUT' as const,
        url: `/api/activities/${randomUUID()}`,
        payload: { ...alvoParceiro(), kind: 'task', title: 'Sem empresa' },
      },
      { method: 'POST' as const, url: `/api/activities/${randomUUID()}/done` },
    ]
    for (const chamada of escritas) {
      const r = await app.inject({ ...chamada, headers: { cookie: semEmpresa } })
      expect(r.statusCode, `${chamada.method} ${chamada.url}`).toBe(409)
      expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
    }
  })

  it('sem cookie é 401 nas quatro operações', async () => {
    const chamadas = [
      { method: 'GET' as const, url: '/api/activities' },
      {
        method: 'POST' as const,
        url: '/api/activities',
        payload: { ...alvoParceiro(), kind: 'task', title: 'x' },
      },
      {
        method: 'PUT' as const,
        url: `/api/activities/${randomUUID()}`,
        payload: { ...alvoParceiro(), kind: 'task', title: 'x' },
      },
      { method: 'POST' as const, url: `/api/activities/${randomUUID()}/done` },
    ]
    for (const chamada of chamadas) {
      const r = await app.inject(chamada)
      expect(r.statusCode, `${chamada.method} ${chamada.url}`).toBe(401)
    }
  })
})
