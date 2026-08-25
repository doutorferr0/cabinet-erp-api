/**
 * O RUNNER — o processo que fica de pé trabalhando a fila.
 *
 * `pnpm fila`. É irmão de `src/main.ts` (o servidor HTTP) e não substituto dele:
 * são dois processos, e é assim de propósito. Job pesado dentro do processo que
 * atende request rouba event loop e conexão de quem está esperando resposta; e
 * escalar os dois juntos obrigaria a subir uma cópia do agendador por instância
 * de API — que é exatamente o que a fila existe para não precisar.
 *
 * ## O QUE ELE FAZ, NESTA ORDEM
 *
 * 1. Abre o pool de RUNTIME. É o pool que os jobs usam para o trabalho de
 *    domínio, sob RLS, dentro de `comEmpresa`.
 * 2. Sobe o `pg-boss` (schema `pgboss`, criado pela `0091`).
 * 3. Percorre `CATALOGO`: cria a fila, registra o trabalhador, agenda o cron.
 * 4. Fica de pé até `SIGINT`/`SIGTERM`.
 *
 * ## POR QUE O `error` DO BOSS É ASSINADO ANTES DO `start`
 *
 * `PgBoss` é um `EventEmitter`, e `EventEmitter` sem ouvinte de `error` derruba o
 * processo com a exceção original ao emitir um. Como a fila emite `error` para
 * falha de manutenção e de agendador — coisas que NÃO deveriam matar o runner —,
 * o ouvinte tem de existir antes de qualquer chamada que possa emitir.
 *
 * ## A PARADA É GRACIOSA, e isso tem consequência visível
 *
 * `encerrar()` fecha com `graceful: true`, esperando o job em andamento terminar.
 * Sem isso, um deploy no meio da rodada mataria a transação da empresa da vez —
 * que desfaria só a dela (ver `recalcular-giro.ts`), mas deixaria a rodada pela
 * metade sem ninguém marcado como responsável por terminá-la.
 */

import { Pool } from 'pg'
import { urlDoBanco } from '../core/db/ambiente.ts'
import { abrirFila, FUSO, registrarJobs } from '../core/fila/fila.ts'
import { CATALOGO } from './catalogo.ts'

// DOIS pools, e a separação é o desenho. O de domínio conecta como
// `cabinet_runtime` e é o que os jobs usam dentro de `comEmpresa`, sob RLS. O da
// fila (dentro de `abrirFila`) assume `cabinet_app` para poder criar partição no
// schema dela. Um pool só obrigaria a escolher entre as duas identidades, e a
// escolhida governaria também o trabalho de domínio.
const pool = new Pool({ connectionString: urlDoBanco('runtime') })
const fila = abrirFila(urlDoBanco('runtime'))

fila.boss.on('error', (erro) => {
  // Erro de manutenção/agendador. Registrar e seguir: derrubar o runner por causa
  // de uma varredura que falhou pararia TODOS os jobs, inclusive os que estão bem.
  console.error('✗ fila:', erro.message)
})

await fila.boss.start()
await registrarJobs(fila.boss, pool, CATALOGO)

console.log(`▸ runner de pé — ${CATALOGO.length} job(s), fuso ${FUSO}`)
for (const job of CATALOGO) {
  console.log(`  · ${job.fila} [${job.cron}] — ${job.descricao}`)
}

let parando = false
for (const sinal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sinal, () => {
    // Guarda contra o segundo Ctrl+C. Não é o `stop` que precisa dela — chamado
    // duas vezes ele devolve a MESMA promessa —, é o `pool.end()`: o segundo
    // rejeita com `Called end on pool more than once`, e o encerramento correto
    // sairia pelo caminho de erro, com código 1.
    if (parando) return
    parando = true
    console.log(`\n▸ ${sinal} — encerrando o que está em andamento`)
    fila
      .encerrar()
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch((erro: Error) => {
        console.error('✗ encerramento:', erro.message)
        process.exit(1)
      })
  })
}
