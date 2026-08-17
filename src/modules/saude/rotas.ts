/**
 * Prova de vida e prova de prontidão.
 *
 * `/health` diz que o processo responde. `/health/db` diz que ele está PRONTO —
 * banco alcançável e migração aplicada. São perguntas diferentes: um processo
 * que sobe com o schema velho responde `/health` e serviria 500 em toda rota.
 *
 * O 503 daqui é a única resposta de erro do contrato que não é problem+json, e
 * está escrito lá: quem lê prontidão é orquestrador, e ele quer o documento —
 * não uma frase em `detail` para parsear.
 *
 * A contagem sai da URL de RUNTIME, com o `GRANT SELECT` que a migração 0003 deu
 * em `schema_migrations`. Manter credencial de dono viva no processo que serve
 * request só para responder health seria trocar a garantia por conveniência.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { Pool } from 'pg'
import { contarPendentes } from '../../core/db/migrar.ts'

export function rotasDeSaude(pool: Pool): Record<string, RouteHandlerMethod> {
  return {
    Health: async (_req, reply) => reply.send({ status: 'ok' }),

    HealthDb: async (req, reply) => {
      try {
        const pendentes = await contarPendentes(pool)
        if (pendentes > 0) {
          return reply.code(503).send({
            status: 'degraded',
            detail: 'Há migração pendente — o schema deste banco está atrás do código.',
            pendingMigrations: pendentes,
          })
        }
        return reply.send({ status: 'ok', detail: null, pendingMigrations: 0 })
      } catch (erro) {
        req.log.error({ err: erro }, 'health/db falhou')
        return reply.code(503).send({
          status: 'down',
          detail: 'Banco inalcançável.',
          pendingMigrations: null,
        })
      }
    },
  }
}
