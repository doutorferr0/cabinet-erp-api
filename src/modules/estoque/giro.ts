/**
 * O mínimo de estoque calculado a partir do GIRO (`0092`).
 *
 * `product_tenant.min_stock` existe desde a `0001`, governa o cartão "estoque
 * crítico" do dashboard e o relatório de estoque, e **até aqui só era escrito
 * por gente**. Um mínimo digitado há dois anos decide o alerta de hoje.
 *
 *     consumo diário = saída de venda na janela / `lookback_days`
 *     min_stock      = consumo diário × `coverage_days`, nunca abaixo de `min_floor`
 *
 * ## POR QUE A CONTA INTEIRA MORA NO POSTGRES
 *
 * Trazer os movimentos para o Node e somar aqui teria três defeitos de uma vez:
 * leria a tabela inteira da empresa para descartar quase tudo; faria a soma de
 * `numeric(18,3)` passar por ponto flutuante, que é o veto da casa; e o recorte
 * por empresa deixaria de ser do RLS para virar um `WHERE` que alguém escreve —
 * exatamente o que a política existe para não depender.
 *
 * **O RLS é quem faz "empresa sem política não participa" funcionar sem `if`.**
 * O `FROM inventory_turnover_policy` do UPDATE só encontra a linha da empresa
 * declarada. Empresa sem linha: o `FROM` vem vazio, o UPDATE afeta zero linhas, e
 * o `min_stock` digitado à mão continua exatamente onde estava. Não há caminho em
 * que o job apague trabalho de quem não pediu — e essa é a assimetria que a
 * `0092` escolheu de propósito em relação à `installment_policy`.
 *
 * ## O QUE CONTA COMO GIRO
 *
 * `source_type = 'sale'` e `delta < 0`, e nada mais. O filtro de sinal não é
 * redundante: uma venda ESTORNADA devolve peça pelo mesmo `source_type`, e sem
 * ele o estorno abateria o consumo que ele não desfez — o mínimo cairia por
 * causa de uma devolução, que é o oposto do que o giro deveria ler.
 *
 * `requisition` (consumo interno) e `demo` (empréstimo que VOLTA) também tiram
 * peça do galpão. Ficam de fora porque "quais origens contam como giro" é
 * decisão de negócio que ninguém tomou — ver o inventário do que falta na `0092`.
 */

import type { PoolClient } from 'pg'

export type ResultadoDoRecalculo = {
  /** `false` quando a empresa não tem política ou a desligou. */
  readonly aplicada: boolean
  /** Quantas linhas de `product_tenant` mudaram de mínimo. */
  readonly variantes: number
}

/**
 * Uma variante e o que o giro diz sobre ela — a leitura que a tela de giro pede.
 */
export type LinhaDeGiro = {
  readonly variantId: string
  /** Quanto saiu por venda na janela, `numeric` como texto. */
  readonly soldQty: string
  /** Saída ÷ dias da janela. */
  readonly dailyQty: string
  /** O mínimo que a política calcularia hoje. */
  readonly suggestedMinStock: string
  /** O que está gravado agora — pode divergir se o job ainda não rodou. */
  readonly currentMinStock: string
}

/**
 * A conta, escrita UMA vez.
 *
 * Mora numa constante porque o recálculo (que escreve) e a consulta de giro (que
 * só mostra) têm de dar o MESMO número: em duas cópias, o dia em que uma mudasse
 * a tela passaria a sugerir um mínimo diferente do que o job grava, e ninguém
 * conseguiria dizer qual das duas está certa.
 *
 * `make_interval(days => …)` e não `|| ' days'`: concatenar texto para virar
 * intervalo é interpolação com outro nome, e `lookback_days` é `integer` só
 * porque o CHECK da `0092` o obriga — o dia em que a coluna virasse configurável
 * por outro caminho, a concatenação seria o furo.
 */
const SAIDA_NA_JANELA = `
  COALESCE((SELECT sum(-m.delta)
              FROM stock_movements m
             WHERE m.variant_id = pt.variant_id
               AND m.source_type = 'sale'
               AND m.delta < 0
               AND m.occurred_at >= now() - make_interval(days => pol.lookback_days)), 0)`

/**
 * Recalcula `min_stock` de TODAS as variantes da empresa declarada.
 *
 * **Inclusive as que não venderam nada**, e isso é decisão: o resultado delas é
 * `min_floor` (zero, por padrão). Tocar só quem girou deixaria o mínimo alto do
 * item que PAROU de vender congelado para sempre, e o alerta ficaria vermelho num
 * item que ninguém quer mais — o oposto do que um recálculo por giro serve para
 * fazer.
 *
 * `round(…, 3)` porque a coluna é `numeric(18,3)`: sem ele o Postgres arredonda
 * na gravação de qualquer jeito, e a conta gravada divergiria da conta mostrada
 * pela consulta de giro na terceira casa.
 *
 * ## `IS DISTINCT FROM`: SÓ A LINHA QUE MUDOU É REESCRITA
 *
 * Sem essa cláusula o UPDATE toca TODA variante da empresa, todo dia, mesmo
 * quando o número novo é igual ao velho — e no Postgres um UPDATE que não muda
 * nada custa a mesma coisa que um que muda: versão nova da linha, WAL, e trabalho
 * para o autovacuum. Num catálogo de dezenas de milhares de variantes isso é o
 * catálogo inteiro reescrito por noite, para mudar o mínimo de algumas dezenas.
 *
 * A segunda consequência é o CONTADOR. `rowCount` sem o filtro conta linhas
 * TOCADAS, e o resultado prometia linhas que mudaram de mínimo — o log diria
 * "40.000 variantes" toda madrugada e nunca diria nada. Com o filtro, o número é
 * a resposta de "o que o giro mexeu hoje?", que é a pergunta que se faz.
 *
 * Comparar `numeric` com `IS DISTINCT FROM` é seguro aqui: a igualdade de
 * `numeric` ignora zero à direita, então `30` e `30.000` não contam como
 * diferença — e `NULL` de um lado só conta como diferença uma vez, na primeira
 * rodada que preenche a coluna.
 *
 * **Não recebe a empresa, e a ausência é o ponto.** Quem recorta é a política,
 * sobre o GUC que `comEmpresa` já declarou nesta transação. Um `empresaId` aqui
 * sugeriria um `WHERE tenant_id = …` que não existe — e, pior, daria a impressão
 * de que passar outro id mudaria o alvo. Não mudaria: mudaria só o que o leitor
 * do código acredita.
 */
export async function recalcularMinimoPorGiro(cliente: PoolClient): Promise<ResultadoDoRecalculo> {
  const { rowCount } = await cliente.query(
    `WITH calculo AS (
       SELECT pt.variant_id,
              GREATEST(pol.min_floor,
                       round(${SAIDA_NA_JANELA} / pol.lookback_days * pol.coverage_days, 3)) AS novo
         FROM product_tenant pt
         CROSS JOIN inventory_turnover_policy pol
        WHERE pol.enabled
     )
     UPDATE product_tenant pt
        SET min_stock  = c.novo,
            updated_at = now()
       FROM calculo c
      WHERE c.variant_id = pt.variant_id
        AND pt.min_stock IS DISTINCT FROM c.novo`,
  )

  // O carimbo é do JOB e não da configuração, então ele vem depois e só quando
  // houve rodada: `last_run_at` responde "quando o mínimo foi calculado pela
  // última vez", e marcá-lo numa empresa que não participa seria mentir sobre um
  // trabalho que não aconteceu.
  const carimbo = await cliente.query(
    `UPDATE inventory_turnover_policy
        SET last_run_at = now(), updated_at = now()
      WHERE enabled`,
  )

  return {
    aplicada: (carimbo.rowCount ?? 0) > 0,
    variantes: rowCount ?? 0,
  }
}

/**
 * O giro da empresa, sem escrever nada — a consulta que a tela do item 8 pede.
 *
 * Devolve o mínimo SUGERIDO ao lado do gravado, de propósito: a diferença entre
 * os dois é a resposta visível para "o job já rodou depois da última venda?", e
 * ela é a única forma de conferir a conta sem confiar no carimbo.
 *
 * Empresa sem política devolve lista VAZIA, não erro: é a mesma semântica de
 * "empresa sem linha não participa", e um 404 aqui faria a tela de quem ainda não
 * configurou parecer quebrada.
 */
export async function giroDaEmpresa(
  cliente: PoolClient,
  limite = 100,
): Promise<readonly LinhaDeGiro[]> {
  const { rows } = await cliente.query<{
    variant_id: string
    sold_qty: string
    daily_qty: string
    suggested_min_stock: string
    current_min_stock: string
  }>(
    `SELECT pt.variant_id,
            round(${SAIDA_NA_JANELA}, 3)                          AS sold_qty,
            round(${SAIDA_NA_JANELA} / pol.lookback_days, 3)      AS daily_qty,
            GREATEST(pol.min_floor,
                     round(${SAIDA_NA_JANELA} / pol.lookback_days * pol.coverage_days, 3))
                                                                  AS suggested_min_stock,
            pt.min_stock                                          AS current_min_stock
       FROM product_tenant pt
       CROSS JOIN inventory_turnover_policy pol
      ORDER BY sold_qty DESC, pt.variant_id
      LIMIT $1`,
    [limite],
  )

  return rows.map((linha) => ({
    variantId: linha.variant_id,
    soldQty: linha.sold_qty,
    dailyQty: linha.daily_qty,
    suggestedMinStock: linha.suggested_min_stock,
    currentMinStock: linha.current_min_stock,
  }))
}
