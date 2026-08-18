/**
 * `/api/tasks` e `/api/todos` — o quadro e a lista "A fazer".
 *
 * Dois recursos, duas tabelas, e o contrato os separa de propósito: fundir faria
 * todo lembrete carregar prioridade, prazo e coluna. As duas são por EMPRESA e
 * nenhuma consulta daqui escreve `WHERE tenant_id` — quem recorta é a política,
 * sobre a empresa que a borda declarou na transação.
 *
 * ## Três formas que fogem do resto do backend, e as três vêm do contrato
 *
 * **1. A resposta é ARRAY, não `{rows,total}`.** `ListTasks` e `ListTodos`
 * devolvem a coleção inteira. O contrato explica: um quadro kanban mostra as
 * quatro colunas de uma vez, e uma página de 10 cortaria coluna no meio, dando
 * contagem de coluna errada. Por isso estes handlers **não** compõem
 * `src/core/listagem/`: aquele módulo existe para a fronteira de PAGINAÇÃO
 * (página 1-based, teto 100, `sortBy`, `filters`) e nenhum desses parâmetros
 * existe aqui. Compor por compor exigiria inventar paginação que o contrato não
 * publica — e a regra é o contrário disso.
 *
 * **2. `PATCH`, e não `PUT`.** É a única exceção ao "PUT substitui o registro
 * inteiro" que vale no resto do contrato, e ela existe porque o cartão do quadro
 * muda de coluna sozinho: arrastar altera `status` e mais nada. **Campo ausente
 * não é `null`**: ausente fica como está, `null` apaga. Um `??` no lugar do
 * `in` aqui transformaria "não mexi na descrição" em "apague a descrição".
 *
 * **3. Sem empresa ativa, o PATCH é 409 — e o contrato não o declara.** A borda
 * trata todo método que não é GET/HEAD/OPTIONS como ESCRITA, e escrita sem
 * empresa para nela com 409, antes de o handler existir. `CreateTask` declara
 * esse 409; `PatchTask` e `PatchTodo` declaram só 400/401/403/404. **A borda
 * ganha** — a ordem de recusa dela é regra inegociável deste repo, e a alternativa
 * seria abrir exceção para PATCH e deixar o handler decidir com uma conexão que a
 * borda não abriu. Fica REGISTRADO: os dois caminhos precisam de 409 no contrato,
 * e isso entra por PR no `cabinet-erp-web`, nunca editando a cópia daqui.
 *
 * O `if (req.db === undefined)` dos dois PATCH continua no código, e não é morto:
 * é o que responde 404 no dia em que o 409 for declarado e a borda deixar passar.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { camposInvalidos, naoEncontrado } from '../../core/http/problema.ts'

type LinhaDeTarefa = {
  id: string
  title: string
  description: string | null
  status: string
  priority: string
  due_on: string | null
}

type LinhaDeTodo = { id: string; title: string; done: boolean }

type CorpoDeTarefa = {
  title?: string | null
  description?: string | null
  status?: string
  priority?: string
  dueOn?: string | null
}

const COLUNAS_DA_TAREFA = `id, title, description, status, priority, due_on::text AS due_on`

export function rotasDeTarefas(): Record<string, RouteHandlerMethod> {
  return {
    ListTasks: async (req, reply) => {
      const consulta = req.query as { status?: string; q?: string }

      // Sem empresa ativa a leitura de coleção é vazia — a mesma semântica do
      // `{rows:[],total:0}` das listagens paginadas, na forma que este caminho
      // publica. Repare que não há conexão aberta aqui: a borda nem pegou uma.
      if (req.db === undefined) return reply.send([])

      const condicoes: string[] = []
      const valores: unknown[] = []
      // Coluna inválida NÃO é conferida aqui, e é decisão: o contrato declara
      // `status` como `enum` no próprio parâmetro, então o glue recusa
      // `?status=arquivado` com 400 antes do handler existir. Repetir a lista das
      // quatro colunas aqui seria a fronteira em duas cópias — e o dia em que o
      // contrato ganhasse uma quinta, esta cópia recusaria em silêncio o que o
      // schema aceitou. Onde o contrato NÃO fecha o vocabulário (o `role` de
      // `/api/partners`), quem recusa é o handler.
      if (consulta.status) {
        valores.push(consulta.status)
        condicoes.push(`status = $${valores.length}`)
      }
      const busca = consulta.q?.trim()
      if (busca) {
        // Título E descrição, como o parâmetro declara. Procurar só no título
        // faria o operador que digitou uma palavra do corpo do cartão concluir
        // que a tarefa sumiu.
        valores.push(escaparCuringas(busca))
        const alvo = `'%' || sem_acento($${valores.length}) || '%' ESCAPE '\\'`
        condicoes.push(
          `(sem_acento(title) LIKE ${alvo} OR sem_acento(coalesce(description, '')) LIKE ${alvo})`,
        )
      }
      const onde = condicoes.length === 0 ? 'true' : condicoes.join(' AND ')

      const { rows } = await req.db.query<LinhaDeTarefa>(
        `SELECT ${COLUNAS_DA_TAREFA} FROM tasks
          WHERE ${onde}
          ORDER BY created_at DESC`,
        valores,
      )
      return reply.send(rows.map(paraTarefaDto))
    },

    CreateTask: async (req, reply) => {
      // A borda garantiu empresa ativa: escrita sem empresa para nela, com 409.
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeTarefa

      const titulo = (corpo.title ?? '').trim()
      if (titulo === '') {
        throw camposInvalidos([{ path: 'title', message: 'A tarefa precisa de um título.' }])
      }

      const { rows } = await cliente.query<LinhaDeTarefa>(
        `INSERT INTO tasks (tenant_id, title, description, status, priority, due_on)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING ${COLUNAS_DA_TAREFA}`,
        [
          empresa,
          titulo,
          vazioVira(corpo.description),
          corpo.status ?? 'todo',
          corpo.priority ?? 'medium',
          corpo.dueOn ?? null,
        ],
      )
      return reply.code(201).send(paraTarefaDto(rows[0] as LinhaDeTarefa))
    },

    PatchTask: async (req, reply) => {
      const { taskId } = req.params as { taskId: string }
      // Hoje inalcançável — a borda para o PATCH sem empresa com 409, antes
      // daqui. Fica para o dia em que o contrato declarar o 409 e a borda deixar
      // passar; ver o cabeçalho do arquivo.
      if (req.db === undefined) throw naoEncontrado('Tarefa não encontrada.')
      const cliente = req.db
      const corpo = req.body as CorpoDeTarefa

      // `in` e não `??`: o contrato é explícito que campo AUSENTE fica como está
      // e `null` apaga. Com `??`, "não mexi na descrição" viraria "apague a
      // descrição" — e o operador que arrastou o cartão perderia o texto.
      const trocas: string[] = []
      const valores: unknown[] = [taskId]
      const trocar = (coluna: string, valor: unknown) => {
        valores.push(valor)
        trocas.push(`${coluna} = $${valores.length}`)
      }

      if ('title' in corpo) {
        const titulo = (corpo.title ?? '').trim()
        if (titulo === '') {
          throw camposInvalidos([{ path: 'title', message: 'A tarefa precisa de um título.' }])
        }
        trocar('title', titulo)
      }
      if ('description' in corpo) trocar('description', vazioVira(corpo.description))
      // `status` e `priority` entram sem conferência pela mesma razão do filtro:
      // `TaskPatchRequest` os declara como `enum`, e valor fora da lista já saiu
      // 400 no glue. O que o schema NÃO sabe — título só de espaço — continua
      // sendo cobrado logo acima.
      if ('status' in corpo) trocar('status', corpo.status)
      if ('priority' in corpo) trocar('priority', corpo.priority)
      if ('dueOn' in corpo) trocar('due_on', corpo.dueOn ?? null)

      // PATCH sem campo nenhum não é erro: é pedido que não muda nada, e o
      // cartão volta como está. Recusar obrigaria o front a conferir o corpo
      // antes de enviar, e o resultado seria o mesmo.
      if (trocas.length === 0) {
        const atual = await porId(cliente, taskId)
        return reply.send(paraTarefaDto(atual))
      }

      const { rows } = await cliente.query<LinhaDeTarefa>(
        `UPDATE tasks SET ${trocas.join(', ')}, updated_at = now()
          WHERE id = $1
        RETURNING ${COLUNAS_DA_TAREFA}`,
        valores,
      )
      const linha = rows[0]
      if (linha === undefined) throw naoEncontrado('Tarefa não encontrada.')
      return reply.send(paraTarefaDto(linha))
    },

    ListTodos: async (req, reply) => {
      if (req.db === undefined) return reply.send([])
      const { rows } = await req.db.query<LinhaDeTodo>(
        'SELECT id, title, done FROM todos ORDER BY created_at',
      )
      return reply.send(rows)
    },

    PatchTodo: async (req, reply) => {
      const { todoId } = req.params as { todoId: string }
      // Idem: a borda responde 409 antes. Ver o cabeçalho.
      if (req.db === undefined) throw naoEncontrado('Item não encontrado.')
      const { done } = req.body as { done?: boolean }

      const { rows } = await req.db.query<LinhaDeTodo>(
        `UPDATE todos SET done = $2, updated_at = now() WHERE id = $1
         RETURNING id, title, done`,
        [todoId, done === true],
      )
      const linha = rows[0]
      if (linha === undefined) throw naoEncontrado('Item não encontrado.')
      return reply.send(linha)
    },
  }
}

async function porId(cliente: PoolClient, id: string): Promise<LinhaDeTarefa> {
  const { rows } = await cliente.query<LinhaDeTarefa>(
    `SELECT ${COLUNAS_DA_TAREFA} FROM tasks WHERE id = $1`,
    [id],
  )
  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Tarefa não encontrada.')
  return linha
}

function vazioVira(valor: string | null | undefined): string | null {
  const texto = valor?.trim()
  return texto === undefined || texto === '' ? null : texto
}

/** `%` e `_` digitados são texto procurado, não curinga — igual ao core. */
function escaparCuringas(bruto: string): string {
  return bruto.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function paraTarefaDto(linha: LinhaDeTarefa): Record<string, unknown> {
  return {
    id: linha.id,
    title: linha.title,
    description: linha.description,
    status: linha.status,
    priority: linha.priority,
    dueOn: linha.due_on,
    // Os três campos que o `TaskDto` publica e que o contrato NÃO tem como
    // escrever: `TaskWriteRequest` e `TaskPatchRequest` não aceitam responsável,
    // e não existe operação de comentário nem de anexo. Zero e lista vazia são a
    // verdade de hoje; inventar número aqui faria o avatar do quadro mostrar
    // gente que ninguém atribuiu. Viram dado quando o contrato ganhar a escrita.
    commentCount: 0,
    attachmentCount: 0,
    assignees: [],
  }
}
