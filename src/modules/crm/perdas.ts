/**
 * `/api/crm/lost-reasons` e o relatório de perdas.
 *
 * O catálogo existe para a pergunta "por que perdemos" ser SOMÁVEL no fim do ano
 * — texto livre viraria trinta grafias da mesma coisa, e o relatório contaria
 * "preço", "Preço" e "preço alto" como três motivos distintos.
 *
 * **Quem soma é o servidor**, e o contrato explica por quê: contar do lado do
 * cliente exigiria baixar todas as perdas do período, e a listagem tem teto de
 * 100 por página — o número sairia certo na empresa pequena e errado, sem
 * sintoma, na primeira que passasse do teto.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { camposInvalidos, naoEncontrado, pedidoInvalido, TIPO } from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/** A whitelist que o contrato publica: "`sortBy` aceita `name` e `active`". */
export const CAMPOS: MapaDeCampos = {
  name: { coluna: 'name', variante: 'text' },
  active: { coluna: 'active', variante: 'boolean' },
}

type LinhaDeMotivo = { id: string; name: string; active: boolean }

type CorpoDeMotivo = { name?: string; active?: boolean }

export function rotasDePerdas(): Record<string, RouteHandlerMethod> {
  return {
    ListCrmLostReasons: async (req, reply) => {
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS,
        buscaEm: ['name'],
        ordemPadrao: 'name',
      })
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeMotivo & { total: string }>(
        `SELECT count(*) OVER () AS total, id, name, active
           FROM crm_lost_reasons
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )
      return reply.send({
        rows: rows.map(({ id, name, active }) => ({ id, name, active })),
        total: Number(rows[0]?.total ?? 0),
      })
    },

    CreateCrmLostReason: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeMotivo

      const { rows } = await cliente.query<LinhaDeMotivo>(
        `INSERT INTO crm_lost_reasons (tenant_id, name, active) VALUES ($1,$2,$3)
         RETURNING id, name, active`,
        [empresa, exigirNome(corpo.name), corpo.active !== false],
      )
      return reply.code(201).send(rows[0])
    },

    UpdateCrmLostReason: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeMotivo

      const { rows } = await cliente.query<LinhaDeMotivo>(
        `UPDATE crm_lost_reasons SET name = $2, active = $3, updated_at = now()
          WHERE id = $1 RETURNING id, name, active`,
        [id, exigirNome(corpo.name), corpo.active !== false],
      )
      const linha = rows[0]
      if (linha === undefined) throw naoEncontrado('Motivo de perda não encontrado.')
      return reply.send(linha)
    },

    GetCrmLostReasonsReport: async (req, reply) => {
      const consulta = req.query as { from?: string; to?: string; pipelineId?: string }
      // `from` e `to` são obrigatórios no contrato, e o glue já os cobra. A ordem
      // entre eles, não: período invertido devolveria zero perdas em silêncio, e
      // quem lê concluiria que o trimestre foi perfeito.
      const de = consulta.from as string
      const ate = consulta.to as string
      if (de > ate) {
        throw pedidoInvalido('O início do período não pode ser depois do fim.', TIPO.generico)
      }

      // Sessão sem empresa ativa devolve o período ecoado e zero — o relatório é
      // leitura, e a semântica de lista vazia vale aqui na forma dele. O eco de
      // `from`/`to` é o contrato: "o cliente pediu, o servidor confirma o que usou".
      if (req.db === undefined) return reply.send({ from: de, to: ate, total: 0, rows: [] })

      const valores: unknown[] = [de, ate]
      let filtroDeFunil = ''
      if (consulta.pipelineId) {
        valores.push(consulta.pipelineId)
        filtroDeFunil = ` AND o.pipeline_id = $${valores.length}`
      }

      // Uma consulta só, agrupando no banco. `LEFT JOIN` no motivo porque a linha
      // SEM motivo tem de aparecer: ela só nasce de registro migrado (o `PATCH
      // .../stage` exige o motivo), e omiti-la faria a soma das linhas não bater
      // com o total — divergência que ninguém explica olhando a tela.
      const { rows } = await req.db.query<{
        lost_reason_id: string | null
        lost_reason_name: string | null
        count: string
      }>(
        `SELECT o.lost_reason_id, m.name AS lost_reason_name, count(*)::text AS count
           FROM crm_opportunities o
           JOIN crm_stages s ON s.id = o.stage_id
           LEFT JOIN crm_lost_reasons m ON m.id = o.lost_reason_id
          WHERE s.is_lost
            AND o.closed_at IS NOT NULL
            AND o.closed_at::date BETWEEN $1 AND $2${filtroDeFunil}
          GROUP BY o.lost_reason_id, m.name
          ORDER BY count(*) DESC, m.name`,
        valores,
      )

      const linhas = rows.map((linha) => ({
        lostReasonId: linha.lost_reason_id,
        // O contrato manda o servidor escolher o texto da linha sem motivo. Deixar
        // `null` obrigaria cada tela a inventar o seu, e o relatório impresso
        // sairia com um rótulo em cada lugar.
        lostReasonName: linha.lost_reason_name ?? 'Sem motivo informado',
        count: Number(linha.count),
      }))

      return reply.send({
        from: de,
        to: ate,
        // Somado das próprias linhas, e o contrato diz que as duas contas têm de
        // bater — é a divergência entre elas que denunciaria perda escapando do
        // agrupamento. Como a linha sem motivo entra, elas batem por construção.
        total: linhas.reduce((soma, linha) => soma + linha.count, 0),
        rows: linhas,
      })
    },
  }
}

function exigirNome(nome: string | undefined): string {
  const texto = (nome ?? '').trim()
  if (texto === '') {
    throw camposInvalidos([{ path: 'name', message: 'O motivo precisa de um nome.' }])
  }
  return texto
}
