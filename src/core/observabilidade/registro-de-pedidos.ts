/**
 * UMA linha de log por pedido, e o identificador dele de volta no cabeçalho.
 *
 * ## Por que o registro embutido do Fastify foi desligado
 *
 * `disableRequestLogging: true` em `servidor.ts`, e a troca é deliberada. O que
 * vem de fábrica são duas linhas por pedido (`incoming request` e
 * `request completed`) com método, url e status — e nada do que é NOSSO. Numa
 * aplicação por empresa, a linha que não diz de que empresa e de que operador o
 * pedido era responde "houve um 500" e não responde "de quem". A pergunta que se
 * faz num incidente é sempre a segunda.
 *
 * Aqui a linha de conclusão sai completa: identificador, operação do contrato,
 * rota registrada, método, status, duração, empresa e ator. É uma linha só por
 * pedido — duas dobrariam o volume para repetir o que a primeira já disse.
 *
 * A linha de ENTRADA continua existindo, em `debug`: em `info` ela é ruído, e o
 * pedido que entra e não sai — o motivo pelo qual alguém quereria vê-la — está
 * medido em `cabinet_http_requests_in_flight`, que responde isso sem gastar uma
 * linha por pedido saudável.
 *
 * ## Empresa e ator saem do request, não de um logger filho
 *
 * A tentação é `req.log = req.log.child({ empresa, ator })` na borda, para que
 * TODA linha do pedido já venha com contexto. Não é preciso: o `reqId` está em
 * todas elas por construção, e ele leva a esta linha, que tem o resto. Um `child`
 * a mais por pedido pagaria alocação em todo pedido para poupar um `join` que só
 * acontece quando alguém está investigando.
 *
 * ## O cabeçalho `x-request-id`
 *
 * Posto no `onRequest`, antes de tudo, e por isso ele sai também no 401 da borda,
 * no 404 e no 500 — que são exatamente as respostas sobre as quais alguém vai
 * perguntar. É o que fecha o ciclo: o operador vê o identificador na tela, e ele
 * casa com a linha de log e com o `payload` do `audit_log`.
 *
 * Ele precisa de `exposedHeaders` no CORS para o navegador conseguir LER (a lista
 * segura do Fetch não o inclui) — está declarado em `servidor.ts`. Sem isso o
 * cabeçalho chega e o JavaScript da página não enxerga, que é a falha silenciosa
 * clássica desse desenho.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify'
import fp from 'fastify-plugin'
import '../http/tipos.ts'
import { classeDoStatus, incidente, pedidoEntrou, pedidoSaiu, rotuloDeRota } from './metricas.ts'

/** O `operationId` do contrato, que o glue pendura no schema da rota. */
function operacaoDoRequest(req: FastifyRequest): string | null {
  const schema = req.routeOptions.schema as { operationId?: unknown } | undefined
  return typeof schema?.operationId === 'string' ? schema.operationId : null
}

async function plugin(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id)
    pedidoEntrou()
    req.log.debug({ metodo: req.method, url: req.url }, 'pedido recebido')
  })

  app.addHook('onResponse', async (req, reply) => {
    const rota = rotuloDeRota(req.routeOptions.url)
    const duracao = reply.elapsedTime

    pedidoSaiu(req.method, rota, reply.statusCode, duracao)
    // 501 fica de fora: é operação do contrato sem handler, e isso é estado
    // conhecido, não incidente. Ver `classeDoStatus`.
    if (reply.statusCode >= 500 && reply.statusCode !== 501) incidente('erro_nao_tratado')

    req.log.info(
      {
        operacao: operacaoDoRequest(req),
        rota,
        metodo: req.method,
        status: reply.statusCode,
        classe: classeDoStatus(reply.statusCode),
        // Duas casas: abaixo disso a diferença não decide nada, e o log fica com
        // dezessete dígitos de ponto flutuante em toda linha.
        duracaoMs: Math.round(duracao * 100) / 100,
        // `empresaAtiva` só existe em rota de domínio; `null` em rota pública é
        // a verdade, não falta de dado.
        empresa: req.empresaAtiva ?? null,
        ator: req.session?.employeeId ?? null,
      },
      'pedido concluído',
    )
  })
}

export const registroDePedidos = fp(plugin, { name: 'cabinet-registro-de-pedidos' })
