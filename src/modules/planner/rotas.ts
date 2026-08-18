/**
 * `/api/projects` — o seletor do Planner e o gantt que ele abre.
 *
 * Duas operações, as duas de LEITURA: o contrato não publica `POST` nem `PUT` de
 * projeto, fase ou item neste corte. O plano é populado por carga, e as rotas o
 * devolvem — coluna que nenhuma delas mostra não existe na `0015`.
 *
 * **`ListProjects` devolve ARRAY CRU, não `{rows,total}`.** É a única listagem do
 * contrato que faz isso, e não é esquecimento dele: o seletor do Planner é um
 * combo, não uma grade. Não há página, teto nem `sortBy` — envolver a resposta em
 * `{rows,total}` seria servir uma forma que o cliente gerado não sabe ler. Por
 * isso **este módulo não compõe `src/core/listagem/`**: não há fronteira de
 * paginação a compartilhar, e chamar `recortar` só para descartar o resultado
 * criaria a impressão de que `page` e `pageSize` funcionam aqui.
 *
 * **O plano vem em UMA resposta** porque a tela desenha a grade inteira de uma
 * vez — o contrato diz por quê: fases e itens em caminhos separados fariam a
 * linha aparecer depois da faixa.
 *
 * | pedido | resposta |
 * |---|---|
 * | `GET /api/projects` sem empresa ativa | `[]` — leitura de lista, semântica do contrato |
 * | `status` fora do conjunto | **400** |
 * | `GET .../plan` sem empresa ativa | **409** — detalhe por id EXIGE empresa |
 * | projeto que não existe nesta empresa | **404** |
 *
 * Nenhuma consulta escreve `WHERE tenant_id` e nenhuma abre conexão: quem recorta
 * é a política do Postgres sobre a empresa que a borda declarou na transação.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { naoEncontrado, pedidoInvalido, semEmpresaAtiva, TIPO } from '../../core/http/problema.ts'

/** Conjunto fechado do `ProjectDto`. O toggle do Planner manda `active,proposed` ou `closed`. */
const SITUACOES = ['active', 'proposed', 'closed'] as const

type LinhaDeProjeto = { id: string; name: string; status: string }

type LinhaDeFase = {
  id: string
  name: string
  starts_on: string
  ends_on: string
}

type LinhaDeItem = {
  id: string
  phase_id: string
  label: string
  kind: string
  starts_on: string
  ends_on: string
  progress_percent: number
}

export function rotasDePlanner(): Record<string, RouteHandlerMethod> {
  return {
    ListProjects: async (req, reply) => {
      const { status } = req.query as { status?: string }
      // Conferido ANTES de olhar a conexão, como nas outras listagens: `status`
      // inválido é 400 mesmo sem empresa ativa, senão o mesmo pedido errado
      // responderia 400 numa sessão e 200 vazio na outra.
      const situacoes = situacoesDoPedido(status)

      // Sem empresa ativa a leitura de LISTA é vazia, não erro. Aqui o vazio é
      // `[]` e não `{rows:[],total:0}` porque a forma da resposta é array cru.
      // Repare que não há conexão aberta neste caminho: a borda nem pega uma.
      if (req.db === undefined) return reply.send([])

      const { rows } = await req.db.query<LinhaDeProjeto>(
        // `$1::text[] IS NULL` é o "sem filtro" com o MESMO texto de consulta:
        // montar o `WHERE` por concatenação daria dois planos diferentes para a
        // mesma pergunta, e o segundo nunca é o testado.
        `SELECT id, name, status FROM projects
          WHERE ($1::text[] IS NULL OR status = ANY($1))
          ORDER BY name`,
        [situacoes],
      )
      return reply.send(rows.map((linha) => ({ ...linha })))
    },

    GetProjectPlan: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { projectId } = req.params as { projectId: string }

      // 404 e não `{phases:[]}`: plano vazio de projeto que existe e plano de
      // projeto que não existe são respostas diferentes, e colapsá-las faria um
      // uuid digitado errado abrir um gantt em branco em vez de acusar o engano.
      const { rows: projeto } = await cliente.query('SELECT 1 FROM projects WHERE id = $1', [
        projectId,
      ])
      if (projeto.length === 0) throw naoEncontrado('Projeto não encontrado.')

      const fases = await fasesDe(cliente, projectId)
      // UMA consulta para todos os itens, e não uma por fase: o gantt de um
      // projeto grande faria N+1 idas ao banco dentro da transação do request.
      const itens = await itensDe(
        cliente,
        fases.map((f) => f.id),
      )

      const porFase = new Map<string, LinhaDeItem[]>()
      for (const item of itens) {
        const lista = porFase.get(item.phase_id)
        if (lista === undefined) porFase.set(item.phase_id, [item])
        else lista.push(item)
      }

      return reply.send({
        projectId,
        phases: fases.map((fase) => ({
          id: fase.id,
          name: fase.name,
          startsOn: fase.starts_on,
          endsOn: fase.ends_on,
          // Sempre presente, nunca omitido: fase sem barra devolve `[]`. Omitir
          // faria a tela distinguir "sem itens" de "não sei" sem ter como.
          items: (porFase.get(fase.id) ?? []).map((item) => ({
            id: item.id,
            label: item.label,
            kind: item.kind,
            startsOn: item.starts_on,
            endsOn: item.ends_on,
            progressPercent: item.progress_percent,
          })),
        })),
      })
    },
  }
}

/**
 * Detalhe por id EXIGE empresa; listagem não.
 *
 * `req.db` só é `undefined` em rota de domínio quando a sessão não tem empresa
 * ativa — a borda não abre transação nesse caso. Aqui isso vira 409, o código que
 * o contrato reserva para "este recurso exige empresa".
 */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

/**
 * `status` é lista separada por vírgula, e valor desconhecido é 400.
 *
 * Nunca filtro ignorado: o toggle do Planner manda `active,proposed`, e se um
 * valor errado fosse descartado em silêncio a aba "Em andamento" mostraria
 * também os projetos fechados, com a tela exibindo a condição que ninguém
 * aplicou. Devolve `null` para "sem filtro", que é o que a consulta espera.
 */
function situacoesDoPedido(status: string | undefined): string[] | null {
  const bruto = status?.trim()
  if (!bruto) return null

  const pedidas = bruto
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (pedidas.length === 0) return null

  const desconhecidas = pedidas.filter((s) => !(SITUACOES as readonly string[]).includes(s))
  if (desconhecidas.length > 0) {
    throw pedidoInvalido(
      `status inválido: ${desconhecidas.join(', ')}. Aceitos: ${SITUACOES.join(', ')}.`,
      TIPO.filtroInvalido,
    )
  }
  // Repetido não muda o resultado do `= ANY`, mas duplicar o array à toa faz o
  // plano carregar valor que não acrescenta condição nenhuma.
  return [...new Set(pedidas)]
}

/**
 * As faixas do projeto, na ordem em que o gantt as empilha.
 *
 * `ORDER BY` explícito porque o Postgres devolve na ordem FÍSICA: sem ele as
 * faixas trocariam de lugar entre duas aberturas da mesma tela, depois de
 * qualquer UPDATE. `id` no fim é o desempate estável — `sort` repetido sem ele
 * deixaria a ordem no ar. Mesma decisão dos ambientes do orçamento.
 */
async function fasesDe(cliente: PoolClient, projectId: string): Promise<LinhaDeFase[]> {
  const { rows } = await cliente.query<LinhaDeFase>(
    // Datas como `::text`: o contrato declara `format: date` — dia sem hora. O
    // driver `pg` converteria `date` para `Date` de JavaScript, que o
    // serializador transformaria em instante com fuso, e a barra andaria um dia.
    `SELECT id, name, starts_on::text AS starts_on, ends_on::text AS ends_on
       FROM plan_phases
      WHERE project_id = $1
      ORDER BY sort, starts_on, id`,
    [projectId],
  )
  return rows
}

/** As barras de todas as faixas de uma vez. Lista vazia não vai ao banco. */
async function itensDe(cliente: PoolClient, faseIds: string[]): Promise<LinhaDeItem[]> {
  if (faseIds.length === 0) return []
  const { rows } = await cliente.query<LinhaDeItem>(
    `SELECT id, phase_id, label, kind,
            starts_on::text AS starts_on, ends_on::text AS ends_on, progress_percent
       FROM plan_items
      WHERE phase_id = ANY($1)
      ORDER BY sort, starts_on, id`,
    [faseIds],
  )
  return rows
}
