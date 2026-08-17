/**
 * A prova negativa: desliga o RLS de propósito e EXIGE que a bateria fique
 * vermelha.
 *
 * Sem isto, "testes de isolamento verdes" não significa nada. O modo de falha é
 * traiçoeiro justamente porque é silencioso: rodando como dono, ou contra um
 * banco sem política, os mesmos testes passam com folga. Foi o item nº1 da lista
 * "o que efetivamente deu trabalho" no repo de referência.
 *
 * Dois modos, um por perna do tripé (ver `migrations/0002_rls_multiempresa.sql`):
 *
 *   rls-off    política fora — `DISABLE ROW LEVEL SECURITY`
 *   sem-force  política presente e inútil — sem `FORCE`, com a app conectando
 *              como DONO do schema. É assim que a armadilha aparece na vida real.
 *
 * Este script sai 0 quando os DOIS modos reprovam. Verde aqui = a bateria sabe
 * ficar vermelha.
 */

import { spawnSync } from 'node:child_process'

const MODOS = ['rls-off', 'sem-force']
const resultados = []

for (const modo of MODOS) {
  console.log(`\n[1m━━ sabotagem: ${modo} ━━[0m`)
  const execucao = spawnSync(
    'node',
    ['node_modules/vitest/vitest.mjs', 'run', 'tests/isolamento.test.ts'],
    { stdio: 'inherit', env: { ...process.env, CABINET_SABOTAGEM: modo } },
  )
  const reprovou = execucao.status !== 0
  resultados.push({ modo, reprovou })
  console.log(
    reprovou
      ? `[32m✓ ${modo}: a bateria ficou VERMELHA, como tinha de ficar[0m`
      : `[31m✗ ${modo}: a bateria passou com o RLS sabotado — ela não mede nada[0m`,
  )
}

const todosReprovaram = resultados.every((r) => r.reprovou)
console.log(`\n[1m━━ prova negativa ━━[0m`)
for (const { modo, reprovou } of resultados) {
  console.log(`  ${reprovou ? '✓' : '✗'} ${modo}`)
}
if (!todosReprovaram) {
  console.error(
    '\nA bateria de isolamento passou contra um banco sabotado. Enquanto isso for ' +
      'verdade, os testes verdes do caminho normal não provam isolamento nenhum.',
  )
}
process.exit(todosReprovaram ? 0 : 1)
