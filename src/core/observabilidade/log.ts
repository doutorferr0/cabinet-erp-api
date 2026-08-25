/**
 * Como o log SAI. Uma linha JSON por evento, em stdout, e mais nada.
 *
 * O destino é stdout de propósito: o processo não abre arquivo, não roda, não
 * corta nada. Quem faz isso é o Docker, com `json-file` + `max-size`/`max-file`
 * no `docker-compose.prod.yml` — porque um processo que gerencia o próprio
 * arquivo de log perde o que escreveu entre o `SIGTERM` e o `SIGKILL`, e porque
 * a rotação passaria a ser mais um código nosso para dar errado às 3 da manhã.
 *
 * ## O que toda linha carrega
 *
 * `servico`, `versao` e `commit` entram no `base`, ou seja: em TODA linha, sem
 * ninguém lembrar de passá-los. Isso é o que faz um log copiado para um chamado
 * continuar dizendo de qual imagem ele saiu — linha de log sem versão é linha
 * que, três deploys depois, ninguém consegue amarrar a um código.
 *
 * `pid` e `hostname` vêm do padrão do pino e são REPOSTOS aqui à mão: definir
 * `base` substitui o padrão inteiro em vez de acrescentar a ele. Em container o
 * `hostname` é o id curto, que é como se distinguem duas réplicas do mesmo
 * serviço no dia em que houver duas.
 *
 * ## Horário em ISO, e não em epoch
 *
 * O padrão do pino é milissegundos desde 1970. Máquina prefere; gente não lê.
 * Como a ferramenta de diagnóstico de hoje é `docker logs` mais `jq` mais olho,
 * a legibilidade ganha — e ISO em UTC continua ordenando por comparação de
 * texto, então nada se perde do lado da máquina. A função é escrita à mão porque
 * `pino.stdTimeFunctions` exigiria importar `pino` direto, e ele é dependência
 * TRANSITIVA do Fastify: importar o que não está no `package.json` é depender de
 * uma resolução que a próxima atualização pode mudar.
 */

import os from 'node:os'
import { COMMIT, VERSAO } from './versao.ts'

/** Os níveis do pino. `silent` desliga tudo, e é legítimo (o teste usa). */
const NIVEIS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])

const NIVEL_PADRAO = 'info'

/**
 * O nível pedido em `CABINET_LOG_NIVEL`, ou `info`.
 *
 * Valor inválido NÃO derruba o processo — o compose reinicia sem parar, e um
 * erro de digitação em nível de log viraria indisponibilidade. Mas também não
 * passa calado: quem escreveu `CABINET_LOG_NIVEL=debbug` e não viu nada mudar
 * precisa de uma frase, senão vai concluir que o log não funciona. A frase sai
 * em stderr para não sujar o fluxo JSON de stdout.
 */
export function nivelDeLog(bruto: string | undefined = process.env.CABINET_LOG_NIVEL): string {
  const pedido = bruto?.trim().toLowerCase()
  if (pedido === undefined || pedido === '') return NIVEL_PADRAO
  if (NIVEIS.has(pedido)) return pedido
  process.stderr.write(
    `CABINET_LOG_NIVEL=${pedido} não é um nível conhecido; seguindo em ${NIVEL_PADRAO}. ` +
      `Conhecidos: ${[...NIVEIS].join(', ')}.\n`,
  )
  return NIVEL_PADRAO
}

export function opcoesDeLog() {
  return {
    level: nivelDeLog(),
    base: {
      pid: process.pid,
      hostname: os.hostname(),
      servico: 'cabinet-api',
      versao: VERSAO,
      commit: COMMIT,
    },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    /**
     * Guarda, não remendo: hoje NENHUM caminho loga cabeçalho ou corpo — o
     * serializador padrão do Fastify emite método, url, host e ip, e o registro
     * embutido está desligado (ver `registro-de-pedidos.ts`). Isto existe para o
     * dia em que alguém acrescentar um `req.log.info({ headers })` para depurar
     * e esquecer de tirar: o cookie de sessão num arquivo de log é sessão
     * roubável por quem tiver leitura do disco.
     */
    redact: {
      paths: [
        'req.headers.cookie',
        'req.headers.authorization',
        'password',
        '*.password',
        'senha',
        '*.senha',
      ],
      remove: true,
    },
  }
}
