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

/**
 * A identidade do binário que respondeu, carimbada na imagem.
 *
 * **Entrou como PEDÁGIO, e o pedágio era um 500.** O `sync:contract` da fase C
 * do G10 trouxe `HealthStatus` com `version` e `commit` **obrigatórios** — campo
 * novo obrigatório derruba a rota velha, e `/health` passou a responder 500
 * porque o handler mandava só `{ status }`. É o caso já documentado de
 * "obrigatório novo mata rota que nada tem a ver".
 *
 * Vem do AMBIENTE e não do `package.json`: o que interessa é o commit publicado,
 * e a versão do manifesto não muda a cada deploy. `desconhecido` quando a imagem
 * foi construída sem carimbo — e é literal, nunca vazio nem ausente, porque o
 * contrato distingue "não sei" (imagem mal construída) de "não me disseram"
 * (servidor velho), e campo ausente confundiria os dois.
 */
const DESCONHECIDO = 'desconhecido'

function naoVazio(valor: string | undefined): string {
  return valor !== undefined && valor.trim() !== '' ? valor.trim() : DESCONHECIDO
}

export function rotasDeSaude(pool: Pool): Record<string, RouteHandlerMethod> {
  return {
    Health: async (_req, reply) =>
      reply.send({
        status: 'ok',
        version: naoVazio(process.env.APP_VERSION),
        commit: naoVazio(process.env.APP_COMMIT),
      }),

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
