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

for (const sinal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sinal, async () => {
    await app.close()
    await pool.end()
  })
}
