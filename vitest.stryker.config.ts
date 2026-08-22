import { defineConfig } from 'vitest/config'

/**
 * A suíte do PILOTO de mutation testing — não a suíte inteira, e isso é escolha.
 *
 * O Stryker roda a bateria uma vez por mutante. Rodar as 33 baterias por mutante
 * multiplicaria containers de Postgres por dezenas sem medir nada a mais: o que
 * mata mutante em `papeis.ts` e `classificacao.ts` é o que EXERCITA esses dois
 * arquivos, e são estes três:
 *
 *   `papeis.test.ts`   a matriz e a escala, direto — o único que os importa.
 *   `http.test.ts`     a borda, que é quem chama `classificar` e `alcanca` em
 *                      todo request. É onde a política vira 401/403/409.
 *   `sessoes.test.ts`  `ehPapel`, pelo caminho de verdade: `repositorio.ts`
 *                      estreitando o `role` que veio do banco como `text`.
 *
 * Qualquer arquivo a mais aqui é custo por mutante; qualquer um a menos é
 * mutante sobrevivendo por falta de quem o exercitasse — e o score mentiria para
 * cima. O número reportado vale PARA ESTE recorte, e é assim que ele tem de ser
 * lido.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/papeis.test.ts', 'tests/http.test.ts', 'tests/sessoes.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
})
