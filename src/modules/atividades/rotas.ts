/**
 * `/api/activities` — a atividade POLIMÓRFICA, linha do painel Atividades.
 *
 * UM recurso para quatro alvos (oportunidade, parceiro, orçamento, pedido de
 * compra), por decisão escrita no contrato: o dono é um PAR (`entityType`,
 * `entityId`), não uma rota. A tabela por isso não tem FK para o alvo — quem
 * recusa alvo inexistente é este módulo, antes de gravar. Nenhuma consulta daqui
 * escreve `WHERE tenant_id`: quem recorta é a política, sobre a empresa que a
 * borda declarou na transação.
 *
 * ## As regras que este módulo cumpre e o schema não sabe
 *
 * - **`entityType` e `entityId` andam JUNTOS.** Um sem o outro é 400 — uuid sem
 *   a tabela não identifica nada. O `enum` e o formato uuid quem confere é o
 *   glue, no schema do contrato; o PAREAMENTO é que é regra daqui.
 * - **Alvo inexistente é 404, e os QUATRO tipos são conferidos contra a tabela
 *   de verdade.** `partner` precisa estar vinculado a ESTA empresa (pergunta a
 *   `partner_tenant`, já recortada — cadastro do grupo sem vínculo aqui não
 *   serve); `quote`, `opportunity` e `purchaseOrder` são por empresa, recortados
 *   pela política — `purchaseOrder` aponta para `orders` (a 0016), o único
 *   pedido que o schema tem. Nenhum ramo é 404 fixo: se a consulta não achou, o
 *   alvo não existe NESTA empresa, e a frase genérica é a mesma dos outros
 *   tipos porque confirmar a existência abriria o dado da vizinha.
 * - **PUT substitui a atividade INTEIRA, mas o alvo não muda.** Corpo com
 *   `entityType`/`entityId` diferente do registro é 400: repontar faria a linha
 *   sumir do painel que a mostra sem aparecer em nenhum outro. `doneAt` não
 *   entra no corpo de propósito — quem carimba é o `done`.
 * - **Concluir a já concluída é 409.** Repetir o carimbo reescreveria a data do
 *   que já é histórico. E não há como desconcluir.
 * - **A ordem padrão é a do painel**, não uma coluna: pendentes primeiro, por
 *   prazo crescente e sem prazo por último; depois as concluídas, da mais
 *   recente para a mais antiga. Por isso ela é montada aqui e não no
 *   `recortar`, que só sabe ordenar por UMA expressão da whitelist.
 *
 * A mesma divergência registrada em `tarefas` e `crm` vale nos três métodos de
 * escrita: o contrato não declara 409 para todo caminho, e a borda responde 409
 * para escrita sem empresa ativa antes de o handler existir. A borda ganha — a
 * ordem de recusa dela é inegociável — e o contrato é que precisa do código,
 * por PR no `cabinet-erp-web`.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  pedidoInvalido,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/** A whitelist que o contrato publica: "`sortBy` aceita `dueDate`, `doneAt`, `kind` e `title`". */
export const CAMPOS: MapaDeCampos = {
  dueDate: { coluna: 'a.due_date', variante: 'date' },
  doneAt: { coluna: 'a.done_at', variante: 'date' },
  kind: { coluna: 'a.kind', variante: 'text' },
  title: { coluna: 'a.title', variante: 'text' },
}

/** O `q` do painel procura no TÍTULO — é o que a linha mostra. */
const BUSCA_EM = ['a.title'] as const

/** A ordem do painel, que não cabe num `sortBy`: ver o cabeçalho do arquivo. */
const ORDEM_DO_PAINEL =
  '(a.done_at IS NULL) DESC, a.due_date ASC NULLS LAST, a.done_at DESC, a.id ASC'

const COLUNAS = `a.id, a.entity_type, a.entity_id, a.kind, a.title,
       a.due_date::text AS due_date, a.assignee_employee_id, e.name AS assignee_name,
       a.done_at, a.notes`

const DE = `FROM activities a
    LEFT JOIN employees e ON e.id = a.assignee_employee_id`

type LinhaDeAtividade = {
  id: string
  entity_type: string
  entity_id: string
  kind: string
  title: string
  due_date: string | null
  assignee_employee_id: string | null
  assignee_name: string | null
  done_at: Date | null
  notes: string | null
}

type CorpoDeAtividade = {
  entityType?: string
  entityId?: string
  kind?: string
  title?: string | null
  dueDate?: string | null
  assigneeEmployeeId?: string | null
  notes?: string | null
}

type ConsultaDeLista = PedidoDeLista & {
  entityType?: string
  entityId?: string
  open?: boolean
  assigneeEmployeeId?: string
}

export function rotasDeAtividades(): Record<string, RouteHandlerMethod> {
  return {
    ListActivities: async (req, reply) => {
      const consulta = req.query as ConsultaDeLista
      const recorte = recortar(consulta, {
        campos: CAMPOS,
        buscaEm: BUSCA_EM,
        // Existe para satisfazer o `recortar` quando `sortBy` não vem; a ordem
        // de verdade nesse caso é a do painel, aplicada logo abaixo.
        ordemPadrao: 'dueDate',
        fixas: (p) => {
          const condicoes: string[] = []
          // Um sem o outro é 400, e ANTES da empresa: o pedido malformado tem de
          // errar igual para quem tem e para quem não tem empresa ativa.
          if ((consulta.entityType === undefined) !== (consulta.entityId === undefined)) {
            throw pedidoInvalido('entityType e entityId vão juntos: um sem o outro é 400.')
          }
          if (consulta.entityType !== undefined) {
            // O `enum` e o formato uuid já foram conferidos pelo glue no schema
            // do contrato — repetir aqui seria a fronteira em duas cópias.
            condicoes.push(`a.entity_type = ${p.proximo(consulta.entityType)}`)
            condicoes.push(`a.entity_id = ${p.proximo(consulta.entityId)}`)
          }
          if (consulta.open !== undefined) {
            condicoes.push(consulta.open ? 'a.done_at IS NULL' : 'a.done_at IS NOT NULL')
          }
          if (consulta.assigneeEmployeeId !== undefined) {
            condicoes.push(`a.assignee_employee_id = ${p.proximo(consulta.assigneeEmployeeId)}`)
          }
          return condicoes
        },
      })

      // Sem empresa ativa a LEITURA de lista devolve vazio, por semântica do
      // contrato. Repare que não há conexão aberta neste caminho: a borda nem
      // chega a pegar uma — e a validação acima já aconteceu, para o pedido
      // malformado errar igual nos dois estados de sessão.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const ordem = consulta.sortBy === undefined ? ORDEM_DO_PAINEL : recorte.ordem
      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeAtividade & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS}
           ${DE}
          WHERE ${recorte.onde}
          ORDER BY ${ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )
      return reply.send({ rows: rows.map(paraDto), total: Number(rows[0]?.total ?? 0) })
    },

    CreateActivity: async (req, reply) => {
      // A borda garantiu empresa ativa: escrita sem empresa para nela, com 409.
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeAtividade

      const titulo = conferir(corpo)
      await exigirAlvo(cliente, corpo)
      await conferirResponsavel(cliente, corpo.assigneeEmployeeId ?? null)

      const { rows } = await cliente.query<LinhaDeAtividade>(
        `INSERT INTO activities (tenant_id, entity_type, entity_id, kind, title,
                                 due_date, assignee_employee_id, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id`,
        [
          empresa,
          corpo.entityType,
          corpo.entityId,
          corpo.kind,
          titulo,
          corpo.dueDate ?? null,
          corpo.assigneeEmployeeId ?? null,
          vazioVira(corpo.notes),
        ],
      )
      return reply.code(201).send(paraDto(await exigirLinha(cliente, rows[0]?.id as string)))
    },

    UpdateActivity: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeAtividade

      const atual = await porId(cliente, id)
      if (atual === null) throw naoEncontrado('Atividade não encontrada.')

      // O alvo viaja porque o corpo é o registro completo, mas MUDÁ-LO é 400: a
      // atividade pertence ao registro onde nasceu.
      const erros: ErroDeCampo[] = []
      if (corpo.entityType !== atual.entity_type || corpo.entityId !== atual.entity_id) {
        erros.push({
          path: 'entityId',
          message: 'A atividade não muda de registro.',
        })
      }
      if (erros.length > 0) throw camposInvalidos(erros)

      const titulo = conferir(corpo)
      await conferirResponsavel(cliente, corpo.assigneeEmployeeId ?? null)

      // PUT substitui o registro INTEIRO: campo ausente é campo apagado.
      // `done_at` fica de fora de propósito — quem carimba é o `done`.
      await cliente.query(
        `UPDATE activities
            SET kind = $2, title = $3, due_date = $4, assignee_employee_id = $5,
                notes = $6, updated_at = now()
          WHERE id = $1`,
        [
          id,
          corpo.kind,
          titulo,
          corpo.dueDate ?? null,
          corpo.assigneeEmployeeId ?? null,
          vazioVira(corpo.notes),
        ],
      )
      return reply.send(paraDto(await exigirLinha(cliente, id)))
    },

    CompleteActivity: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      const atual = await porId(cliente, id)
      if (atual === null) throw naoEncontrado('Atividade não encontrada.')
      if (atual.done_at !== null) {
        // Repetir o carimbo reescreveria a data do que já é histórico. E não há
        // como desconcluir: atividade concluída é registro do que aconteceu.
        throw conflito('A atividade já está concluída.')
      }

      const { rows } = await cliente.query<{ id: string }>(
        `UPDATE activities SET done_at = now(), updated_at = now()
          WHERE id = $1
        RETURNING id`,
        [id],
      )
      // `POST` derivaria `create`, e o que houve foi uma conclusão. Mesma
      // família do cancelamento de orçamento: a rota é `POST` porque a ação não
      // é um campo, não porque nasce alguma coisa.
      auditar(req, { acao: 'complete' })
      return reply.send(paraDto(await exigirLinha(cliente, rows[0]?.id as string)))
    },
  }
}

/** O que o schema não sabe cobrar: título que não seja só espaço. */
function conferir(corpo: CorpoDeAtividade): string {
  const titulo = (corpo.title ?? '').trim()
  if (titulo === '') {
    throw camposInvalidos([{ path: 'title', message: 'A atividade precisa de um título.' }])
  }
  return titulo
}

/**
 * Alvo inexistente é 404 — é o handler que garante, porque a tabela não tem FK
 * para o alvo (ver o cabeçalho). Mensagem única e genérica: para `partner`,
 * "existe no grupo mas não é desta empresa" também é 404, porque confirmar a
 * existência abriria o cadastro da vizinha.
 */
async function exigirAlvo(cliente: PoolClient, corpo: CorpoDeAtividade): Promise<void> {
  const tipo = corpo.entityType as string
  const id = corpo.entityId as string
  let existe: boolean
  if (tipo === 'partner') {
    // Visível NESTA empresa: `partner_tenant` está recortado pela política.
    const { rowCount } = await cliente.query('SELECT 1 FROM partner_tenant WHERE partner_id = $1', [
      id,
    ])
    existe = (rowCount ?? 0) > 0
  } else if (tipo === 'quote') {
    const { rowCount } = await cliente.query('SELECT 1 FROM quotes WHERE id = $1', [id])
    existe = (rowCount ?? 0) > 0
  } else if (tipo === 'opportunity') {
    // As três consultas são recortadas pela política: "existe no grupo mas não
    // é desta empresa" responde 404 junto com "não existe em lugar nenhum".
    const { rowCount } = await cliente.query('SELECT 1 FROM crm_opportunities WHERE id = $1', [id])
    existe = (rowCount ?? 0) > 0
  } else {
    // `purchaseOrder` → `orders`: o único pedido que o schema tem (a 0016).
    const { rowCount } = await cliente.query('SELECT 1 FROM orders WHERE id = $1', [id])
    existe = (rowCount ?? 0) > 0
  }
  if (!existe) throw naoEncontrado('O registro alvo não existe nesta empresa.')
}

/** O responsável precisa ter VÍNCULO com esta empresa — como o cliente do orçamento. */
async function conferirResponsavel(
  cliente: PoolClient,
  assigneeEmployeeId: string | null,
): Promise<void> {
  if (assigneeEmployeeId === null) return
  const { rowCount } = await cliente.query(
    'SELECT 1 FROM employee_company WHERE employee_id = $1',
    [assigneeEmployeeId],
  )
  if ((rowCount ?? 0) === 0) {
    throw camposInvalidos([
      { path: 'assigneeEmployeeId', message: 'Colaborador não encontrado nesta empresa.' },
    ])
  }
}

async function porId(cliente: PoolClient, id: string): Promise<LinhaDeAtividade | null> {
  const { rows } = await cliente.query<LinhaDeAtividade>(
    `SELECT ${COLUNAS} ${DE} WHERE a.id = $1`,
    [id],
  )
  return rows[0] ?? null
}

async function exigirLinha(cliente: PoolClient, id: string): Promise<LinhaDeAtividade> {
  const linha = await porId(cliente, id)
  if (linha === null) throw naoEncontrado('Atividade não encontrada.')
  return linha
}

/** String em branco vira `null` — a mesma regra dos outros módulos. */
function vazioVira(valor: string | null | undefined): string | null {
  const limpo = valor?.trim()
  return limpo ? limpo : null
}

function paraDto(linha: LinhaDeAtividade): Record<string, unknown> {
  return {
    id: linha.id,
    entityType: linha.entity_type,
    entityId: linha.entity_id,
    kind: linha.kind,
    title: linha.title,
    dueDate: linha.due_date,
    assigneeEmployeeId: linha.assignee_employee_id,
    // `null` junto com o id, como o contrato descreve o par.
    assigneeName: linha.assignee_name,
    // O `pg` devolve `timestamptz` como `Date`; o JSON o serializa em ISO-8601,
    // que é o `format: date-time` do contrato.
    doneAt: linha.done_at,
    notes: linha.notes,
  }
}
