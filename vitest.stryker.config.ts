import { defineConfig } from 'vitest/config'

/**
 * A suíte do PILOTO de mutation testing — não a suíte inteira, e isso é escolha.
 *
 * O Stryker roda a bateria uma vez por mutante. Rodar as 34 baterias por mutante
 * multiplicaria containers de Postgres por dezenas sem medir nada a mais: o que
 * mata mutante nos três arquivos de `mutate` é o que os EXERCITA, e são estes
 * quatro:
 *
 *   `papeis.test.ts`      a matriz, direto — a cobertura de presença dela.
 *   `permissoes.test.ts`  o catálogo, a compat dos cinco e o papel montado por
 *                         checkbox. Entrou com a api#84, junto de
 *                         `permissoes.ts` no `mutate`: é ele que exercita
 *                         `poderPermite`, a linha que hoje separa 201 de 403.
 *   `http.test.ts`        a borda, que é quem chama `classificar` em todo
 *                         request. É onde a política vira 401/403/409.
 *   `sessoes.test.ts`     o `role` que veio do banco como `text` virando poder,
 *                         pelo caminho de verdade: `poderNoVinculo` em
 *                         `repositorio.ts`, sob a transação já recortada.
 *
 * Qualquer arquivo a mais aqui é custo por mutante; qualquer um a menos é
 * mutante sobrevivendo por falta de quem o exercitasse — e o score mentiria para
 * cima. O número reportado vale PARA ESTE recorte, e é assim que ele tem de ser
 * lido.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'tests/papeis.test.ts',
      'tests/permissoes.test.ts',
      'tests/http.test.ts',
      'tests/sessoes.test.ts',
      'tests/filtros-do-contrato.test.ts',
      'tests/titulos-do-contrato.test.ts',
      'tests/listagem.test.ts',
    ],
    testTimeout: 60_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
})
