/**
 * O envelope comum dos dez relatórios, e a fronteira que eles COMPÕEM.
 *
 * `page`, `pageSize` e `sortBy` são regra de FRONTEIRA e continuam morando em
 * `src/core/listagem/` — teto 100, página 1-based, campo fora da whitelist é
 * 400. Aqui não há uma segunda cópia dessas regras: `recortarRelatorio` chama o
 * `recortar` do core com a whitelist do relatório e usa `ordem`, `limite` e
 * `deslocamento` de lá.
 *
 * **O que este arquivo acrescenta é a única diferença real entre relatório e
 * listagem: `summary` é do PERÍODO e `rows` é da PÁGINA.** Um relatório paginado
 * cujo total saísse da soma das linhas visíveis mentiria exatamente onde dói —
 * quem abre a página 1 de 500 produtos concluiria que o faturamento da empresa é
 * o dos 100 primeiros.
 *
 * `q` e `filters` NÃO são publicados por relatório nenhum — e por isso mesmo eles
 * são REPASSADOS ao core: `filtraveis` ausente é o que faz `sqlDoFiltro` recusar
 * em voz alta com 400. **Não repassar seria pior que não publicar**: o parâmetro
 * chegaria, seria descartado em silêncio, e a tela mostraria a condição no painel
 * sobre uma lista que ela não estreitou. É o modo de falhar que a guarda
 * `tests/filtros-do-contrato.test.ts` mede.
 */

import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'

/** Os parâmetros que todo relatório aceita, na forma em que o glue os entrega. */
export type ConsultaDeRelatorio = PedidoDeLista & {
  from?: string
  to?: string
  supplierId?: string
  productGroup?: string
  pieceType?: string
  granularity?: string
  month?: number
  role?: string
  salespersonId?: string
  minDaysWithoutSale?: number
  includeZero?: boolean
  belowMinimumOnly?: boolean
  shortageOnly?: boolean
}

/**
 * Valida paginação e ordenação pelo core e devolve o recorte.
 *
 * O `onde` que volta é sempre `true` — o WHERE de um relatório é o período e os
 * filtros dele, montados na consulta —, e o que se aproveita é o resto: o 400 do
 * `pageSize` acima de 100, o 400 do `sortBy` fora da whitelist, e a ordem já
 * escrita com desempate estável.
 */
export function recortarRelatorio(
  consulta: ConsultaDeRelatorio,
  plano: { campos: MapaDeCampos; ordemPadrao: string; descPadrao?: boolean },
): Recorte {
  // `exactOptionalPropertyTypes` está ligado: a chave presente com `undefined` é
  // diferente da chave ausente, e o `PedidoDeLista` só aceita a segunda. Copiar
  // só o que veio é o que preserva essa diferença — passar `sortBy: undefined`
  // faria o tipo recusar, e forçá-lo com `as` esconderia a distinção que o
  // `recortar` usa para decidir entre a ordem pedida e a padrão.
  const pedido: PedidoDeLista = {}
  if (consulta.sortBy !== undefined) pedido.sortBy = consulta.sortBy
  // **O sentido PADRÃO é do relatório, não do core.** A listagem ordena crescente
  // por padrão porque lista de cadastro se lê em ordem alfabética; relatório, não
  // — "o maior faturamento primeiro" e "o item parado há mais tempo primeiro" são
  // a pergunta, e um ranking que abre pelo último colocado obriga o operador a ir
  // à última página para ver o que ele foi buscar. Os dois que abrem crescente
  // (comparativo por período, aniversário por dia) dizem isso passando `false`.
  pedido.sortDesc = consulta.sortDesc ?? plano.descPadrao ?? false
  if (consulta.page !== undefined) pedido.page = consulta.page
  if (consulta.pageSize !== undefined) pedido.pageSize = consulta.pageSize
  // Repassados para SEREM RECUSADOS: com `filtraveis` ausente no plano, o core
  // responde 400 dizendo que este recurso não publica `filters`. Ignorá-los aqui
  // devolveria 200 com o filtro descartado.
  if (consulta.filters !== undefined) pedido.filters = consulta.filters
  if (consulta.joinOperator !== undefined) pedido.joinOperator = consulta.joinOperator

  return recortar(pedido, {
    campos: plano.campos,
    buscaEm: [],
    ordemPadrao: plano.ordemPadrao,
  })
}

/** A página pedida, ecoada — o cliente pediu, o servidor confirma o que usou. */
export function paginaDe(consulta: ConsultaDeRelatorio): { page: number; pageSize: number } {
  return { page: consulta.page ?? 1, pageSize: consulta.pageSize ?? 50 }
}

/**
 * Dinheiro e contagem chegam do `pg` como STRING (`bigint` e `numeric` não cabem
 * em `number` sem perda, e o driver não arrisca). Centavos cabem: o teto seguro
 * do JavaScript são 90 trilhões de centavos, e o contrato publica `int64` porque
 * é o tipo da coluna, não porque o valor chega perto.
 *
 * `null` continua `null` — item sem preço não vale zero, vale desconhecido.
 */
export function inteiro(bruto: string | number | null): number {
  return typeof bruto === 'number' ? bruto : Number(bruto)
}

export function inteiroOuNulo(bruto: string | number | null): number | null {
  return bruto === null ? null : inteiro(bruto)
}

/**
 * Quantidade viaja como TEXTO, e é decisão do contrato: `numeric(18,3)` não cabe
 * em double sem perder a terceira casa, e a terceira casa de uma quantidade é
 * metro linear de chapa.
 *
 * O que o Postgres devolve já é o texto exato — normalizar aqui seria
 * reintroduzir o arredondamento que o tipo evita.
 */
export function quantidade(bruto: string | null): string {
  return bruto ?? '0'
}

/**
 * Percentual com 4 casas, em TEXTO, e nulo quando não há base de comparação.
 *
 * Divisão por zero não é "crescimento infinito": é ausência de denominador, e
 * mandar `0` faria a tela desenhar estabilidade onde houve estreia.
 */
export function percentual(numerador: number, denominador: number): string | null {
  if (denominador === 0) return null
  return ((numerador / denominador) * 100).toFixed(4)
}

/**
 * `NULLS LAST` na coluna PRINCIPAL da ordem, e não no fim da cláusula inteira.
 *
 * **Defeito medido, e ele passa despercebido:** `recorte.ordem` já vem com o
 * desempate (`days_without_sale DESC, description ASC`), então anexar
 * ` NULLS LAST` no fim da string aplica a regra ao DESEMPATE — a coluna que
 * ninguém queria — e a principal fica com o padrão do Postgres, que em `DESC` é
 * `NULLS FIRST`. O sintoma: o relatório de dias sem venda abre com os itens que
 * NUNCA venderam no topo, que é exatamente o contrário do combinado, e a lista
 * continua parecendo ordenada.
 *
 * Onde isto importa: nos três relatórios em que o nulo significa "não se aplica"
 * — sem preço, sem venda, sem data —, e em nenhum deles o nulo é o pior caso a
 * mostrar primeiro.
 */
export function comNulosNoFim(ordem: string): string {
  const virgula = ordem.indexOf(',')
  return virgula === -1
    ? `${ordem} NULLS LAST`
    : `${ordem.slice(0, virgula)} NULLS LAST${ordem.slice(virgula)}`
}
