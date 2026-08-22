/**
 * CORS — quem pode falar com esta API pelo navegador, e o que acontece com quem
 * não pode.
 *
 * O que estes casos protegem tem duas metades, e as duas falham CALADAS:
 *
 *   1. **O preflight não pode passar pela autenticação.** O `OPTIONS` que o
 *      navegador manda antes de uma escrita não carrega cookie — por desenho do
 *      Fetch, não por descuido. Um 401 ali faz o navegador desistir ANTES de
 *      mandar o pedido de verdade: o front quebra em toda escrita e o log do
 *      servidor mostra apenas anônimos batendo. O caso `sem sessão nenhuma`
 *      abaixo é o que trava a ordem de registro em `servidor.ts`.
 *   2. **Origem estranha não pode ser anunciada.** Com `credentials: true`, o
 *      cabeçalho `Access-Control-Allow-Origin` é literalmente a permissão para
 *      outra página ler a resposta COM a sessão de quem está logado. Um `*` que
 *      escorregasse para a lista não faria nenhum teste de comportamento falhar
 *      — só este.
 *
 * A asserção é sempre sobre `access-control-allow-origin`, e não sobre o status:
 * o preflight de origem recusada responde 204 do mesmo jeito. Quem recusa é o
 * navegador, ao não encontrar o próprio endereço no cabeçalho.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

/**
 * Literais, e não a constante importada: teste que lê a própria lista que mede
 * continua verde depois de trocarem a lista por `['*']`.
 */
const PRODUCAO = 'https://app.cabinetonline.cc'
const DEV_LOCALHOST = 'http://localhost:5173'
const DEV_LOOPBACK = 'http://127.0.0.1:5173'
const ESTRANHA = 'https://cabinet-online.cc.phishing.example'

let banco: Banco
let app: FastifyInstance

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

/**
 * O `OPTIONS` que o navegador manda sozinho antes de uma escrita. Sem cookie: o
 * Fetch não manda credencial no preflight, e é isso que o teste reproduz.
 */
function preflight(origem: string, metodo = 'POST', caminho = '/api/partners') {
  return app.inject({
    method: 'OPTIONS',
    url: caminho,
    headers: {
      origin: origem,
      'access-control-request-method': metodo,
      'access-control-request-headers': 'content-type',
    },
  })
}

describe('preflight de origem permitida', () => {
  it('responde para o front de produção, com credencial liberada', async () => {
    const r = await preflight(PRODUCAO)

    expect(r.statusCode).toBe(204)
    expect(r.headers['access-control-allow-origin']).toBe(PRODUCAO)
    // Sem esta linha o cookie de sessão não é enviado nem lido, e o CORS
    // "funciona" com toda chamada saindo deslogada.
    expect(r.headers['access-control-allow-credentials']).toBe('true')
  })

  it('responde para o dev do front, nos dois endereços da mesma máquina', async () => {
    for (const origem of [DEV_LOCALHOST, DEV_LOOPBACK]) {
      const r = await preflight(origem)
      expect(r.statusCode, origem).toBe(204)
      expect(r.headers['access-control-allow-origin'], origem).toBe(origem)
    }
  })

  it('anuncia os métodos de ESCRITA, e não só o trio padrão do plugin', async () => {
    const r = await preflight(PRODUCAO, 'PUT')
    const metodos = String(r.headers['access-control-allow-methods'])
      .split(',')
      .map((m) => m.trim())

    // O padrão de `@fastify/cors` é `GET,HEAD,POST`. Herdá-lo faria todo PUT,
    // PATCH e DELETE do contrato morrer no preflight — e `PUT` é o método que o
    // contrato usa para substituir o registro inteiro.
    expect(metodos).toEqual(expect.arrayContaining(['PUT', 'PATCH', 'DELETE']))
  })

  it('libera `content-type`, sem o qual nenhum corpo JSON atravessa', async () => {
    const r = await preflight(PRODUCAO)
    const cabecalhos = String(r.headers['access-control-allow-headers']).toLowerCase()

    expect(cabecalhos).toContain('content-type')
  })

  it('deixa o navegador guardar o preflight, para a escrita não virar duas viagens', async () => {
    const r = await preflight(PRODUCAO)

    expect(Number(r.headers['access-control-max-age'])).toBeGreaterThan(0)
  })

  it('sem sessão nenhuma — a borda não vê o preflight', async () => {
    // `/api/partners` é rota de DOMÍNIO: com cookie ausente, a borda responde
    // 401 no `onRequest`. Este 204 é a prova de que o CORS está registrado ANTES
    // dela. Inverter a ordem em `servidor.ts` faz este caso, e só este, ficar
    // vermelho — o resto da suíte não usa navegador e não percebe.
    const r = await preflight(PRODUCAO, 'DELETE', '/api/partners/qualquer-id')

    expect(r.statusCode).toBe(204)
    expect(r.headers['access-control-allow-origin']).toBe(PRODUCAO)
  })
})

describe('preflight de origem estranha', () => {
  it('NÃO anuncia permissão nenhuma para quem não está na lista', async () => {
    const r = await preflight(ESTRANHA)

    // A ausência do cabeçalho é a recusa: sem o próprio endereço aqui, o
    // navegador descarta a resposta e nunca manda o pedido real. O status 204
    // não autoriza nada — o preflight anuncia, não decide.
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('não escapa por prefixo parecido com o domínio de produção', async () => {
    // `https://app.cabinetonline.cc.phishing.example` COMEÇA com o domínio bom.
    // A comparação do plugin é por igualdade, e este caso é o que reprova quem
    // um dia a trocar por `startsWith` ou por expressão regular sem âncora.
    const r = await preflight(`${PRODUCAO}.phishing.example`)

    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('não escapa por outra porta na mesma máquina de dev', async () => {
    const r = await preflight('http://localhost:5174')

    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })
})

describe('resposta comum, fora do preflight', () => {
  it('carrega os cabeçalhos para a origem permitida', async () => {
    const r = await app.inject({ method: 'GET', url: '/health', headers: { origin: PRODUCAO } })

    expect(r.statusCode).toBe(200)
    expect(r.headers['access-control-allow-origin']).toBe(PRODUCAO)
    expect(r.headers['access-control-allow-credentials']).toBe('true')
  })

  it('não carrega nada para a origem estranha', async () => {
    const r = await app.inject({ method: 'GET', url: '/health', headers: { origin: ESTRANHA } })

    expect(r.statusCode).toBe(200)
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('varia por `Origin`, senão o cache serve a resposta de um para o outro', async () => {
    // Há um tunnel da Cloudflare na frente desta API (`deploy/`). Resposta com
    // `Access-Control-Allow-Origin` fixo e sem `Vary: Origin` é exatamente o que
    // faz um cache intermediário entregar a permissão de uma origem a outra.
    const r = await app.inject({ method: 'GET', url: '/health', headers: { origin: PRODUCAO } })

    expect(String(r.headers.vary).toLowerCase()).toContain('origin')
  })
})
