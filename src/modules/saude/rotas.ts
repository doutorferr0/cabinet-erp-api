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
 * A contagem sai das URLs de RUNTIME, com o `GRANT SELECT` em `schema_migrations`
 * que as duas migrações iniciais dão. Manter credencial de dono viva no processo
 * que serve request só para responder health seria trocar a garantia por
 * conveniência.
 *
 * ## Prontidão passou a ser sobre N+1 bancos
 *
 * Com um banco por organização, "o banco está pronto?" deixou de ter sujeito
 * único. `/health/db` confere o CONTROLE e o produto de CADA organização
 * registrada, e soma as pendências. A soma é o número que o contrato já
 * publicava; o que mudou é o alcance.
 *
 * Conferir só o controle seria pior que não conferir: ele é pequeno, muda pouco,
 * e estaria verde justamente enquanto o schema de um cliente estivesse atrás do
 * código. O orquestrador leria "pronto" e mandaria tráfego para a instância que
 * serve 500 para aquela organização.
 *
 * Organização cujo banco não abre — senha ausente do ambiente, destino que não
 * responde, registry apontando para o lugar errado — derruba a prontidão
 * INTEIRA, com o código dela no `detail`. É a resposta certa: a instância não
 * consegue atender aquele cliente, e uma prontidão que ignora um cliente é uma
 * prontidão que mente sobre os outros.
 */

import type { RouteHandlerMethod } from 'fastify'
import { contarPendentes, DIRETORIO_CONTROLE } from '../../core/db/migrar.ts'
import { organizacoesRegistradas, type Roteador } from '../../core/tenancy/roteador.ts'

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

export function rotasDeSaude(roteador: Roteador): Record<string, RouteHandlerMethod> {
  return {
    Health: async (_req, reply) =>
      reply.send({
        status: 'ok',
        version: naoVazio(process.env.APP_VERSION),
        commit: naoVazio(process.env.APP_COMMIT),
      }),

    HealthDb: async (req, reply) => {
      try {
        const atrasados: string[] = []
        let pendentes = await contarPendentes(roteador.controle, DIRETORIO_CONTROLE)
        if (pendentes > 0) atrasados.push('controle')

        for (const organizacao of await organizacoesRegistradas(roteador.controle)) {
          const daOrganizacao = await contarPendentes(
            await roteador.daOrganizacao(organizacao.id),
          )
          if (daOrganizacao > 0) atrasados.push(organizacao.code)
          pendentes += daOrganizacao
        }

        if (pendentes > 0) {
          return reply.code(503).send({
            status: 'degraded',
            detail:
              'Há migração pendente — o schema está atrás do código em: ' +
              `${atrasados.join(', ')}.`,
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
