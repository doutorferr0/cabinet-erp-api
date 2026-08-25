/**
 * As métricas do processo, contadas em memória e servidas em texto.
 *
 * ## Por que não tem biblioteca
 *
 * `prom-client` faz isto, e faria bem. Mas hoje **não existe nada raspando** —
 * não há Prometheus, não há Grafana, e o diagnóstico de produção é SSH mais
 * olho. Uma dependência instalada para um consumidor que não existe é a forma
 * mais comum de a stack crescer: ela entra "para o dia em que", e o dia em que
 * chega com a decisão já tomada. Contador em `Map` custa o que está escrito
 * aqui, e o formato de exposição é texto plano com regra de uma linha.
 *
 * O formato é o do Prometheus mesmo assim, e isso não é contradição: ele é
 * legível por gente (`curl` devolve texto alinhado, que é o caso de uso de hoje)
 * e por máquina (o dia em que alguém subir um raspador, funciona sem reescrever
 * nada). Os NOMES seguem a convenção de lá — inglês, unidade de base no sufixo
 * (`_seconds`, `_bytes`), `_total` em contador — porque nome de métrica é
 * interface para ferramenta, e traduzir brigaria com todo painel de exemplo que
 * alguém for copiar. Os comentários seguem em português, como o resto do repo.
 *
 * ## Cardinalidade é o defeito clássico, e ele é de segurança
 *
 * Rótulo com valor vindo de fora (a URL crua, por exemplo) faz cada pedido criar
 * uma série nova, e um laço de `GET /api/x?i=1..1e6` vira consumo de memória sem
 * limite — negação de serviço pelo caminho da observabilidade. Por isso o rótulo
 * de rota é o PADRÃO registrado (`/api/partners/:id`), que vem do contrato e é
 * finito, e o que não casou rota nenhuma colapsa num rótulo só. O teto de
 * `MAXIMO_DE_SERIES` é a rede embaixo disso: estourou, o excedente vai para um
 * balde único em vez de crescer.
 */

import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { Pool } from 'pg'
import { COMMIT, VERSAO } from './versao.ts'

/**
 * Os limites do histograma de duração, em SEGUNDOS.
 *
 * Escolhidos pelo que a gente precisa distinguir nesta aplicação: 5 ms separa
 * `/health` de qualquer coisa que toque o banco; 100–250 ms é a faixa em que uma
 * listagem com `q` vive; acima de 1 s é onde mora o defeito (índice faltando,
 * `pg_dump` concorrente, motor de impressão). Balde a mais custa uma linha e
 * nada mais — balde de menos apaga a diferença entre "lento" e "travado".
 */
const LIMITES_EM_SEGUNDOS = [0.005, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const

/** Teto de séries distintas por métrica. Ver o cabeçalho: é rede, não expectativa. */
const MAXIMO_DE_SERIES = 2048

/** O rótulo do que não casou rota nenhuma — 404, e a URL dele vem de fora. */
const SEM_ROTA = '(sem rota)'

/** O rótulo para onde o excedente vai quando o teto estoura. */
const EXCEDENTE = '(excedente)'

type Acumulado = {
  method: string
  rota: string
  classe: string
  pedidos: number
  segundos: number
}

const porSerie = new Map<string, Acumulado>()
const baldes = new Array<number>(LIMITES_EM_SEGUNDOS.length).fill(0)
let totalDePedidos = 0
let totalDeSegundos = 0
let emVoo = 0

/**
 * Contadores nomeados de coisa que não deveria acontecer. Ficam separados dos
 * pedidos porque a pergunta é outra: "houve algum?", não "quantos por rota?".
 */
const incidentes = new Map<string, number>()

/**
 * O atraso do laço de eventos, amostrado pelo próprio Node.
 *
 * É a métrica que denuncia o processo ocupado sem estar caído: enquanto ela
 * sobe, TODA rota fica lenta ao mesmo tempo, e ninguém acha a causa olhando rota
 * por rota. `resolution: 20` é amostragem a cada 20 ms — barato o bastante para
 * ficar ligado o tempo todo.
 *
 * Sem `reset()` na leitura, e é decisão: os percentis são ACUMULADOS desde o
 * boot. Resetar por leitura daria "desde a última vez que alguém olhou", que num
 * diagnóstico feito a `curl` é uma janela que muda de tamanho conforme a pressa
 * de quem digita — e que somem para o segundo leitor. O preço é que a subida do
 * processo entra na conta (p50 na casa das dezenas de ms num processo recém
 * subido, sem carga) e que um pico velho demora a sair. Está dito em
 * `deploy/OPERACAO.md` §4, junto com o pedido de ler `uptime` na mesma leitura.
 */
const atrasoDoLaco = monitorEventLoopDelay({ resolution: 20 })
atrasoDoLaco.enable()

/**
 * A rota como RÓTULO: o padrão registrado, nunca a URL que chegou.
 *
 * `routeOptions.url` é `/api/partners/:partnerId/contacts/:contactId`, que é
 * finito porque vem do contrato. `req.url` seria o valor de cada id, e cada id
 * uma série nova — ver o cabeçalho.
 */
export function rotuloDeRota(padrao: string | undefined): string {
  return padrao === undefined || padrao === '' ? SEM_ROTA : padrao
}

/**
 * `2xx`, `4xx`, `5xx` — a classe basta, porque 200 e 201 respondem a mesma
 * pergunta. Com **uma exceção: 501 é classe própria.**
 *
 * Nesta aplicação 501 não é falha, é ESTADO DOCUMENTADO: o glue registra toda
 * operação do contrato, e a que ainda não tem handler responde 501 de propósito
 * ("existe no contrato, o backend não chegou nela"). Somá-lo a `5xx` deixaria a
 * taxa de erro permanentemente longe de zero, e taxa de erro que nunca zera é
 * taxa que ninguém olha — o 500 de verdade entraria no meio sem mudar o número.
 */
export function classeDoStatus(status: number): string {
  if (status === 501) return '501'
  return `${Math.floor(status / 100)}xx`
}

/** Um pedido entrou. O par de `pedidoSaiu` — ver `emVoo` no cabeçalho de `/metrics`. */
export function pedidoEntrou(): void {
  emVoo += 1
}

/**
 * Um pedido terminou. `duracaoEmMs` vem do relógio monotônico de quem chama.
 *
 * Chamado no `onResponse`, que roda mesmo quando o handler explodiu — pedido que
 * termina em 500 conta como pedido, senão a taxa de erro é medida sobre um
 * denominador que exclui os erros.
 */
export function pedidoSaiu(
  method: string,
  rota: string,
  status: number,
  duracaoEmMs: number,
): void {
  emVoo -= 1

  const segundos = duracaoEmMs / 1000
  totalDePedidos += 1
  totalDeSegundos += segundos

  // Histograma do Prometheus é CUMULATIVO: o balde `le=0.1` conta tudo que levou
  // até 100 ms, inclusive o que já foi contado em `le=0.05`. Somar só no balde
  // exato daria uma distribuição que nenhum `histogram_quantile` lê. O que passou
  // do último limite não entra em balde nenhum — ele é o `+Inf`, e o `+Inf` sai
  // de `totalDePedidos`, que já conta tudo.
  let indice = LIMITES_EM_SEGUNDOS.findIndex((limite) => segundos <= limite)
  if (indice !== -1) {
    for (; indice < baldes.length; indice += 1) baldes[indice] = (baldes[indice] ?? 0) + 1
  }

  const classe = classeDoStatus(status)
  const chave = `${method} ${rota} ${classe}`
  const existente = porSerie.get(chave)
  if (existente !== undefined) {
    existente.pedidos += 1
    existente.segundos += segundos
    return
  }

  if (porSerie.size >= MAXIMO_DE_SERIES) {
    const balde = porSerie.get(EXCEDENTE) ?? {
      method: EXCEDENTE,
      rota: EXCEDENTE,
      classe,
      pedidos: 0,
      segundos: 0,
    }
    balde.pedidos += 1
    balde.segundos += segundos
    porSerie.set(EXCEDENTE, balde)
    return
  }

  porSerie.set(chave, { method, rota, classe, pedidos: 1, segundos })
}

/**
 * Registra que aconteceu algo que não deveria.
 *
 * Nome fixo, escrito no código — nunca derivado de dado do pedido, pelo mesmo
 * motivo de cardinalidade do cabeçalho.
 */
export function incidente(nome: string): void {
  incidentes.set(nome, (incidentes.get(nome) ?? 0) + 1)
}

/** Os incidentes que existem. Declarados para saírem ZERADOS na exposição. */
export const INCIDENTES_CONHECIDOS = [
  /** Resposta 5xx que o `setErrorHandler` teve de traduzir. */
  'erro_nao_tratado',
  /** O rastro de auditoria não entrou e derrubou a mutação junto. Ver `borda.ts`. */
  'auditoria_recusada',
  /** A varredura de sessões vencidas falhou — a tabela `sessions` só cresce. */
  'colheita_de_sessoes',
] as const

for (const nome of INCIDENTES_CONHECIDOS) incidentes.set(nome, 0)

/**
 * Escapa um valor de rótulo. Barra, aspas e quebra de linha, nesta ordem — a
 * barra primeiro, senão ela escaparia o escape que a aspas acabou de pôr.
 */
function escapar(valor: string): string {
  return valor.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
}

function linha(nome: string, rotulos: Record<string, string>, valor: number): string {
  const pares = Object.entries(rotulos)
    .map(([chave, v]) => `${chave}="${escapar(v)}"`)
    .join(',')
  return `${nome}{${pares}} ${valor}`
}

/**
 * O texto que `/metrics` devolve.
 *
 * `pool` entra por parâmetro e não por import: o pool é do processo, e uma
 * métrica que fosse buscar a própria conexão passaria a MEXER no que mede. Estas
 * leituras são todas de memória — `/metrics` não abre transação, não consulta o
 * banco e não pode ser o que derruba o servidor quando alguém raspa de segundo
 * em segundo.
 */
export function exposicao(pool: Pool): string {
  const l: string[] = []

  l.push('# HELP cabinet_build_info Qual binário está respondendo (valor sempre 1).')
  l.push('# TYPE cabinet_build_info gauge')
  l.push(
    linha(
      'cabinet_build_info',
      { version: VERSAO, commit: COMMIT, node: process.versions.node },
      1,
    ),
  )

  l.push('# HELP cabinet_http_requests_total Pedidos concluídos, por método, rota e classe.')
  l.push('# TYPE cabinet_http_requests_total counter')
  for (const s of porSerie.values()) {
    l.push(
      linha(
        'cabinet_http_requests_total',
        { method: s.method, route: s.rota, status: s.classe },
        s.pedidos,
      ),
    )
  }

  // `_seconds_total`, e NÃO `_seconds_sum`: o sufixo `_sum` é reservado ao par
  // `_bucket`/`_count` de um histograma, e um `_sum` órfão faz um raspador
  // procurar o histograma que não existe. Isto aqui é outra coisa — um contador
  // de tempo ACUMULADO, na forma de `process_cpu_seconds_total`. Dividido pelo
  // `requests_total` da mesma série, dá a média por rota.
  l.push('# HELP cabinet_http_request_seconds_total Tempo acumulado por método e rota.')
  l.push('# TYPE cabinet_http_request_seconds_total counter')
  for (const s of porSerie.values()) {
    l.push(
      linha(
        'cabinet_http_request_seconds_total',
        { method: s.method, route: s.rota, status: s.classe },
        arredondar(s.segundos),
      ),
    )
  }

  l.push('# HELP cabinet_http_request_duration_seconds Distribuição da duração dos pedidos.')
  l.push('# TYPE cabinet_http_request_duration_seconds histogram')
  LIMITES_EM_SEGUNDOS.forEach((limite, i) => {
    l.push(
      linha('cabinet_http_request_duration_seconds_bucket', { le: String(limite) }, baldes[i] ?? 0),
    )
  })
  l.push(linha('cabinet_http_request_duration_seconds_bucket', { le: '+Inf' }, totalDePedidos))
  l.push(`cabinet_http_request_duration_seconds_sum ${arredondar(totalDeSegundos)}`)
  l.push(`cabinet_http_request_duration_seconds_count ${totalDePedidos}`)

  l.push('# HELP cabinet_http_requests_in_flight Pedidos que entraram e ainda não saíram.')
  l.push('# TYPE cabinet_http_requests_in_flight gauge')
  l.push(`cabinet_http_requests_in_flight ${emVoo}`)

  l.push('# HELP cabinet_incidents_total Coisas que não deveriam ter acontecido.')
  l.push('# TYPE cabinet_incidents_total counter')
  for (const [nome, quantas] of incidentes) {
    l.push(linha('cabinet_incidents_total', { kind: nome }, quantas))
  }

  // O pool do `pg` publica os três números que interessam. `waiting` acima de
  // zero de forma sustentada é o sintoma que precede o timeout: há mais pedido
  // querendo conexão do que conexão no pool, e a fila não aparece em nenhuma
  // métrica de HTTP — de fora, parece só "ficou lento".
  l.push('# HELP cabinet_db_connections Conexões do pool do processo.')
  l.push('# TYPE cabinet_db_connections gauge')
  l.push(linha('cabinet_db_connections', { state: 'total' }, pool.totalCount))
  l.push(linha('cabinet_db_connections', { state: 'idle' }, pool.idleCount))
  l.push(linha('cabinet_db_connections', { state: 'waiting' }, pool.waitingCount))

  l.push('# HELP cabinet_process_uptime_seconds Há quanto tempo ESTE processo subiu.')
  l.push('# TYPE cabinet_process_uptime_seconds gauge')
  l.push(`cabinet_process_uptime_seconds ${arredondar(process.uptime())}`)

  const memoria = process.memoryUsage()
  l.push('# HELP cabinet_process_memory_bytes Memória do processo.')
  l.push('# TYPE cabinet_process_memory_bytes gauge')
  l.push(linha('cabinet_process_memory_bytes', { kind: 'rss' }, memoria.rss))
  l.push(linha('cabinet_process_memory_bytes', { kind: 'heap_used' }, memoria.heapUsed))
  l.push(linha('cabinet_process_memory_bytes', { kind: 'heap_total' }, memoria.heapTotal))

  // Nanossegundos no `histogram` do Node, segundos aqui: a unidade de base do
  // formato. Converter na borda é o mesmo princípio do dinheiro em centavos.
  l.push('# HELP cabinet_event_loop_delay_seconds Atraso do laço de eventos.')
  l.push('# TYPE cabinet_event_loop_delay_seconds gauge')
  l.push(
    linha(
      'cabinet_event_loop_delay_seconds',
      { quantile: '0.5' },
      nsParaS(atrasoDoLaco.percentile(50)),
    ),
  )
  l.push(
    linha(
      'cabinet_event_loop_delay_seconds',
      { quantile: '0.99' },
      nsParaS(atrasoDoLaco.percentile(99)),
    ),
  )
  l.push(linha('cabinet_event_loop_delay_seconds', { quantile: 'max' }, nsParaS(atrasoDoLaco.max)))

  // Exposição do Prometheus termina em quebra de linha. Sem ela, raspador
  // estrito descarta a ÚLTIMA série — e a última série é sempre a que ninguém
  // percebe que sumiu.
  return `${l.join('\n')}\n`
}

function arredondar(valor: number): number {
  return Math.round(valor * 1e6) / 1e6
}

function nsParaS(nanossegundos: number): number {
  return Number.isFinite(nanossegundos) ? arredondar(nanossegundos / 1e9) : 0
}

/** Zera tudo. Existe para o TESTE, que precisa medir a partir de um estado conhecido. */
export function zerarMetricas(): void {
  porSerie.clear()
  baldes.fill(0)
  totalDePedidos = 0
  totalDeSegundos = 0
  emVoo = 0
  incidentes.clear()
  for (const nome of INCIDENTES_CONHECIDOS) incidentes.set(nome, 0)
}
