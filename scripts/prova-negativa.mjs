/**
 * A prova negativa: desliga o RLS de propósito e EXIGE que a bateria fique
 * vermelha — e agora exige QUANTO vermelho.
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
 * POR QUE UM PISO, E NÃO SÓ "SAIU DIFERENTE DE ZERO": exigir apenas que o
 * processo reprove faz UMA asserção quebrada bastar. Se a cobertura desabar de
 * 31 casos para 1 — tabela nova sem caso próprio, `beforeAll` que estoura antes
 * do resto, arquivo renomeado — o script continua saindo 0 e ninguém fica
 * sabendo. A bateria estaria medindo a própria existência, não a própria força.
 *
 * A contagem sai do reporter JSON do vitest, não de texto colorido: formato de
 * saída humana muda de versão para versão, e uma expressão que para de casar
 * conta zero em silêncio — que é exatamente o defeito que este piso existe para
 * pegar.
 *
 * O piso é EXATO, não margem folgada. Cair abaixo reprova por perda de
 * cobertura; passar por cima também reprova, pedindo o número novo no MESMO
 * commit. Aviso que não reprova é o defeito de novo, um andar acima: os números
 * 10 e 17 que a memória guardava ficaram 12 e 14 atrás da realidade justamente
 * porque nada os cobrava.
 *
 * Este script sai 0 quando os DOIS modos reprovam derrubando EXATAMENTE o piso
 * de asserções. Verde aqui = a bateria sabe ficar vermelha, sabe ficar vermelha
 * na largura toda, e o repo sabe qual é essa largura.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * O piso mora aqui, versionado. **O PROTOCOLO de re-medição mora em
 * `docs/prova-negativa-piso.md`**: quando re-medir, o que sobe o piso em cada
 * modo (e por que caso de FK composta não sobe), como ler "0 falhas", como
 * resolver o conflito DESTE bloco no rebase, e o histórico medido de todos os
 * pares desde a `0002`.
 *
 * As três linhas que resolvem quase toda visita a este arquivo:
 *
 *   1. O número é MEDIDO, nunca calculado. `piso: 0` nos dois modos, rodar
 *      `pnpm test:prova-negativa`, gravar o que a tabela final imprimir — no
 *      MESMO commit dos casos.
 *   2. Rebase que traz migração alheia obriga a medir DE NOVO, mesmo que o seu
 *      delta tenha sido idêntico nas últimas quatro bases. Somar o delta ao piso
 *      do vizinho acerta quase sempre; o dia em que errar, o erro entra COMO
 *      piso, que é o número que ninguém mais confere.
 *   3. Caso que a sabotagem não derruba — FK composta, índice único, append-only
 *      por `GRANT` — não conta como cobertura de isolamento. Piso que subisse com
 *      eles contaria como política o que é integridade ou privilégio.
 *
 * Aqui fica só a ÚLTIMA medição. O diário, que era longo demais para viver em
 * comentário, está no doc.
 *
 * **Medido em 24/08/2026, com a `0083`/`0084` (mensagem de impressão e layout de
 * etiqueta, G10), sobre a `dd7e66a`: 71 → 76 e 98 → 103.** Cinco casos novos,
 * CINCO pontos em CADA modo — as três tabelas são FOLHA, nenhuma aponta para
 * outra tabela por empresa, então não há FK composta segurando nada quando o RLS
 * sai: as cinco asserções dependem só do recorte, e as duas sabotagens as
 * derrubam igualmente. A simetria não é boa notícia, é o retrato do que está
 * exposto — sem política, as cláusulas comerciais da vizinha e o título do
 * impresso dela são leitura livre, e esse conteúdo sai em papel que vai para a
 * mão de um cliente.
 *
 * **Medido em 25/08/2026, com a `0092` (política de giro, G12 item 8), sobre a
 * `2ee954b`: 76 → 79 e 103 → 106.** TRÊS casos novos, TRÊS pontos em CADA modo, e
 * a composição foi CONFERIDA no relatório JSON do modo `rls-off` — os 79 são os 76
 * de antes mais, nominalmente, os três do bloco `3d`: leitura da política da
 * vizinha, INSERT em nome dela, UPDATE que alcançaria a dela.
 *
 * A simetria tem a mesma leitura de sempre: `inventory_turnover_policy` é FOLHA
 * (aponta só para `tenants`, que não é tabela por empresa), então não há FK
 * composta recusando nada quando a política sai — os três casos dependem só do
 * recorte, e as duas sabotagens os derrubam igual.
 *
 * **O que esta tabela acrescenta ao retrato do que fica exposto é o AUTOR da
 * escrita.** Nas anteriores, o vazamento exigia alguém fazendo um request. Aqui a
 * linha governa um JOB que roda de madrugada sem ninguém olhando: sem política,
 * configurar o giro da empresa vizinha faria a rotina dela reescrever todo
 * `min_stock` sob uma regra que ninguém de lá escolheu — e o estrago apareceria
 * como alerta de ruptura errado, dias depois, sem rastro de quem pediu.
 */
const MODOS = [
  { modo: 'rls-off', piso: 79 },
  { modo: 'sem-force', piso: 106 },
]

const ARQUIVO_DE_TESTE = 'tests/isolamento.test.ts'
const pasta = mkdtempSync(join(tmpdir(), 'prova-negativa-'))
const resultados = []

try {
  for (const { modo, piso } of MODOS) {
    console.log(`\n\x1b[1m━━ sabotagem: ${modo} (piso: ${piso}) ━━\x1b[0m`)
    const relatorio = join(pasta, `${modo}.json`)
    spawnSync(
      'node',
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        ARQUIVO_DE_TESTE,
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${relatorio}`,
      ],
      { stdio: 'inherit', env: { ...process.env, CABINET_SABOTAGEM: modo } },
    )
    resultados.push({ modo, piso, ...lerRelatorio(relatorio) })
  }
} finally {
  rmSync(pasta, { recursive: true, force: true })
}

/**
 * Lê a contagem do relatório JSON.
 *
 * Relatório ausente ou ilegível NÃO é "zero falhas": é o vitest tendo morrido
 * antes de coletar (Docker fora do ar, import quebrado, arquivo renomeado). Sem
 * este ramo, o modo sairia com falhas=0 e a mensagem culparia a cobertura por um
 * defeito de ambiente.
 */
function lerRelatorio(caminho) {
  let relatorio
  try {
    relatorio = JSON.parse(readFileSync(caminho, 'utf8'))
  } catch (erro) {
    return { falhas: 0, total: 0, quebrou: `relatório JSON ilegível: ${erro.message}` }
  }
  const casos = (relatorio.testResults ?? []).flatMap((a) => a.assertionResults ?? [])
  const falhas = casos.filter((c) => c.status === 'failed').length
  return { falhas, total: casos.length, quebrou: null }
}

console.log(`\n\x1b[1m━━ prova negativa ━━\x1b[0m`)
console.log('  modo       | falhas | piso')
console.log('  -----------+--------+-----')
for (const { modo, falhas, piso, quebrou } of resultados) {
  const marca = !quebrou && falhas === piso ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'
  console.log(
    `${marca} ${modo.padEnd(10)} | ${String(falhas).padStart(6)} | ${String(piso).padStart(4)}`,
  )
}

const reprovados = resultados.filter((r) => r.quebrou || r.falhas !== r.piso)

for (const { modo, falhas, piso, total, quebrou } of reprovados) {
  if (quebrou) {
    console.error(
      `\n\x1b[31m✗ ${modo}: a bateria não chegou a rodar — ${quebrou}\x1b[0m\n` +
        '  Isto não é perda de cobertura, é o ambiente: confira o Docker e o caminho ' +
        `de ${ARQUIVO_DE_TESTE}.`,
    )
    continue
  }
  if (falhas < piso) {
    console.error(
      `\n\x1b[31m✗ ${modo}: ${falhas} asserções caíram, o piso é ${piso} ` +
        `(de ${total} casos).\x1b[0m\n` +
        '  A bateria ficou vermelha, mas mais estreita do que era. Ou um caso deixou de ' +
        'exercitar o isolamento,\n  ou a sabotagem parou de alcançar tabela que ela alcançava. ' +
        'Abaixar o piso para caber é apagar a medida.',
    )
    continue
  }
  console.error(
    `\n\x1b[31m✗ ${modo}: ${falhas} asserções caíram, acima do piso de ${piso} ` +
      `(de ${total} casos).\x1b[0m\n` +
      `  A cobertura subiu e o piso ficou para trás: troque para ${falhas} em MODOS, neste ` +
      'mesmo commit.\n  Piso velho deixa passar de graça a perda do que acabou de ser ganho — ' +
      'foi assim que 10 e 17 sobreviveram\n  a cinco migrações valendo 22 e 31.',
  )
}

if (reprovados.length > 0) {
  console.error(
    '\nEnquanto a prova negativa não medir o quanto, os testes verdes do caminho normal ' +
      'não provam isolamento nenhum.',
  )
}
process.exit(reprovados.length > 0 ? 1 : 0)
