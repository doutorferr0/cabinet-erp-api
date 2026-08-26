/**
 * A varredura de sessões vencidas — a rotina que faltava.
 *
 * `get()` filtra por `expira_em`, então sessão vencida já não autentica: não há
 * buraco de segurança aqui. O que há é uma tabela que só cresce, porque
 * `destroy()` só roda no logout explícito e quem fecha o navegador nunca chama.
 * Este arquivo cobra as duas metades do conserto: a varredura apaga o que deve
 * (e SÓ o que deve), e o timer que a agenda morre junto com o servidor.
 */

import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  agendarColheitaDeSessoes,
  colherSessoesVencidas,
} from '../src/core/auth/armazem-de-sessao.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

/** Curto o bastante para o teste ver a varredura acontecer sem esperar a hora real. */
const INTERVALO_CURTO_MS = 50

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
})

afterAll(async () => {
  await banco?.encerrar()
})

/**
 * `minutos` negativos = já venceu.
 *
 * A tabela mora no banco de CONTROLE desde a `0088` — não tem RLS porque a sessão
 * atravessa as empresas do vínculo, e não mora no produto porque é ela que diz
 * QUAL banco de produto abrir.
 */
async function semearSessao(sid: string, minutos: number): Promise<void> {
  await banco.controle.query(
    `INSERT INTO sessions (sid, dados, expira_em)
     VALUES ($1, '{}'::jsonb, now() + make_interval(mins => $2))`,
    [sid, minutos],
  )
}

async function sidsVivos(prefixo: string): Promise<string[]> {
  const { rows } = await banco.controle.query<{ sid: string }>(
    'SELECT sid FROM sessions WHERE sid LIKE $1 ORDER BY sid',
    [`${prefixo}%`],
  )
  return rows.map((r) => r.sid)
}

/** Espera a condição virar verdade, ou desiste — poll é mais honesto que dormir um tanto fixo. */
async function ate(condicao: () => Promise<boolean>, limiteMs = 5_000): Promise<boolean> {
  const fim = Date.now() + limiteMs
  while (Date.now() < fim) {
    if (await condicao()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

/**
 * Espera a colheita JÁ EM VOO terminar — o que `close()` não faz.
 *
 * `parar()` é `clearInterval`: ele impede o PRÓXIMO tick, e nada mais. A consulta
 * que o último tick já disparou continua correndo e completa quando completar; se
 * isso acontecer depois de o teste semear a vencida, ela é apagada e a asserção
 * vira `expected [] to deeply equal [ 'fechado-vencida' ]` — vermelho no CI sob
 * carga, verde no re-run do mesmo sha.
 *
 * Quem denuncia a colheita pendente é o próprio pool, e sem consultar o banco: o
 * `pool.query()` da colheita registra o pedido de conexão de forma SÍNCRONA no
 * callback do timer — em `waitingCount` quando há client para reaproveitar, em
 * `totalCount` quando o pool abre um novo. Não existe instante em que ela esteja
 * em voo e invisível aqui. Com o timer já parado, pool inteiro ocioso e fila
 * vazia significa colheita nenhuma pendente, agora nem daqui a pouco — que é bem
 * mais forte do que dormir um tanto fixo e torcer.
 */
async function aguardarColheitaEmVoo(pool: Pool, limiteMs = 5_000): Promise<boolean> {
  const drenou = await ate(
    async () => pool.waitingCount === 0 && pool.idleCount === pool.totalCount,
    limiteMs,
  )
  // O `pg-pool` devolve a conexão ao ocioso ANTES de resolver a promessa da
  // consulta (`client.release()` e só então o callback). Ocioso é, portanto, um
  // átomo cedo demais: sem este tick a mais o `.catch(aoFalhar)` da colheita
  // ainda estaria por rodar quando o teste seguisse em frente.
  await new Promise((r) => setImmediate(r))
  return drenou
}

describe('a varredura apaga a vencida e só ela', () => {
  it('sobra exatamente a sessão viva', async () => {
    await semearSessao('varre-vencida', -1)
    await semearSessao('varre-viva', 60)

    const apagadas = await colherSessoesVencidas(banco.controle)

    expect(apagadas).toBeGreaterThanOrEqual(1)
    expect(await sidsVivos('varre-')).toEqual(['varre-viva'])
  })
})

describe('o timer não segura o processo', () => {
  it('a colheita agendada nasce com `unref`', () => {
    const colheita = agendarColheitaDeSessoes(banco.controle, {
      aoFalhar: () => {},
      intervaloMs: INTERVALO_CURTO_MS,
    })
    try {
      // Com referência viva o event loop nunca esvazia: a suíte trava no fim do
      // arquivo e o container só morre no SIGKILL.
      expect(colheita.timer.hasRef()).toBe(false)
    } finally {
      colheita.parar()
    }
  })

  it('`parar()` cala a varredura', async () => {
    const colheita = agendarColheitaDeSessoes(banco.controle, {
      aoFalhar: () => {},
      intervaloMs: INTERVALO_CURTO_MS,
    })
    colheita.parar()

    await semearSessao('parada-vencida', -1)
    await new Promise((r) => setTimeout(r, INTERVALO_CURTO_MS * 6))

    expect(await sidsVivos('parada-')).toEqual(['parada-vencida'])
  })
})

describe('esperar a colheita em voo', () => {
  it('só volta depois de a consulta terminar', async () => {
    // Guarda da guarda: espera que volte cedo demais devolve o `close` ao azar, e
    // o preço é um vermelho por carga, meses depois, num arquivo que ninguém
    // tocou. Aqui a colheita em voo é DE PROPÓSITO, então o caso é determinístico
    // — não depende de o runner estar apertado para cobrar.
    let terminou = false
    const emVoo = colherSessoesVencidas(banco.controle).then(() => {
      terminou = true
    })

    const drenou = await aguardarColheitaEmVoo(banco.controle)

    expect(drenou, 'o pool não voltou a ficar ocioso').toBe(true)
    expect(terminou, 'a espera voltou com a colheita ainda em voo').toBe(true)
    await emVoo
  })
})

describe('o servidor é quem agenda, e quem desagenda', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    app = await construirServidor({
      roteador: banco.roteador,
      segredoDeSessao: SEGREDO,
      intervaloDaColheitaMs: INTERVALO_CURTO_MS,
    })
    await app.ready()
  })

  it('com o servidor de pé a vencida some sozinha', async () => {
    await semearSessao('servidor-vencida', -1)
    await semearSessao('servidor-viva', 60)

    const colheu = await ate(async () => (await sidsVivos('servidor-')).length === 1)

    expect(colheu, 'a varredura do servidor não rodou dentro do limite').toBe(true)
    expect(await sidsVivos('servidor-')).toEqual(['servidor-viva'])
  })

  it('depois do `close` a varredura não roda mais', async () => {
    await app.close()
    // Antes de semear, e não depois: a colheita que o último tick disparou não é
    // violação nenhuma da regra sob teste — é ruído com 50ms de janela para
    // apagar a linha que só existe para provar que o TIMER morreu.
    const drenou = await aguardarColheitaEmVoo(banco.controle)
    expect(drenou, 'sobrou colheita em voo depois do `close`').toBe(true)

    await semearSessao('fechado-vencida', -1)
    await new Promise((r) => setTimeout(r, INTERVALO_CURTO_MS * 6))

    expect(await sidsVivos('fechado-')).toEqual(['fechado-vencida'])
  })
})
