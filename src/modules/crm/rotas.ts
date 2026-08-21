/**
 * `/api/crm/pipelines` e `/api/crm/pipelines/{id}/stages` — funis e estágios.
 *
 * A fundação do quadro de oportunidades: **vários funis por empresa** (decisão do
 * user), cada um com os seus estágios, que são as colunas. Nenhuma consulta daqui
 * escreve `WHERE tenant_id` — quem recorta é a política, sobre a empresa que a
 * borda declarou na transação.
 *
 * ## As duas regras que o servidor cumpre, e que a tela não consegue cumprir
 *
 * **1. Um funil padrão por empresa.** Marcar um como `isDefault` desmarca o
 * anterior, na MESMA transação. Quem garante que a promessa não é só intenção é o
 * índice único parcial da migração: se o desmarque falhar, o banco recusa em vez
 * de deixar dois padrões e a oportunidade sem escolha cair num deles por sorte da
 * ordenação.
 *
 * **2. Estágio pertence ao funil do CAMINHO.** `CrmStageWriteRequest` não tem
 * `pipelineId` de propósito — "dois lugares para o mesmo fato divergem", diz o
 * contrato. O funil vem da rota, e é conferido antes: funil inexistente (ou de
 * outra empresa) é **404**, não estágio órfão.
 *
 * ## Duas formas diferentes na mesma família, e as duas são do contrato
 *
 * `ListCrmPipelines` é `{rows,total}` e compõe `src/core/listagem/`.
 * `ListCrmStages` é ARRAY puro — "quadro com metade das colunas não é quadro, e
 * um funil tem dezenas de estágios no pior caso, não milhares".
 *
 * ## Divergência registrada com o contrato
 *
 * `CreateCrmStage` e `UpdateCrmStage` não declaram **409**, e a borda responde
 * 409 para escrita sem empresa ativa — como em `PatchTask`/`PatchTodo`. A borda
 * ganha (a ordem de recusa dela é inegociável aqui), e o contrato é que precisa
 * do código, por PR no `cabinet-erp-web`.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { camposInvalidos, naoEncontrado } from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/** A whitelist que o contrato publica: "`sortBy` aceita `name`, `sort` e `active`". */
export const CAMPOS: MapaDeCampos = {
  name: { coluna: 'p.name', variante: 'text' },
  sort: { coluna: 'p.sort', variante: 'number' },
  active: { coluna: 'p.active', variante: 'boolean' },
}

const BUSCA_EM = ['p.name'] as const

type LinhaDeFunil = {
  id: string
  name: string
  sort: number
  is_default: boolean
  active: boolean
}

type LinhaDeEstagio = {
  id: string
  pipeline_id: string
  name: string
  sort: number
  probability: number
  is_won: boolean
  is_lost: boolean
  rot_days: number | null
}

type CorpoDeFunil = {
  name?: string
  sort?: number
  isDefault?: boolean
  active?: boolean
}

type CorpoDeEstagio = {
  name?: string
  sort?: number
  probability?: number
  isWon?: boolean
  isLost?: boolean
  rotDays?: number | null
}

const COLUNAS_DO_FUNIL = 'p.id, p.name, p.sort, p.is_default, p.active'
const COLUNAS_DO_ESTAGIO = `id, pipeline_id, name, sort, probability, is_won, is_lost, rot_days`

export function rotasDeCrm(): Record<string, RouteHandlerMethod> {
  return {
    ListCrmPipelines: async (req, reply) => {
      // Recorte antes da conexão: `sortBy` fora da whitelist é 400 mesmo sem
      // empresa ativa, senão o mesmo pedido erraria só para quem tem empresa.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'sort',
      })
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeFunil & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS_DO_FUNIL}
           FROM crm_pipelines p
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )
      return reply.send({
        rows: rows.map(paraFunilDto),
        total: Number(rows[0]?.total ?? 0),
      })
    },

    GetCrmPipeline: async (req, reply) => {
      const { id } = req.params as { id: string }
      // Sem empresa não há funil visível, e este caminho não declara 409.
      if (req.db === undefined) throw naoEncontrado('Funil não encontrado.')
      return reply.send(paraFunilDto(await funilPorId(req.db, id)))
    },

    CreateCrmPipeline: async (req, reply) => {
      // A borda garantiu empresa ativa: escrita sem empresa para nela com 409.
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeFunil
      const nome = exigirNome(corpo.name)

      // Desmarca ANTES de inserir. A ordem importa: o índice único parcial
      // recusaria o INSERT se o padrão antigo ainda estivesse marcado, e o erro
      // que o operador veria seria uma violação de índice em vez do funil criado.
      if (corpo.isDefault === true) await desmarcarPadrao(cliente, null)

      const { rows } = await cliente.query<LinhaDeFunil>(
        `INSERT INTO crm_pipelines (tenant_id, name, sort, is_default, active)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING ${semPrefixo(COLUNAS_DO_FUNIL)}`,
        [empresa, nome, corpo.sort ?? 0, corpo.isDefault === true, corpo.active !== false],
      )
      return reply.code(201).send(paraFunilDto(rows[0] as LinhaDeFunil))
    },

    UpdateCrmPipeline: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeFunil
      const nome = exigirNome(corpo.name)

      // 404 antes de qualquer escrita: alterar funil de outra empresa não pode
      // sair 200 com zero linhas afetadas.
      await funilPorId(cliente, id)
      // Desmarca os OUTROS: passar o próprio id evita que ele desmarque a si
      // mesmo e depois se remarque — dois UPDATEs onde um basta.
      if (corpo.isDefault === true) await desmarcarPadrao(cliente, id)

      // PUT substitui o registro inteiro: o que não veio no corpo é o padrão do
      // contrato, não o valor antigo.
      const { rows } = await cliente.query<LinhaDeFunil>(
        `UPDATE crm_pipelines
            SET name = $2, sort = $3, is_default = $4, active = $5, updated_at = now()
          WHERE id = $1
        RETURNING ${semPrefixo(COLUNAS_DO_FUNIL)}`,
        [id, nome, corpo.sort ?? 0, corpo.isDefault === true, corpo.active !== false],
      )
      return reply.send(paraFunilDto(rows[0] as LinhaDeFunil))
    },

    ListCrmStages: async (req, reply) => {
      const { pipelineId } = req.params as { pipelineId: string }
      // 404 e não array vazio: o contrato declara 404 aqui, e a diferença
      // importa — "funil sem coluna nenhuma" e "funil que não existe" são telas
      // diferentes.
      if (req.db === undefined) throw naoEncontrado('Funil não encontrado.')
      await funilPorId(req.db, pipelineId)

      const { rows } = await req.db.query<LinhaDeEstagio>(
        `SELECT ${COLUNAS_DO_ESTAGIO} FROM crm_stages
          WHERE pipeline_id = $1 ORDER BY sort, name`,
        [pipelineId],
      )
      return reply.send(rows.map(paraEstagioDto))
    },

    CreateCrmStage: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { pipelineId } = req.params as { pipelineId: string }
      const corpo = req.body as CorpoDeEstagio

      // O funil vem do CAMINHO, e é conferido aqui. A FK composta da migração
      // pegaria o funil inexistente, mas com um 500 de violação — e o funil de
      // OUTRA empresa nem a FK pega sozinha: a política já o escondeu, então a
      // consulta acima é que transforma isso em 404.
      await funilPorId(cliente, pipelineId)
      const nome = exigirNome(corpo.name)
      exigirNaoSerGanhoEPerda(corpo)

      const { rows } = await cliente.query<LinhaDeEstagio>(
        `INSERT INTO crm_stages (tenant_id, pipeline_id, name, sort, probability,
                                 is_won, is_lost, rot_days)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING ${COLUNAS_DO_ESTAGIO}`,
        [
          empresa,
          pipelineId,
          nome,
          corpo.sort ?? 0,
          corpo.probability ?? 0,
          corpo.isWon === true,
          corpo.isLost === true,
          corpo.rotDays ?? null,
        ],
      )
      return reply.code(201).send(paraEstagioDto(rows[0] as LinhaDeEstagio))
    },

    UpdateCrmStage: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { pipelineId, id } = req.params as { pipelineId: string; id: string }
      const corpo = req.body as CorpoDeEstagio
      const nome = exigirNome(corpo.name)
      exigirNaoSerGanhoEPerda(corpo)

      // O `pipeline_id` entra no WHERE, e não só o id: estágio pedido pelo funil
      // errado é 404, não alteração silenciosa do estágio de outro quadro.
      const { rows } = await cliente.query<LinhaDeEstagio>(
        `UPDATE crm_stages
            SET name = $3, sort = $4, probability = $5, is_won = $6, is_lost = $7,
                rot_days = $8, updated_at = now()
          WHERE id = $1 AND pipeline_id = $2
        RETURNING ${COLUNAS_DO_ESTAGIO}`,
        [
          id,
          pipelineId,
          nome,
          corpo.sort ?? 0,
          corpo.probability ?? 0,
          corpo.isWon === true,
          corpo.isLost === true,
          corpo.rotDays ?? null,
        ],
      )
      const linha = rows[0]
      if (linha === undefined) throw naoEncontrado('Estágio não encontrado neste funil.')
      return reply.send(paraEstagioDto(linha))
    },
  }
}

/** O funil visível NESTA empresa, ou 404. */
async function funilPorId(cliente: PoolClient, id: string): Promise<LinhaDeFunil> {
  const { rows } = await cliente.query<LinhaDeFunil>(
    `SELECT ${semPrefixo(COLUNAS_DO_FUNIL)} FROM crm_pipelines WHERE id = $1`,
    [id],
  )
  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Funil não encontrado.')
  return linha
}

/**
 * Desmarca o padrão atual da empresa. `exceto` poupa o próprio registro numa
 * alteração — sem isso o UPDATE seguinte teria de remarcá-lo, e por um instante
 * a empresa ficaria sem funil padrão dentro da transação.
 *
 * Não escreve `WHERE tenant_id`: a política já recortou, e é ela que garante que
 * este UPDATE não desmarca o padrão da empresa vizinha.
 */
async function desmarcarPadrao(cliente: PoolClient, exceto: string | null): Promise<void> {
  await cliente.query(
    `UPDATE crm_pipelines SET is_default = false, updated_at = now()
      WHERE is_default AND ($1::uuid IS NULL OR id <> $1)`,
    [exceto],
  )
}

function exigirNome(nome: string | undefined): string {
  const texto = (nome ?? '').trim()
  if (texto === '') {
    throw camposInvalidos([{ path: 'name', message: 'O nome é obrigatório.' }])
  }
  return texto
}

/**
 * Ganho e perda ao mesmo tempo não é estado — é engano de cadastro, e o
 * relatório de perda contaria a mesma oportunidade nas duas pontas. O `CHECK` da
 * migração barra igual; aqui a recusa vem com o campo apontado, que é o que a
 * tela sabe destacar.
 */
function exigirNaoSerGanhoEPerda(corpo: CorpoDeEstagio): void {
  if (corpo.isWon === true && corpo.isLost === true) {
    throw camposInvalidos([
      { path: 'isWon', message: 'Um estágio é de ganho ou de perda, nunca os dois.' },
      { path: 'isLost', message: 'Um estágio é de ganho ou de perda, nunca os dois.' },
    ])
  }
}

/** `p.id, p.name` → `id, name`: o mesmo texto serve o SELECT com alias e o RETURNING. */
function semPrefixo(colunas: string): string {
  return colunas.replaceAll('p.', '')
}

function paraFunilDto(linha: LinhaDeFunil): Record<string, unknown> {
  return {
    id: linha.id,
    name: linha.name,
    sort: linha.sort,
    isDefault: linha.is_default,
    active: linha.active,
  }
}

function paraEstagioDto(linha: LinhaDeEstagio): Record<string, unknown> {
  return {
    id: linha.id,
    pipelineId: linha.pipeline_id,
    name: linha.name,
    sort: linha.sort,
    // Probabilidade com 4 casas implícitas, a mesma escala do desconto do
    // orçamento: 10000 = 1%. Inteiro, e é assim que sai.
    probability: linha.probability,
    isWon: linha.is_won,
    isLost: linha.is_lost,
    rotDays: linha.rot_days,
  }
}
