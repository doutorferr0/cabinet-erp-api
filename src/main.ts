/**
 * Entrada do processo.
 *
 * **Ele abre UM banco por variável de ambiente, e é o de CONTROLE.** Nenhum
 * banco de produto aparece aqui: quem diz onde mora cada organização é
 * `org_databases`, e quem monta o pool é `src/core/tenancy/roteador.ts`. Um
 * `DATABASE_URL` lido nesta linha seria o servidor inteiro apontado para um
 * cliente só — e `tests/arquitetura.test.ts` cobra que ele não volte.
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
import { criarRoteador } from './core/tenancy/roteador.ts'

const TAMANHO_MINIMO_DO_SEGREDO = 32

const segredoDeSessao = process.env.SESSION_SECRET
if (!segredoDeSessao || segredoDeSessao.length < TAMANHO_MINIMO_DO_SEGREDO) {
  throw new Error(
    `SESSION_SECRET precisa de pelo menos ${TAMANHO_MINIMO_DO_SEGREDO} caracteres. ` +
      'Ele assina o cookie de sessão — segredo fraco é sessão forjável.',
  )
}

const roteador = criarRoteador(new Pool({ connectionString: urlDoBanco('controle') }))
const app = await construirServidor({
  roteador,
  segredoDeSessao,
  producao: process.env.NODE_ENV === 'production',
  registrarLog: true,
})

const porta = Number(process.env.PORT ?? 3000)
await app.listen({ port: porta, host: '0.0.0.0' })

for (const sinal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sinal, async () => {
    await app.close()
    // Fecha o controle e todo pool de organização que o roteador abriu.
    await roteador.encerrar()
  })
}
