import { defineConfig } from 'vitest/config'

/**
 * A bateria do protocolo P1 — as três REGRAS DE DINHEIRO que rodam sem banco.
 *
 * O piloto (`vitest.stryker.config.ts`, api#85) mede quem decide 401/403/409, e a
 * fase 2 (api#109) mede a fronteira da listagem. Nenhum dos dois toca a
 * ARITMÉTICA: rateio de parcela, teto de desconto, mínimo de faturamento. Um
 * centavo errado não derruba requisição nenhuma — grava documento cujas parcelas
 * não somam o que ele cobra, e isso aparece no PDF do cliente, semanas depois.
 * Sabotar o Postgres não muda um arredondamento; é esse buraco que o P1 mede.
 *
 * Estes três arquivos de teste são puros de propósito (nenhum importa
 * `tests/apoio/`), e é isso que torna a medição barata: o Stryker roda a bateria
 * uma vez por MUTANTE, e mutante que exige container custa segundos onde a conta
 * roda em microssegundos.
 *
 *   `parcelamento.test.ts`         o rateio, o vencimento e o corpo da condição.
 *   `faturamento-minimo.test.ts`   geral x grupo, e o que "substitui" significa.
 *   `calculo-do-orcamento.test.ts` a conta do documento — que JÁ foi validada por
 *                                  mutação quando nasceu, e entra aqui como
 *                                  CONTROLE: se ela vier abaixo de 100%, o achado
 *                                  é regressão de bateria, não território novo.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'tests/parcelamento.test.ts',
      'tests/faturamento-minimo.test.ts',
      'tests/calculo-do-orcamento.test.ts',
    ],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
})
