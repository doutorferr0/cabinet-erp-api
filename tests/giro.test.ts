/**
 * O recálculo de `min_stock` por GIRO, e o job que o roda (`0092`).
 *
 * Duas coisas se provam aqui, e a segunda é a que o DoD do trilho pede:
 *
 * 1. **a conta** — janela, cobertura, piso, e o que NÃO conta como giro;
 * 2. **a config é POR EMPRESA** — a abacaxi com política e a uva sem, no mesmo
 *    banco, na mesma rodada do job, com resultados diferentes. Uma constante no
 *    código passaria em todo caso do item 1 e reprovaria aqui.
 *
 * **A venda é semeada por `INSERT` direto e não pelo kardex, e é exceção
 * declarada.** Todo o resto desta bateria abastece por `lancarMovimento`, que é
 * o caminho certo — mas ele carimba `occurred_at = now()`, e metade dos casos
 * aqui precisa de venda no PASSADO para medir a janela. `stock_movements` é
 * append-only por GRANT (não há `UPDATE` para corrigir a data depois), então ou
 * a linha nasce com a data que o caso precisa, ou a janela não é exercitável.
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { rodarRecalculoDoGiro } from '../src/jobs/recalcular-giro.ts'
import { giroDaEmpresa, recalcularMinimoPorGiro } from '../src/modules/estoque/giro.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
}, 180_000)

afterAll(async () => {
  await banco?.encerrar()
})

beforeEach(async () => {
  // Cada caso monta a própria política e o próprio histórico: herdar o do
  // anterior faria a bateria medir a ORDEM dos testes, que é o defeito que a
  // memória do projeto registra como "helper de cenário não idempotente".
  for (const empresa of [banco.cenario.abacaxi, banco.cenario.uva]) {
    await comEmpresa(banco.dono, empresa, async (cliente) => {
      await cliente.query('DELETE FROM inventory_turnover_policy')
      await cliente.query(`DELETE FROM stock_movements WHERE source_type = 'sale'`)
      await cliente.query('UPDATE product_tenant SET min_stock = 0')
    })
  }
})

async function definirPolitica(
  empresa: string,
  politica: {
    lookback: number
    coverage: number
    floor?: string
    enabled?: boolean
  },
): Promise<void> {
  await comEmpresa(banco.dono, empresa, async (cliente) => {
    await cliente.query(
      `INSERT INTO inventory_turnover_policy
         (tenant_id, lookback_days, coverage_days, min_floor, enabled)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        empresa,
        politica.lookback,
        politica.coverage,
        politica.floor ?? '0',
        politica.enabled ?? true,
      ],
    )
  })
}

/**
 * Uma venda com data escolhida. `delta` negativo é saída; positivo é o ESTORNO,
 * que usa o mesmo `source_type` e é o caso que o filtro de sinal existe para não
 * confundir com consumo.
 */
async function venda(
  empresa: string,
  deposito: string,
  variante: string,
  delta: string,
  diasAtras: number,
): Promise<void> {
  await comEmpresa(banco.dono, empresa, async (cliente) => {
    await cliente.query(
      `INSERT INTO stock_movements
         (tenant_id, variant_id, location_id, delta, balance_after, reason,
          source_type, source_id, occurred_at)
       VALUES ($1, $2, $3, $4, 0, 'venda semeada', 'sale', $5,
               now() - make_interval(days => $6::int))`,
      [empresa, variante, deposito, delta, randomUUID(), diasAtras],
    )
  })
}

async function minimo(empresa: string, variante: string): Promise<string> {
  return await comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ min_stock: string }>(
      'SELECT min_stock FROM product_tenant WHERE variant_id = $1',
      [variante],
    )
    return rows[0]?.min_stock ?? 'sem linha'
  })
}

async function recalcular(empresa: string): Promise<{ aplicada: boolean; variantes: number }> {
  return await comEmpresa(banco.runtime, empresa, async (cliente: PoolClient) => {
    return await recalcularMinimoPorGiro(cliente)
  })
}

describe('giro — a conta', () => {
  it('90 dias de janela e 30 de cobertura dão um terço do que saiu', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 90, coverage: 30 })
    // 90 peças em 90 dias = 1 por dia; 30 dias de cobertura = mínimo 30.
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-90', 10)

    const resultado = await recalcular(banco.cenario.abacaxi)

    expect(resultado.aplicada).toBe(true)
    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('30.000')
  })

  it('venda FORA da janela não conta', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30 })
    // 300 peças, mas há 200 dias: a janela de 30 dias não as alcança.
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-300', 200)

    await recalcular(banco.cenario.abacaxi)

    // Zero, e não "o valor que estava": a variante que parou de vender tem de
    // ver o mínimo CAIR, senão o alerta fica vermelho para sempre num item que
    // ninguém quer mais.
    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('0.000')
  })

  it('o ESTORNO da venda não abate o consumo', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30 })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-30', 5)
    // A devolução volta pelo MESMO `source_type`. Sem o filtro `delta < 0` ela
    // abateria o consumo que não desfez, e o mínimo cairia por causa de uma
    // peça que voltou — o oposto do que o giro deveria ler.
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '10', 4)

    await recalcular(banco.cenario.abacaxi)

    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('30.000')
  })

  it('o piso segura o mínimo do item que não vendeu', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30, floor: '5' })
    // Sem venda nenhuma na janela.

    await recalcular(banco.cenario.abacaxi)

    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('5.000')
  })

  it('o piso NÃO limita para baixo o que girou mais que ele', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30, floor: '5' })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-60', 5)

    await recalcular(banco.cenario.abacaxi)

    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('60.000')
  })

  it('a consulta de giro mostra o MESMO número que o job grava', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 90, coverage: 30 })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-90', 3)

    const sugerido = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const linhas = await giroDaEmpresa(cliente)
      return linhas.find((l) => l.variantId === variante)
    })
    await recalcular(banco.cenario.abacaxi)

    // A conta mora numa constante só justamente para isto: em duas cópias, a
    // tela sugeriria um mínimo diferente do que o job grava e ninguém saberia
    // qual das duas está certa.
    expect(sugerido?.suggestedMinStock).toBe('30.000')
    expect(sugerido?.suggestedMinStock).toBe(await minimo(banco.cenario.abacaxi, variante))
    expect(sugerido?.soldQty).toBe('90.000')
    expect(sugerido?.dailyQty).toBe('1.000')
  })
})

describe('giro — a política é POR EMPRESA', () => {
  it('empresa SEM política não participa, e o mínimo digitado à mão sobrevive', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30 })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-30', 5)
    // A uva não tem política — e tem um mínimo escolhido por gente.
    await comEmpresa(banco.dono, banco.cenario.uva, async (cliente) => {
      await cliente.query('UPDATE product_tenant SET min_stock = 7 WHERE variant_id = $1', [
        variante,
      ])
    })
    await venda(banco.cenario.uva, banco.cenario.depositoUva, variante, '-300', 5)

    const naAbacaxi = await recalcular(banco.cenario.abacaxi)
    const naUva = await recalcular(banco.cenario.uva)

    expect(naAbacaxi.aplicada).toBe(true)
    // **Sem `if` nenhum no código:** o `FROM inventory_turnover_policy` do
    // UPDATE não acha linha na empresa que não configurou, então o UPDATE afeta
    // zero linhas. É o RLS fazendo a política valer, não uma guarda.
    expect(naUva.aplicada).toBe(false)
    expect(naUva.variantes).toBe(0)

    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('30.000')
    // Intacto. Se este número virar 300, o job apagou trabalho de quem não pediu.
    expect(await minimo(banco.cenario.uva, variante)).toBe('7.000')
  })

  it('as duas empresas com políticas DIFERENTES dão números diferentes', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30 })
    await definirPolitica(banco.cenario.uva, { lookback: 30, coverage: 60 })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-30', 5)
    await venda(banco.cenario.uva, banco.cenario.depositoUva, variante, '-30', 5)

    await recalcular(banco.cenario.abacaxi)
    await recalcular(banco.cenario.uva)

    // Mesmo consumo, coberturas diferentes: 30 dias × 1/dia contra 60 × 1/dia.
    // Uma constante no código daria o mesmo número nas duas.
    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('30.000')
    expect(await minimo(banco.cenario.uva, variante)).toBe('60.000')
  })

  it('política desligada não participa, e a linha sobrevive para ser religada', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30, enabled: false })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-30', 5)

    const resultado = await recalcular(banco.cenario.abacaxi)

    expect(resultado.aplicada).toBe(false)
    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('0.000')

    const linha = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ lookback_days: number }>(
        'SELECT lookback_days FROM inventory_turnover_policy',
      )
      return rows[0]
    })
    // Desligar não é apagar: a janela ajustada continua lá.
    expect(linha?.lookback_days).toBe(30)
  })

  it('o recálculo carimba last_run_at só em quem participou', async () => {
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30 })
    await definirPolitica(banco.cenario.uva, { lookback: 30, coverage: 30, enabled: false })

    await recalcular(banco.cenario.abacaxi)
    await recalcular(banco.cenario.uva)

    const carimbo = async (empresa: string) =>
      await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ last_run_at: string | null }>(
          'SELECT last_run_at FROM inventory_turnover_policy',
        )
        return rows[0]?.last_run_at ?? null
      })

    expect(await carimbo(banco.cenario.abacaxi)).not.toBeNull()
    // Marcar a desligada seria mentir sobre um trabalho que não aconteceu — e a
    // pergunta que se faz quando o mínimo parece velho é exatamente esta.
    expect(await carimbo(banco.cenario.uva)).toBeNull()
  })
})

describe('giro — o job', () => {
  it('roda o grupo inteiro, uma transação por empresa, e diz quem participou', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30 })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-30', 5)

    // **Com a URL de RUNTIME**, que é a metade que prova o desenho: o job está
    // sujeito à mesma política que a aplicação. Rodar com a do dono passaria e
    // não protegeria nada.
    const rodadas = await rodarRecalculoDoGiro(banco.runtime)

    const abacaxi = rodadas.find((r) => r.empresaId === banco.cenario.abacaxi)
    const uva = rodadas.find((r) => r.empresaId === banco.cenario.uva)

    expect(abacaxi?.aplicada).toBe(true)
    expect(abacaxi?.variantes).toBeGreaterThan(0)
    // A empresa que não participa APARECE na saída, com `aplicada: false`:
    // silêncio aqui seria indistinguível de "o job não a viu".
    expect(uva?.aplicada).toBe(false)
    expect(uva?.variantes).toBe(0)

    expect(await minimo(banco.cenario.abacaxi, variante)).toBe('30.000')
  })

  it('rodar duas vezes dá o mesmo número — o job é idempotente sobre o mesmo estado', async () => {
    const variante = banco.cenario.varianteUva
    await definirPolitica(banco.cenario.abacaxi, { lookback: 30, coverage: 30 })
    await venda(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '-45', 5)

    await rodarRecalculoDoGiro(banco.runtime)
    const primeira = await minimo(banco.cenario.abacaxi, variante)
    await rodarRecalculoDoGiro(banco.runtime)
    const segunda = await minimo(banco.cenario.abacaxi, variante)

    // É o que torna o RETRY da fila seguro (`registrarJobs`, `retryLimit: 2`):
    // a conta é determinística sobre o estado do banco, então uma tentativa que
    // morra no meio e volte grava o MESMO número. Job cuja repetição não fosse
    // inócua não poderia entrar no catálogo com retry ligado.
    expect(segunda).toBe(primeira)
    expect(primeira).toBe('45.000')
  })
})
