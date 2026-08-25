/**
 * O FIO que costura log, cabeçalho, `audit_log` e métrica — e as três armadilhas
 * que ele tinha antes de existir.
 *
 * As três valem enunciar, porque nenhuma delas dá sintoma:
 *
 * 1. **O `req.id` padrão do Fastify é um contador do processo** e reinicia a
 *    cada `restart`. Dois pedidos de dias diferentes com o mesmo nome no log.
 * 2. **O Fastify aceita o cabeçalho `request-id` do CLIENTE** como identificador
 *    do pedido, sem validar nada. Quem chama escolhia com que nome aparecia no
 *    nosso log — inclusive o nome de outra pessoa.
 * 3. **Rótulo de métrica vindo da URL crua** faz cada id virar uma série nova:
 *    um laço de `GET /api/x/<uuid>` derruba o processo por memória, e o caminho
 *    da derrubada é a própria observabilidade.
 *
 * Os casos abaixo medem o conserto das três, mais o que o operador precisa
 * conseguir fazer: pegar um identificador na resposta e achar aquele pedido.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { nivelDeLog, opcoesDeLog } from '../src/core/observabilidade/log.ts'
import {
  classeDoStatus,
  rotuloDeRota,
  zerarMetricas,
} from '../src/core/observabilidade/metricas.ts'
import { construirServidorDeOperacao } from '../src/core/observabilidade/operacao.ts'
import { COMMIT, SEM_CARIMBO, VERSAO } from '../src/core/observabilidade/versao.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

/** `cf-ray` de verdade: 16 hexadecimais, hífen, três letras de datacenter. */
const CF_RAY = '8f3c2a1b9d4e0007-GRU'

let banco: Banco
let app: FastifyInstance
let operacao: FastifyInstance

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  operacao = construirServidorDeOperacao(banco.runtime)
  await operacao.ready()
})

afterAll(async () => {
  await operacao?.close()
  await app?.close()
  await banco?.encerrar()
})

async function metricas(): Promise<string> {
  const r = await operacao.inject({ method: 'GET', url: '/metrics' })
  expect(r.statusCode).toBe(200)
  return r.body
}

// --- a identidade do binário ---------------------------------------------------

describe('qual código está no ar', () => {
  it('imagem sem carimbo responde `desconhecido`, nunca string vazia', async () => {
    // A suíte não roda a partir de imagem carimbada, então este é o caso do
    // `ARG` não preenchido — e ele TEM de ser distinguível de campo ausente:
    // um é imagem mal construída, o outro seria servidor velho.
    expect(VERSAO).toBe(SEM_CARIMBO)
    expect(COMMIT).toBe(SEM_CARIMBO)
    expect(VERSAO).not.toBe('')
  })

  it('a identidade aparece em /metrics, para quem lê de dentro da VM', async () => {
    expect(await metricas()).toContain(`cabinet_build_info{version="${VERSAO}"`)
  })

  it('e vai em TODA linha de log, pelo `base` do pino', () => {
    // Sem isto, um log copiado para um chamado deixa de dizer de qual imagem
    // saiu — e três deploys depois ninguém o amarra a um código.
    expect(opcoesDeLog().base).toMatchObject({
      servico: 'cabinet-api',
      versao: VERSAO,
      commit: COMMIT,
    })
  })
})

// --- o identificador do pedido -------------------------------------------------

describe('x-request-id', () => {
  it('sai na resposta de sucesso', async () => {
    const r = await app.inject({ method: 'GET', url: '/health' })

    expect(r.headers['x-request-id']).toBeTruthy()
  })

  it('sai TAMBÉM no 401 e no 404 — que são sobre o que alguém pergunta', async () => {
    const semSessao = await app.inject({ method: 'GET', url: '/api/partners' })
    const inexistente = await app.inject({ method: 'GET', url: '/api/inventado' })

    expect(semSessao.statusCode).toBe(401)
    expect(semSessao.headers['x-request-id']).toBeTruthy()
    expect(inexistente.statusCode).toBe(404)
    expect(inexistente.headers['x-request-id']).toBeTruthy()
  })

  it('o navegador pode LER o cabeçalho — senão a tela nunca o mostra', async () => {
    // A falha silenciosa clássica deste desenho: a lista segura do Fetch tem
    // sete cabeçalhos e `x-request-id` não é um deles. Sem `exposedHeaders`, o
    // servidor manda, o `curl` vê e o JavaScript da página NÃO — e é a página
    // que precisa, porque é dali que o operador copia o identificador.
    const r = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://localhost:5173' },
    })

    expect(r.headers['access-control-expose-headers']).toContain('x-request-id')
  })

  it('muda a cada pedido — não é contador que reinicia com o processo', async () => {
    const um = await app.inject({ method: 'GET', url: '/health' })
    const dois = await app.inject({ method: 'GET', url: '/health' })

    expect(um.headers['x-request-id']).not.toBe(dois.headers['x-request-id'])
  })

  it('NÃO aceita o `request-id` que o cliente mandar', async () => {
    // O padrão do Fastify aceitaria, e é a armadilha 2 do cabeçalho deste
    // arquivo: identificador escolhido por quem chama é log envenenável.
    const r = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'request-id': 'escolhido-por-quem-chama' },
    })

    expect(r.headers['x-request-id']).not.toBe('escolhido-por-quem-chama')
  })

  it('adota o `cf-ray`, que quem escreve é a Cloudflare — e só no formato dela', async () => {
    const legitimo = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'cf-ray': CF_RAY },
    })
    const forjado = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'cf-ray': 'nao-e-um-cf-ray; e uma frase inteira\ncom quebra' },
    })

    expect(legitimo.headers['x-request-id']).toBe(CF_RAY)
    expect(forjado.headers['x-request-id']).not.toContain('frase inteira')
  })
})

// --- as métricas ---------------------------------------------------------------

describe('métricas', () => {
  it('contam o pedido pela ROTA registrada, nunca pela URL que chegou', async () => {
    zerarMetricas()
    await app.inject({ method: 'GET', url: '/health' })

    const texto = await metricas()

    expect(texto).toContain(
      'cabinet_http_requests_total{method="GET",route="/health",status="2xx"} 1',
    )
  })

  it('URL de 404 não vira série — senão um laço enche a memória', async () => {
    zerarMetricas()
    for (const sufixo of ['a', 'b', 'c']) {
      await app.inject({ method: 'GET', url: `/api/inventado/${sufixo}` })
    }

    const texto = await metricas()

    // Três URLs distintas, UMA série: o rótulo colapsa em `(sem rota)`.
    expect(texto).toContain('route="(sem rota)",status="4xx"} 3')
    expect(texto).not.toContain('inventado')
  })

  it('o preflight do CORS não deixa `in_flight` NEGATIVO', async () => {
    // O defeito que este caso trava: o plugin de CORS encerra o `OPTIONS` dentro
    // do próprio `onRequest`, e hook que responde impede os seguintes de rodar.
    // Com o registro de pedidos atrás dele, `pedidoEntrou()` não rodava e
    // `pedidoSaiu()` rodava — o contador descia um a cada preflight, para
    // sempre. E `in_flight` é justamente a métrica que o runbook manda ler como
    // "sobe e não volta = pedido travado": ela mentiria no eixo em que se confia.
    zerarMetricas()

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/partners',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'POST',
      },
    })
    await app.inject({ method: 'GET', url: '/health' })

    expect(preflight.statusCode).toBe(204)
    // Zero, e não "algum número": tudo que entrou já saiu.
    expect(await metricas()).toContain('cabinet_http_requests_in_flight 0')
  })

  it('o tempo acumulado sai como `_seconds_total`, não como `_sum` órfão', async () => {
    // `_sum` é sufixo do par `_bucket`/`_count` de um histograma. Sozinho, ele
    // faz o raspador procurar um histograma que não existe.
    const texto = await metricas()

    expect(texto).toContain('cabinet_http_request_seconds_total{')
    expect(texto).not.toContain('cabinet_http_request_seconds_sum')
    // O histograma, esse, tem os três membros — e aí `_sum` é legítimo.
    expect(texto).toContain('cabinet_http_request_duration_seconds_bucket{le="+Inf"}')
    expect(texto).toContain('cabinet_http_request_duration_seconds_sum')
    expect(texto).toContain('cabinet_http_request_duration_seconds_count')
  })

  it('501 tem classe própria — é dívida declarada, não taxa de erro', () => {
    // O glue registra toda operação do contrato; a sem handler responde 501 de
    // propósito. Somados a `5xx`, eles fariam a taxa de erro nunca zerar, e taxa
    // que nunca zera é taxa que ninguém olha.
    expect(classeDoStatus(501)).toBe('501')
    expect(classeDoStatus(500)).toBe('5xx')
    expect(classeDoStatus(503)).toBe('5xx')
    expect(classeDoStatus(201)).toBe('2xx')
  })

  it('publicam o pool do banco — a fila que não aparece em métrica de HTTP', async () => {
    const texto = await metricas()

    expect(texto).toContain('cabinet_db_connections{state="waiting"}')
    expect(texto).toContain('cabinet_db_connections{state="idle"}')
  })

  it('a exposição termina em quebra de linha, senão some a última série', async () => {
    expect(await metricas()).toMatch(/\n$/)
  })

  it('rótulo de rota ausente vira um valor só, e não `undefined`', () => {
    expect(rotuloDeRota(undefined)).toBe('(sem rota)')
    expect(rotuloDeRota('')).toBe('(sem rota)')
    expect(rotuloDeRota('/api/partners/:id')).toBe('/api/partners/:id')
  })

  it('/metrics não exige sessão nem toca no banco — ele é de outra porta', async () => {
    // Serviço à parte, que o `cloudflared` não conhece e o compose publica só no
    // loopback. Se um dia isto virar rota do servidor do contrato, este caso
    // fica vermelho — e é para ficar.
    const r = await operacao.inject({ method: 'GET', url: '/metrics' })
    const noContrato = await app.inject({ method: 'GET', url: '/metrics' })

    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('version=0.0.4')
    expect(noContrato.statusCode).toBe(404)
  })
})

// --- o nível de log ------------------------------------------------------------

describe('nível de log', () => {
  it('vale `info` quando ninguém pede nada', () => {
    expect(nivelDeLog(undefined)).toBe('info')
    expect(nivelDeLog('')).toBe('info')
  })

  it('aceita o que o pino conhece', () => {
    expect(nivelDeLog('debug')).toBe('debug')
    expect(nivelDeLog('SILENT')).toBe('silent')
  })

  it('valor errado NÃO derruba o processo — o compose reiniciaria sem parar', () => {
    // Erro de digitação em nível de log virando indisponibilidade seria trocar
    // um incômodo por uma queda. A frase de aviso sai em stderr; o processo
    // segue em `info`.
    expect(nivelDeLog('debbug')).toBe('info')
  })
})
