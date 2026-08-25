/**
 * Entrada do processo.
 *
 * Repare no que ele NÃO faz: não aplica migração. Subir servidor e migrar banco
 * são operações com privilégios diferentes — a migração roda como dono, o
 * servidor não. Juntá-las obrigaria o processo que serve request a carregar a
 * credencial que pode desligar o RLS. `/health/db` denuncia schema atrasado; o
 * orquestrador decide o que fazer com isso.
 */

import { Pool } from 'pg'
import { urlDoBanco } from './core/db/ambiente.ts'
import { construirServidor } from './core/http/servidor.ts'
import { PORTA_DE_OPERACAO_PADRAO, subirOperacao } from './core/observabilidade/operacao.ts'
import { COMMIT, VERSAO } from './core/observabilidade/versao.ts'

const TAMANHO_MINIMO_DO_SEGREDO = 32

const segredoDeSessao = process.env.SESSION_SECRET
if (!segredoDeSessao || segredoDeSessao.length < TAMANHO_MINIMO_DO_SEGREDO) {
  throw new Error(
    `SESSION_SECRET precisa de pelo menos ${TAMANHO_MINIMO_DO_SEGREDO} caracteres. ` +
      'Ele assina o cookie de sessão — segredo fraco é sessão forjável.',
  )
}

const pool = new Pool({ connectionString: urlDoBanco('runtime') })
const app = await construirServidor({
  pool,
  segredoDeSessao,
  producao: process.env.NODE_ENV === 'production',
  registrarLog: true,
})

const porta = Number(process.env.PORT ?? 3000)
await app.listen({ port: porta, host: '0.0.0.0' })

/**
 * A PRIMEIRA linha do processo diz de qual imagem ele saiu.
 *
 * É a linha que alguém procura no topo do `docker logs` quando quer saber se o
 * `up -d --build` realmente trocou o que estava rodando. As outras linhas também
 * carregam versão e commit (vão no `base` do pino), mas esta tem data e hora de
 * SUBIDA, que é a pergunta seguinte: *quando* trocou.
 */
app.log.info({ porta, versao: VERSAO, commit: COMMIT }, 'servidor no ar')

/**
 * A porta de OPERAÇÃO, separada da porta do contrato.
 *
 * Não derruba nada se não subir — ver `subirOperacao`. Métrica existe para dizer
 * o que o servidor está fazendo; ela não pode ser o motivo de ele não fazer nada.
 */
const portaDeOperacao = Number(process.env.PORTA_OPERACAO ?? PORTA_DE_OPERACAO_PADRAO)
const operacao = await subirOperacao(pool, portaDeOperacao, (erro) => {
  app.log.warn(
    { err: erro, porta: portaDeOperacao },
    'porta de operação não subiu — /metrics fica indisponível, a API segue servindo',
  )
})
if (operacao !== null) app.log.info({ porta: portaDeOperacao }, 'porta de operação no ar')

for (const sinal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sinal, async () => {
    // A porta de operação fecha PRIMEIRO: ela não tem trabalho em voo para
    // terminar, e deixá-la aberta enquanto a API drena faria um raspador ler
    // métrica de um processo que está saindo.
    await operacao?.close()
    await app.close()
    await pool.end()
  })
}
