/**
 * Mutation testing — PILOTO, um módulo só (issue #85).
 *
 * A prova negativa (`pnpm test:prova-negativa`) já responde "a bateria sabe ficar
 * vermelha?" para o RLS, sabotando o BANCO. Ela não responde a mesma pergunta
 * para a lógica que roda antes do banco: a matriz de papéis e a classificação de
 * caminho decidem 403 e 409 em memória, e nenhuma sabotagem de Postgres as
 * alcança. É esse buraco que o Stryker mede aqui.
 *
 * Recorte de propósito: `mutate` lista DOIS arquivos, e a bateria é a de
 * `vitest.stryker.config.ts`. Espalhar é decisão do user — o piloto existe para
 * dar a ele o número antes da decisão, não para antecipá-la.
 *
 * NÃO há job de CI: rodar isto em toda PR pagaria o preço de subir Postgres por
 * mutante a cada push. `pnpm test:mutation`, sob demanda.
 */

import os from 'node:os'
import path from 'node:path'

/**
 * Os relatórios saem FORA da árvore do projeto, e isso foi medido.
 *
 * O `biome.json` inclui `**` e tem `useIgnoreFile: false` — ele não lê o
 * `.gitignore`. Relatório gravado em `reports/` faz o `pnpm check` seguinte
 * cuspir mais de mil erros de lint no HTML gerado pelo próprio Stryker, e a
 * primeira linha da saída fala de `lang` em `<html>`: ninguém liga isso a
 * mutation testing. Fechar pelo `biome.json` seria mexer em arquivo de outro
 * dono; o Stryker escreve onde quiser, então escreve aqui.
 *
 * O caminho absoluto aparece na última linha da run, com `file://` — é clicável.
 */
const SAIDA = path.join(os.tmpdir(), 'cabinet-erp-api-mutation')

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'pnpm',
  /**
   * Nomeado, e não descoberto pelo glob `@stryker-mutator/*` do padrão: com pnpm
   * o pacote real mora em `node_modules/.pnpm/...` e o glob não o alcança. O
   * sintoma é enganoso — "Unknown stryker config option vitest" seguido de
   * "no TestRunner plugins were loaded", como se o pacote não estivesse
   * instalado.
   */
  plugins: ['@stryker-mutator/vitest-runner'],
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.stryker.config.ts' },

  // O módulo piloto, e só ele.
  //
  // A issue #84 trocou a escala de papéis por um CONJUNTO de ações, e
  // `poderPermite()` passou a ser a linha que separa 201 de 403. O piloto segue
  // essa decisão junto com a classificação das famílias de rota.
  //
  // **`papeis.ts` NÃO volta à lista neste rebase, e isso é decisão herdada, não
  // esquecimento.** A fase 2 foi escrita quando ele ainda era alvo; a `main`
  // o tirou depois da api#84, pela razão que continua valendo — hoje ele é
  // lista de valores, e medi-lo faria o score subir sozinho, sem que nenhuma
  // lógica a mais estivesse sendo exercitada. O objeto desta branch é a FASE 2
  // abaixo, não a composição do piloto.
  mutate: [
    'src/core/auth/permissoes.ts',
    'src/core/http/classificacao.ts',
    // FASE 2 — os dois alvos vieram do MESMO critério que escolheu o piloto, e
    // não de "cobrir mais um pouco": decidem ANTES do banco, então a prova
    // negativa não os alcança. Sabotar o RLS não muda um 400 de `pageSize`, e
    // desligar `FORCE` não faz o `type` do problema sumir da resposta.
    //
    // `src/core/listagem/` — os TRÊS 400 de fronteira (campo fora da whitelist ·
    // operador fora do vocabulário · `pageSize` acima de 100). O modo de falhar
    // que este módulo evita é o SILÊNCIO: aparar 500 para 100 responde 200, e
    // filtro ignorado responde 200 com a lista inteira. Asserção de status não
    // vê nenhum dos dois — foi assim que a #62 e a web#297 acharam o mesmo
    // defeito dos dois lados.
    //
    // `problema.ts` — o discriminador viaja em `type`, e o serializador do
    // Fastify apaga em silêncio o que não está no `ProblemDetails`. Mutante que
    // troque a URN por outra do mesmo grupo sai com o mesmo status e o mesmo
    // corpo aos olhos de quem só confere `statusCode`.
    'src/core/listagem/campos.ts',
    'src/core/listagem/consulta.ts',
    'src/core/listagem/filtro.ts',
    'src/core/listagem/parametros.ts',
    'src/core/http/problema.ts',
  ],

  /**
   * `perTest` deixa o Stryker rodar só os casos que tocam cada mutante. Mutante
   * em código de topo — `NIVEL` e `MATRIZ` são inicializados na carga do módulo —
   * não tem "por caso" possível e roda a bateria inteira; é o preço do dado
   * estático, e é por isso que a bateria é curta.
   */
  coverageAnalysis: 'perTest',

  /**
   * `'always'` e não o padrão, que preserva o sandbox quando a run FALHA — e o
   * sandbox é uma cópia do projeto, `biome.json` incluído. Medido: depois de uma
   * run interrompida, o `pnpm check` seguinte reprova com
   * "Found a nested root configuration", que não diz nada sobre mutação e manda
   * quem lê rodar `biome migrate`. Lixo de ferramenta não pode reprovar a guarda
   * de outra.
   */
  cleanTempDir: 'always',

  /**
   * Cada bateria sobe um Postgres por arquivo de teste. Quatro em paralelo é o
   * que esta máquina sustenta sem o container começar a estourar timeout — e
   * timeout de infraestrutura conta como mutante MORTO, o que inflaria o score
   * com falso positivo.
   */
  concurrency: 4,
  timeoutMS: 120_000,
  timeoutFactor: 2,

  // O `json` existe para ser LIDO por script: a lista de sobreviventes é o
  // produto do piloto, e garimpá-la do HTML é como se perde o dado.
  reporters: ['html', 'json', 'clear-text', 'progress'],
  htmlReporter: { fileName: path.join(SAIDA, 'piloto.html') },
  jsonReporter: { fileName: path.join(SAIDA, 'piloto.json') },
  clearTextReporter: { allowColor: false, maxTestsToLog: 3 },

  // Sem limiar que reprove: o piloto MEDE, não julga. Pôr um `break` aqui seria
  // decidir a régua antes de ver o número, e a decisão de espalhar é do user.
  thresholds: { high: 90, low: 70, break: null },
}
