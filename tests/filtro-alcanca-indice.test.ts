/**
 * O RECORTE NUMÉRICO TEM DE SER ALCANÇÁVEL POR ÍNDICE.
 *
 * Esta é a única propriedade de `src/core/listagem/filtro.ts` que nenhuma
 * asserção de RESULTADO enxerga: com `coluna::numeric = $1::numeric` a lista
 * volta exatamente igual — mesma linha, mesmo total, mesmo 200 — e o Postgres
 * varre a tabela inteira para achá-la. Medido no par local inflado em
 * 2026-08-25: `/api/quotes?filters=number eq` custava 44 ms lendo 75.005 linhas
 * para devolver UMA, com `ix_quotes_tenant_number` (que existe desde a `0016`)
 * fora do plano.
 *
 * Por isso o teste é sobre o PLANO, e não sobre a string de SQL montada:
 * conferir a string seria escrever a implementação duas vezes, e ela passaria
 * com qualquer outro cast que também afastasse o índice. O que importa é o
 * efeito — e o efeito só existe contra Postgres de verdade, com linhas
 * suficientes para o planner ter escolha.
 *
 * O cenário semeia 2.000 orçamentos porque abaixo disso todo plano é Seq Scan e
 * o planner está certo: varrer três páginas é mais barato que descer no índice.
 * Um teste que passasse com 5 linhas não mediria nada.
 */

import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MapaDeCampos } from '../src/core/listagem/campos.ts'
import { recortar } from '../src/core/listagem/consulta.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

/** O mesmo mapa que `/api/quotes` publica para `number` — variante `number`. */
const CAMPOS: MapaDeCampos = {
  number: { coluna: 'q.number', variante: 'number' },
  issuedAt: { coluna: 'q.issued_at', variante: 'date' },
}

const QUANTOS = 2_000

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      `INSERT INTO quotes (tenant_id, number, issued_at, customer_id, customer_name)
         SELECT $1, 1000 + g, current_date - (g % 300), $2, 'Cliente ' || g
           FROM generate_series(1, ${QUANTOS}) g`,
      [banco.cenario.abacaxi, banco.cenario.parceiroAbacaxi],
    )
    await cliente.query('ANALYZE quotes')
  })
}, 300_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** O plano da consulta que o módulo de listagem monta, em texto. */
async function plano(filtro: unknown[]): Promise<string> {
  const recorte = recortar(
    { filters: JSON.stringify(filtro) },
    {
      campos: CAMPOS,
      filtraveis: CAMPOS,
      buscaEm: [],
      ordemPadrao: 'number',
    },
  )
  return comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente: PoolClient) => {
    const { rows } = await cliente.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE) SELECT q.id, q.number FROM quotes q
        WHERE ${recorte.onde} ORDER BY ${recorte.ordem} LIMIT ${recorte.limite}`,
      recorte.valores,
    )
    return rows.map((r) => r['QUERY PLAN']).join('\n')
  })
}

/**
 * Quantas linhas o plano leu e jogou fora.
 *
 * É a medida que interessa, e é mais dura que procurar `Seq Scan`: o recorte da
 * empresa entra por `ix_quotes_tenant_number` de qualquer jeito, então um plano
 * pode não ter Seq Scan nenhum e ainda assim descartar 2.000 linhas num
 * `Filter:` — foi exatamente o que aconteceu com a faixa antes deste ajuste, e
 * o caso passava verde sem medir nada.
 */
function descartadas(texto: string): number {
  return [...texto.matchAll(/Rows Removed by Filter: (\d+)/g)].reduce(
    (soma, m) => soma + Number(m[1]),
    0,
  )
}

describe('o filtro por número alcança o índice da coluna', () => {
  it('`eq` não varre a tabela para achar um orçamento pelo número', async () => {
    const texto = await plano([{ field: 'number', operator: 'eq', value: '1500' }])
    expect(texto, texto).not.toMatch(/Seq Scan on quotes/)
    expect(descartadas(texto), texto).toBe(0)
  })

  it('a faixa (`gte`) recorta pelo índice, sem descartar a tabela inteira', async () => {
    // 2.900 está acima do maior número semeado: o recorte devolve ZERO linhas, e
    // a pergunta é se ele chegou a esse zero lendo a tabela ou descendo no
    // índice. Com a coluna convertida, o plano lia as 2.000 e descartava todas.
    const texto = await plano([{ field: 'number', operator: 'gte', value: '2900' }])
    expect(descartadas(texto), texto).toBeLessThan(QUANTOS / 10)
  })

  /**
   * A recíproca: valor com casa decimal continua em `numeric`, e ali a promoção
   * da coluna é inevitável. O que NÃO pode acontecer é a busca virar erro — quem
   * digita `15,5` no campo de número procura algo que não existe, e a resposta
   * disso é lista vazia.
   */
  it('valor decimal não vira erro; devolve lista vazia', async () => {
    const texto = await plano([{ field: 'number', operator: 'eq', value: '1500.5' }])
    expect(texto, texto).toMatch(/rows=0/)
  })
})
