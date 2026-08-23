/**
 * Mutation testing — protocolo P1: a ARITMÉTICA do dinheiro.
 *
 * Config PRÓPRIA, e isso é escolha de zona, não gosto. `stryker.conf.mjs` e
 * `vitest.stryker.config.ts` têm dono numa PR aberta (api#109, fase 2); editá-los
 * daqui criaria conflito de merge em arquivo alheio para não medir nada a mais.
 * Quando a #109 entrar, fundir as duas configs é uma linha de decisão do user —
 * até lá, `pnpm test:mutation:p1` roda ao lado sem tocar no que é dela.
 *
 * O recorte: os três módulos que decidem VALOR antes do banco e cujos testes não
 * pagam container. A prova negativa de RLS sabota o Postgres e não muda um
 * arredondamento; o piloto mede quem decide status HTTP. O dinheiro estava fora
 * das duas réguas.
 *
 * ## O número, e o que ele custou
 *
 *   antes   340 mutantes · 270 mortos · 64 vivos · 6 sem cobertura · 79,41%
 *   depois  340 mutantes · 332 mortos ·  8 vivos · 0 sem cobertura · 97,65%
 *
 * `parcelamento.ts` 73,31 → 98,73 · `faturamento-minimo.ts` 90,48 → 93,65 ·
 * `calculo.ts` 97,56 (inalterado, e é o CONTROLE).
 *
 * Zero `Timeout` nas três medições — e isso é asserção, não sorte: timeout conta
 * como mutante MORTO e inflaria o score com falso positivo.
 *
 * ## OS OITO QUE SOBRARAM, e por que nenhum deles é bateria fraca
 *
 * Todos foram examinados um a um. Nenhum é matável sem inventar um caso que o
 * domínio não produz — matar por matar aqui seria fixar comportamento de entrada
 * impossível e cobrar manutenção por isso para sempre. Quem for espalhar o P1
 * começa por aqui, para não gastar rodada tentando de novo:
 *
 * 1. `faturamento-minimo.ts:110` `descontoPercent <= 0` → `< 0`
 *    Difere só em ZERO, e em zero a conta devolve o mesmo total (`1_000_000 - 0`
 *    é 100% do valor). A guarda existe para pular a aritmética, não para mudar o
 *    resultado. O irmão dele — a condição virando `false` — é matável e MORREU:
 *    com percentual negativo a conta viraria acréscimo.
 * 2. `faturamento-minimo.ts:136` `grupo !== null` → `true`
 * 3. `faturamento-minimo.ts:163` `l.productGroupId === null` → `false`
 *    Os dois pelo mesmo motivo: `Map<string, number>.has(null)` é sempre falso,
 *    então o teste de nulo é REDUNDANTE com o `has()` que vem logo depois. Mantê-lo
 *    é legibilidade — "a pergunta não é 'tem grupo?', é 'tem mínimo próprio?'" —,
 *    não necessidade. O `||` daquela mesma linha virando `&&` é outra coisa, e
 *    MORREU: ele aprova ordem inteira de grupos sem mínimo contra o mínimo geral.
 * 4. `faturamento-minimo.ts:165` `minimos.geralCents !== null` → `true`
 *    Com `geralCents` nulo, o que sobra é `geral < null`, que o JavaScript coage
 *    para `geral < 0` — falso para toda soma, porque `total_cents` tem `CHECK` de
 *    não-negativo. Equivalente enquanto esse CHECK existir.
 * 5. `calculo.ts:72` `> 1e-6` → `>= 1e-6`
 *    Difere só quando a distância ao inteiro é EXATAMENTE 1e-6 em ponto flutuante
 *    binário. Não é construtível a partir de percentual e centavos.
 * 6. `parcelamento.ts:157` `p.amountCents < m` → `<=`
 *    Empate devolve o mesmo valor: o mínimo de um conjunto não muda se o
 *    desempate mudar de lado. As outras três mutações desse `reduce` (o máximo, o
 *    primeiro e o último) MORRERAM — é o caso da parcela pequena no MEIO.
 * 7. `parcelamento.ts:263` `parcelas.length > 0` → `>= 0`
 * 8. `parcelamento.ts:263` a mesma condição → `true`
 *    Com lista vazia, a comparação seguinte é `''` contra `''`: a guarda evita
 *    trabalho, não um erro. E a lista vazia já foi recusada três linhas acima,
 *    com o campo `installments` — o caso que prova isso confere que o `fields[]`
 *    tem UM item, não dois.
 */

import os from 'node:os'
import path from 'node:path'

/**
 * Fora da árvore do projeto, pelo mesmo motivo medido no piloto: o `biome.json`
 * inclui `**` e não lê o `.gitignore` — relatório gravado em `reports/` faz o
 * `pnpm check` seguinte cuspir mil erros de lint no HTML do próprio Stryker.
 */
const SAIDA = path.join(os.tmpdir(), 'cabinet-erp-api-mutation-p1')

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'pnpm',
  /**
   * Nomeado, e não descoberto pelo glob padrão: com pnpm o pacote real mora em
   * `node_modules/.pnpm/...`. O sintoma de esquecer é enganoso — "Unknown stryker
   * config option vitest" seguido de "no TestRunner plugins were loaded".
   */
  plugins: ['@stryker-mutator/vitest-runner'],
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.p1.config.ts' },

  mutate: [
    'src/modules/pagamento/parcelamento.ts',
    'src/modules/compras/faturamento-minimo.ts',
    'src/modules/orcamento/calculo.ts',
  ],

  coverageAnalysis: 'perTest',
  cleanTempDir: 'always',

  /**
   * Alta de propósito, e é o que separa este recorte do piloto: nenhuma destas
   * baterias sobe Postgres, então a concorrência é limitada por CPU, não por
   * container. O timeout é curto pelo mesmo motivo — mutante que faz a conta
   * entrar em laço infinito tem de morrer por timeout em segundos, não em
   * minutos.
   *
   * Armadilha da CLI, medida aqui e anotada porque o erro aponta para o lugar
   * errado: `stryker run -c <arquivo>` NÃO passa um config file — `-c` é o alias
   * de `--concurrency`, e o config file é ARGUMENTO POSICIONAL
   * (`stryker run stryker.p1.conf.mjs`). Quem erra recebe
   * `Config option "concurrency" must match pattern "^(100|[1-9]?[0-9])%$"` e vai
   * procurar defeito nesta opção, que está certa: o caminho do arquivo é que
   * virou valor dela. `--configFile` também não existe.
   */
  concurrency: 6,
  timeoutMS: 20_000,
  timeoutFactor: 2,

  reporters: ['html', 'json', 'clear-text', 'progress'],
  htmlReporter: { fileName: path.join(SAIDA, 'p1.html') },
  jsonReporter: { fileName: path.join(SAIDA, 'p1.json') },
  clearTextReporter: { allowColor: false, maxTestsToLog: 3 },

  // Sem `break`: o protocolo MEDE e depois mata o que sobreviveu. Régua que
  // reprova é decisão do user, e não se decide antes de ver o número.
  thresholds: { high: 90, low: 70, break: null },
}
