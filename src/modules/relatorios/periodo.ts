/**
 * O PERÍODO, e o balde em que ele é cortado.
 *
 * Seis dos dez relatórios recortam por data e dois deles agrupam por balde (mês,
 * trimestre, semestre, ano). A conta do balde mora aqui, e num lugar só, pelo
 * mesmo motivo que a listagem mora em `src/core/listagem/`: fronteira em duas
 * cópias vira duas fronteiras, e o dia em que o comparativo chamar de `2026-Q3`
 * o que o demonstrativo chama de `2026-3` é o dia em que as duas telas param de
 * poder ser conferidas uma contra a outra.
 *
 * **O balde é calculado pelo POSTGRES, não aqui.** `date_trunc` conhece o
 * calendário; recortar mês em JavaScript sobre data erra na virada do fuso, e o
 * container roda em UTC enquanto o runner não necessariamente. O que este
 * arquivo faz é escolher a expressão e traduzir a chave para o rótulo que o
 * contrato manda o SERVIDOR escolher — "senão cada tela inventa o seu e o CSV
 * exportado sai diferente do impresso".
 */

import { pedidoInvalido, TIPO } from '../../core/http/problema.ts'

export type Granularidade = 'month' | 'quarter' | 'semester' | 'year'

export type Periodo = { de: string; ate: string }

/**
 * `from`/`to` são obrigatórios no contrato e o glue já os cobra. A ORDEM entre
 * eles, não — e período invertido devolveria zero linhas em silêncio, com quem
 * lê concluindo que o trimestre foi perfeito. É o precedente do relatório de
 * perdas do CRM, e vale igual aqui.
 */
export function exigirPeriodo(consulta: { from?: string; to?: string }): Periodo {
  const de = consulta.from as string
  const ate = consulta.to as string
  if (de > ate) {
    throw pedidoInvalido('O início do período não pode ser depois do fim.', TIPO.generico)
  }
  return { de, ate }
}

/**
 * O contrato publica uma lista por relatório — o comparativo aceita `year`, o
 * demonstrativo por atendente não. Valor fora da lista é 400 em voz alta, como
 * toda whitelist deste repo: ignorado, o relatório sairia agrupado por mês com a
 * tela dizendo "trimestral".
 */
export function exigirGranularidade(
  bruta: string | undefined,
  aceitas: readonly Granularidade[],
): Granularidade {
  const valor = (bruta ?? 'month') as Granularidade
  if (!aceitas.includes(valor)) {
    throw pedidoInvalido(
      `Não dá para agrupar por \`${bruta}\`. Aceitos: ${aceitas.join(', ')}.`,
      TIPO.generico,
    )
  }
  return valor
}

/**
 * A expressão que trunca a data no início do balde.
 *
 * Semestre não existe em `date_trunc` — o Postgres para no trimestre. A conta é
 * o ANO truncado mais seis meses quando o mês passou de junho, e não
 * `quarter / 2`, que daria o mesmo resultado por coincidência (Q1/Q2 → 0, Q3/Q4
 * → 1) e erraria no dia em que alguém trocasse a divisão inteira por
 * arredondamento.
 *
 * `coluna` entra por INTERPOLAÇÃO e não por bind, como toda coluna de ordenação
 * deste repo: identificador não aceita parâmetro. O valor nunca vem do cliente —
 * é literal escrito no chamador.
 */
export function truncar(coluna: string, granularidade: Granularidade): string {
  switch (granularidade) {
    case 'month':
      return `date_trunc('month', ${coluna})`
    case 'quarter':
      return `date_trunc('quarter', ${coluna})`
    case 'semester':
      return `(date_trunc('year', ${coluna}) + make_interval(months => CASE WHEN extract(month FROM ${coluna}) > 6 THEN 6 ELSE 0 END))`
    case 'year':
      return `date_trunc('year', ${coluna})`
  }
}

/** O passo de UM balde, para achar o período imediatamente anterior. */
export function passo(granularidade: Granularidade): string {
  switch (granularidade) {
    case 'month':
      return "interval '1 month'"
    case 'quarter':
      return "interval '3 months'"
    case 'semester':
      return "interval '6 months'"
    case 'year':
      return "interval '1 year'"
  }
}

const MES_POR_EXTENSO = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
]

/**
 * A chave ORDENÁVEL do balde e o rótulo por extenso.
 *
 * A chave é ordenável como TEXTO de propósito (`2026-08` < `2026-09` <
 * `2026-10`): ela é o `sortBy` do comparativo, e ordenar por ela tem de dar a
 * ordem cronológica sem o servidor guardar a data ao lado.
 *
 * Recebe o início do balde já truncado pelo banco, em `YYYY-MM-DD`.
 */
export function rotularBalde(
  inicioISO: string,
  granularidade: Granularidade,
): { bucket: string; label: string } {
  const [ano, mes] = inicioISO.split('-').map(Number) as [number, number]
  switch (granularidade) {
    case 'month':
      return {
        bucket: `${ano}-${String(mes).padStart(2, '0')}`,
        label: `${MES_POR_EXTENSO[mes - 1]}/${ano}`,
      }
    case 'quarter': {
      const trimestre = Math.floor((mes - 1) / 3) + 1
      return { bucket: `${ano}-Q${trimestre}`, label: `${trimestre}º trimestre de ${ano}` }
    }
    case 'semester': {
      const semestre = mes > 6 ? 2 : 1
      return { bucket: `${ano}-S${semestre}`, label: `${semestre}º semestre de ${ano}` }
    }
    case 'year':
      return { bucket: String(ano), label: String(ano) }
  }
}
