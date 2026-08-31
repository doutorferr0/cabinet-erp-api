/**
 * O servidor de OPERAÇÃO — outro processo de escuta, na mesma aplicação.
 *
 * ## Por que não é uma rota do servidor principal
 *
 * A regra da fase é dura e continua valendo: **rota que não está no contrato não
 * existe**. Pôr `/metrics` no `openapi-v1.json` para ganhar o direito de servi-lo
 * teria três preços, e nenhum deles é pequeno:
 *
 *   1. o codegen do front geraria cliente e hook para uma rota que tela nenhuma
 *      vai chamar — o contrato deixaria de descrever só o produto;
 *   2. a operação nasceria exigindo sessão (herança do `security` do topo), e
 *      raspador de métrica não faz login. Abrir `security: []` para ela seria
 *      publicar o inventário interno do processo na internet;
 *   3. ela sairia pelo túnel, porque o túnel aponta para `api:3000` e serve o
 *      que estiver lá.
 *
 * Um SEGUNDO listener não é rota do contrato — é outra porta, do mesmo processo,
 * que o `cloudflared` não conhece. No `docker-compose.prod.yml` ela é publicada
 * em `127.0.0.1`, o que a torna alcançável por quem já está dentro da VM por SSH,
 * que é exatamente quem lê métrica hoje, e por mais ninguém: pacote que vem de
 * fora não casa a regra de DNAT do loopback.
 *
 * O cabeçalho do compose diz "nenhuma porta publicada no host". Esta é a
 * exceção, e está escrita lá com o motivo — exceção não declarada é como a
 * regra morre.
 *
 * ## Por que ele não tem log
 *
 * `logger: false`. Raspador bate de 15 em 15 segundos; com log, o registro do
 * processo viraria majoritariamente o registro de alguém perguntando como o
 * processo está. E a leitura é de memória: `/metrics` não abre transação nem
 * consulta o banco, então não há o que auditar nem o que dar errado devagar.
 */

import Fastify, { type FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { exposicao } from './metricas.ts'

/**
 * 9464. Fora da faixa efêmera do Linux (32768+), então nenhum cliente sorteia
 * esta porta por acidente, e não é a 9090/9100 de nada conhecido — a máquina não
 * tem Prometheus nem node_exporter, e escolher a porta deles convidaria a
 * confusão no dia em que tiver.
 */
export const PORTA_DE_OPERACAO_PADRAO = 9464

/**
 * O `Content-Type` da exposição do Prometheus. A versão importa: raspador que
 * receba `text/plain` sem `version=0.0.4` cai no modo de adivinhar formato.
 */
const TIPO_DA_EXPOSICAO = 'text/plain; version=0.0.4; charset=utf-8'

export function construirServidorDeOperacao(pool: Pool): FastifyInstance {
  const app = Fastify({ logger: false })

  app.get('/metrics', async (_req, reply) => reply.type(TIPO_DA_EXPOSICAO).send(exposicao(pool)))

  return app
}

/**
 * Sobe o servidor de operação, e **não derruba a aplicação se não conseguir**.
 *
 * A inversão é de propósito: métrica é para saber o que o servidor está fazendo,
 * então ela nunca pode ser o motivo de o servidor não estar fazendo nada. Porta
 * ocupada vira um `warn` no log do processo principal — que é onde alguém vai
 * procurar quando o `curl` na 9464 não responder — e a aplicação segue servindo.
 *
 * Devolve `null` quando não subiu, para quem chama saber que não há o que fechar.
 */
export async function subirOperacao(
  pool: Pool,
  porta: number,
  avisar: (erro: unknown) => void,
): Promise<FastifyInstance | null> {
  const app = construirServidorDeOperacao(pool)
  try {
    // `0.0.0.0` dentro do container; quem recorta o alcance é o `ports:` do
    // compose, que publica só no loopback do host. Escutar em `127.0.0.1` aqui
    // deixaria a porta inalcançável até de dentro da rede do compose, porque o
    // loopback do container não é o do host.
    await app.listen({ port: porta, host: '0.0.0.0' })
    return app
  } catch (erro) {
    avisar(erro)
    await app.close().catch(() => {})
    return null
  }
}
