/**
 * `/api/tasks` e `/api/todos` — o quadro e a lista "A fazer".
 *
 * O que este arquivo mede, e que nenhum outro recurso do backend exercita:
 *
 * 1. **Resposta em ARRAY**, não `{rows,total}`. O contrato manda o quadro
 *    inteiro; página cortaria coluna no meio e a contagem da coluna sairia errada.
 * 2. **`PATCH` com ausente ≠ `null`.** É a única exceção ao "PUT substitui o
 *    registro inteiro" do contrato, e o erro que ela convida é apagar campo que
 *    ninguém mandou apagar.
 * 3. **A divergência entre a borda e o contrato:** `PatchTask`/`PatchTodo` não
 *    declaram 409, e a borda responde 409 para escrita sem empresa — PATCH não é
 *    leitura. A borda ganha, e o contrato precisa do 409; registrado no PR.
 *
 * **Falsificado à mão:** com `subirBanco('rls-off')` os casos de recorte
 * reprovam — o quadro da uva passa a mostrar cartão da abacaxi, e o PATCH alcança
 * tarefa da vizinha.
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

type Tarefa = {
  id: string
  title: string
  description: string | null
  status: string
  priority: string
  dueOn: string | null
  commentCount: number
  attachmentCount: number
  assignees: unknown[]
}

type Todo = { id: string; title: string; done: boolean }

async function criar(corpo: Record<string, unknown>): Promise<Tarefa> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json() as Tarefa
}

async function quadro(consulta = ''): Promise<Tarefa[]> {
  const r = await app.inject({ method: 'GET', url: `/api/tasks${consulta}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Tarefa[]
}

async function remendar(id: string, corpo: Record<string, unknown>): Promise<Tarefa> {
  const r = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${id}`,
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Tarefa
}

/** Um item da lista "A fazer", semeado direto — o contrato não tem POST. */
async function semearTodo(empresa: string, titulo: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      'INSERT INTO todos (tenant_id, title) VALUES ($1,$2) RETURNING id',
      [empresa, titulo],
    )
    return rows[0]?.id as string
  })
}

// --- 1. o quadro ---------------------------------------------------------------

describe('1. o quadro devolve ARRAY, não página', () => {
  it('cria e lista, com a forma que o contrato pede', async () => {
    const tarefa = await criar({
      title: 'Orçar luminárias do hall',
      description: 'Cliente pediu três opções',
      status: 'doing',
      priority: 'high',
      dueOn: '2026-09-01',
    })

    expect(tarefa.status).toBe('doing')
    expect(tarefa.priority).toBe('high')
    expect(tarefa.dueOn).toBe('2026-09-01')

    const lista = await quadro()
    // Array puro: kanban mostra as quatro colunas de uma vez, e `{rows,total}`
    // com página de 10 cortaria coluna no meio.
    expect(Array.isArray(lista)).toBe(true)
    expect(lista.map((t) => t.id)).toContain(tarefa.id)
  })

  it('`dueOn` é data sem hora — nunca timestamp', async () => {
    // `format: date` dos dois lados. Um timestamp faria "vence dia 1º" virar dia
    // 31 para quem lê em fuso negativo.
    const tarefa = await criar({
      title: 'Com prazo',
      status: 'todo',
      priority: 'low',
      dueOn: '2026-09-01',
    })
    expect(tarefa.dueOn).toBe('2026-09-01')
  })

  it('`status` filtra a coluna, e coluna inválida é 400', async () => {
    const emRevisao = await criar({ title: 'Em revisão', status: 'review', priority: 'medium' })
    const aFazer = await criar({ title: 'A fazer ainda', status: 'todo', priority: 'medium' })

    const filtrado = await quadro('?status=review')
    expect(filtrado.map((t) => t.id)).toContain(emRevisao.id)
    expect(filtrado.map((t) => t.id)).not.toContain(aFazer.id)

    // Coluna inválida é 400 — e quem recusa é o SCHEMA do contrato, que declara
    // `status` como `enum` no parâmetro. Por isso `about:blank` e não um URN
    // nosso: o pedido nem chegou ao handler. Foi o teste que descobriu isso; a
    // primeira versão do módulo repetia a lista das quatro colunas à toa.
    const r = await app.inject({
      method: 'GET',
      url: '/api/tasks?status=arquivado',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ status: 400, type: 'about:blank' })
  })

  it('`q` procura também na DESCRIÇÃO, como o parâmetro declara', async () => {
    // O contrato diz "busca em título e descrição". Procurar só no título faria
    // quem digitou uma palavra do corpo do cartão concluir que a tarefa sumiu.
    const marca = randomUUID().slice(0, 6)
    const tarefa = await criar({
      title: 'Título que não casa',
      description: `Instalação no HALL ${marca}`,
      status: 'todo',
      priority: 'low',
    })
    const achou = await quadro(`?q=${encodeURIComponent(`hall ${marca}`)}`)
    expect(achou.map((t) => t.id)).toEqual([tarefa.id])
  })

  it('`q` procura no título ignorando caixa e acento', async () => {
    const marca = randomUUID().slice(0, 6)
    const tarefa = await criar({
      title: `Trocar LÂMPADA ${marca}`,
      status: 'todo',
      priority: 'low',
    })
    const achou = await quadro(`?q=${encodeURIComponent(`lampada ${marca}`)}`)
    expect(achou.map((t) => t.id)).toEqual([tarefa.id])
  })

  it('`%` digitado é texto procurado, não curinga', async () => {
    expect(await quadro('?q=%25')).toEqual([])
  })

  it('título vazio é 400 com o campo apontado', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: '   ', status: 'todo', priority: 'low' },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:campos-invalidos' })
    expect((r.json().fields as Array<{ path: string }>).map((f) => f.path)).toContain('title')
  })

  it('coluna e prioridade fora do enum são 400 do SCHEMA do contrato', async () => {
    // Divisão de trabalho: o `enum` do contrato é conferido pelo glue, antes do
    // handler. O handler só cobra o que o schema não sabe.
    const r = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'Coluna inventada', status: 'arquivado', priority: 'low' },
    })
    expect(r.statusCode).toBe(400)
  })
})

// --- 2. PATCH: ausente não é null ----------------------------------------------

describe('2. PATCH muda só o que veio', () => {
  it('mover de coluna não apaga descrição nem prazo', async () => {
    // O erro que este caso existe para pegar: `??` no lugar de `in` faria
    // "não mexi na descrição" virar "apague a descrição", e o operador que
    // arrastou o cartão perderia o texto.
    const tarefa = await criar({
      title: 'Com tudo preenchido',
      description: 'Texto que não pode sumir',
      status: 'todo',
      priority: 'high',
      dueOn: '2026-09-10',
    })

    const movida = await remendar(tarefa.id, { status: 'doing' })

    expect(movida.status).toBe('doing')
    expect(movida.description).toBe('Texto que não pode sumir')
    expect(movida.dueOn).toBe('2026-09-10')
    expect(movida.priority).toBe('high')
    expect(movida.title).toBe('Com tudo preenchido')
  })

  it('`null` explícito APAGA — é a outra metade da regra', async () => {
    const tarefa = await criar({
      title: 'Vai perder o prazo',
      description: 'e a descrição',
      status: 'todo',
      priority: 'low',
      dueOn: '2026-09-10',
    })

    const limpa = await remendar(tarefa.id, { description: null, dueOn: null })
    expect(limpa.description).toBeNull()
    expect(limpa.dueOn).toBeNull()
    // E o que não veio continua de pé.
    expect(limpa.title).toBe('Vai perder o prazo')
  })

  it('corpo vazio devolve o cartão como está, sem erro', async () => {
    const tarefa = await criar({ title: 'Intocada', status: 'todo', priority: 'low' })
    const igual = await remendar(tarefa.id, {})
    expect(igual).toEqual(tarefa)
  })

  it('título em branco no PATCH é 400 — não apaga o título', async () => {
    const tarefa = await criar({ title: 'Tem título', status: 'todo', priority: 'low' })
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${tarefa.id}`,
      headers: { cookie },
      payload: { title: '  ' },
    })
    expect(r.statusCode).toBe(400)
  })

  it('id que não existe é 404', async () => {
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${randomUUID()}`,
      headers: { cookie },
      payload: { status: 'done' },
    })
    expect(r.statusCode).toBe(404)
  })
})

// --- 3. a lista "A fazer" ------------------------------------------------------

describe('3. lista "A fazer": marcar e desmarcar', () => {
  it('lista o que existe na empresa ativa, em array', async () => {
    const id = await semearTodo(banco.cenario.abacaxi, 'Ligar para o cliente')
    const r = await app.inject({ method: 'GET', url: '/api/todos', headers: { cookie } })

    expect(r.statusCode).toBe(200)
    const lista = r.json() as Todo[]
    expect(Array.isArray(lista)).toBe(true)
    expect(lista.find((t) => t.id === id)).toMatchObject({
      title: 'Ligar para o cliente',
      done: false,
    })
  })

  it('marca e desmarca — os dois sentidos', async () => {
    const id = await semearTodo(banco.cenario.abacaxi, 'Conferir estoque')

    const marcar = await app.inject({
      method: 'PATCH',
      url: `/api/todos/${id}`,
      headers: { cookie },
      payload: { done: true },
    })
    expect(marcar.statusCode, marcar.body).toBe(200)
    expect((marcar.json() as Todo).done).toBe(true)

    const desmarcar = await app.inject({
      method: 'PATCH',
      url: `/api/todos/${id}`,
      headers: { cookie },
      payload: { done: false },
    })
    expect((desmarcar.json() as Todo).done).toBe(false)
  })

  it('id que não existe é 404', async () => {
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/todos/${randomUUID()}`,
      headers: { cookie },
      payload: { done: true },
    })
    expect(r.statusCode).toBe(404)
  })
})

// --- 4. o recorte por empresa --------------------------------------------------

describe('4. quadro e lista são da EMPRESA ATIVA', () => {
  it('cartão da abacaxi não aparece na uva, nem pelo PATCH', async () => {
    const daAbacaxi = await criar({ title: 'Só da abacaxi', status: 'todo', priority: 'low' })

    await trocarPara(banco.cenario.uva)
    expect((await quadro()).map((t) => t.id)).not.toContain(daAbacaxi.id)

    // E o PATCH não alcança: 404, e não 403 — dizer "existe, mas não é sua"
    // contaria à uva que a abacaxi tem um cartão com aquele id.
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${daAbacaxi.id}`,
      headers: { cookie },
      payload: { status: 'done' },
    })
    expect(r.statusCode).toBe(404)

    await trocarPara(banco.cenario.abacaxi)
    // Positivo depois do negativo: de volta na dona, o cartão continua lá e ainda
    // está em `todo` — o PATCH da vizinha não mexeu nele.
    expect((await quadro()).find((t) => t.id === daAbacaxi.id)?.status).toBe('todo')
  })

  it('item "A fazer" também não atravessa', async () => {
    const daUva = await semearTodo(banco.cenario.uva, 'Item da uva')
    const r = await app.inject({ method: 'GET', url: '/api/todos', headers: { cookie } })
    expect((r.json() as Todo[]).map((t) => t.id)).not.toContain(daUva)
  })

  it('sem empresa ativa: coleção VAZIA na leitura, 409 na escrita — inclusive PATCH', async () => {
    // Dois comportamentos no mesmo estado de sessão. A leitura devolve coleção
    // vazia (semântica do contrato). A ESCRITA para na borda com 409 — e a borda
    // conta PATCH como escrita, porque escrita é tudo que não é GET/HEAD/OPTIONS.
    //
    // **Aqui o servidor diverge do contrato, e de propósito:** `CreateTask`
    // declara 409, mas `PatchTask` e `PatchTodo` declaram só 400/401/403/404. A
    // ordem de recusa da borda é regra inegociável do repo e ganha; o contrato é
    // que precisa do 409, por PR no front. Este caso fixa o comportamento real
    // para a divergência não virar surpresa de quem lê só o contrato.
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    for (const url of ['/api/tasks', '/api/todos']) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie: semEmpresa } })
      expect(r.statusCode, url).toBe(200)
      expect(r.json(), url).toEqual([])
    }

    for (const url of [`/api/tasks/${randomUUID()}`, `/api/todos/${randomUUID()}`]) {
      const corpo = url.includes('tasks') ? { status: 'done' } : { done: true }
      const patch = await app.inject({
        method: 'PATCH',
        url,
        headers: { cookie: semEmpresa },
        payload: corpo,
      })
      expect(patch.statusCode, url).toBe(409)
      expect(patch.json(), url).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
    }

    const post = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: semEmpresa },
      payload: { title: 'Sem empresa', status: 'todo', priority: 'low' },
    })
    expect(post.statusCode).toBe(409)
    expect(post.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('sem cookie é 401 nas cinco operações', async () => {
    const chamadas = [
      { method: 'GET' as const, url: '/api/tasks' },
      {
        method: 'POST' as const,
        url: '/api/tasks',
        payload: { title: 'x', status: 'todo', priority: 'low' },
      },
      { method: 'PATCH' as const, url: `/api/tasks/${randomUUID()}`, payload: { status: 'done' } },
      { method: 'GET' as const, url: '/api/todos' },
      { method: 'PATCH' as const, url: `/api/todos/${randomUUID()}`, payload: { done: true } },
    ]
    for (const chamada of chamadas) {
      const r = await app.inject(chamada)
      expect(r.statusCode, `${chamada.method} ${chamada.url}`).toBe(401)
    }
  })
})

// --- 5. o que o contrato publica e não tem como preencher ----------------------

describe('5. os buracos declarados', () => {
  it('`assignees` sai vazio e as contagens em zero — não há escrita para eles', async () => {
    // `TaskDto` publica `assignees[]`, `commentCount` e `attachmentCount`, e nem
    // `TaskWriteRequest` nem `TaskPatchRequest` os aceitam; não existe operação
    // de comentário ou anexo. Zero e vazio são a verdade de hoje — inventar
    // número faria o avatar do quadro mostrar gente que ninguém atribuiu.
    const tarefa = await criar({
      title: 'Sem responsável possível',
      status: 'todo',
      priority: 'low',
    })
    expect(tarefa.assignees).toEqual([])
    expect(tarefa.commentCount).toBe(0)
    expect(tarefa.attachmentCount).toBe(0)
  })
})
