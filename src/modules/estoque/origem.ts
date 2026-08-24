/**
 * A ORIGEM de um movimento de estoque — o que a `0035` acrescentou ao kardex.
 *
 * O kardex já dizia o quê, o quanto, o onde e o quem. Faltava DE ONDE: a baixa
 * que saiu por uma venda e a baixa que alguém lançou na mão são a mesma linha em
 * `stock_movements`, distinguíveis só pelo `reason`, que é texto livre digitado
 * por gente. Estornar um documento casando texto livre é como o estorno erra a
 * linha — e estorno que erra a linha some com peça que ninguém vendeu.
 *
 * **O tipo aqui espelha o CHECK `ck_stock_movements_origem_completa`, e é essa a
 * razão de ele ser união e não um par de campos opcionais:** `'sale'` sem id não
 * é representável. Se fossem dois campos soltos (`tipo?`, `documento?`), o par
 * incoerente compilaria, chegaria ao banco e só ali seria recusado — 500 no
 * lugar de erro de compilação, e num caminho que só a venda exercita.
 *
 * O vocabulário é FECHADO nos dois lugares de propósito. O banco recusa
 * `'vneda'` porque texto livre em coluna de tipo produz exatamente isso, e o
 * defeito só aparece meses depois, na tela que filtra por origem e devolve lista
 * curta demais. Origem nova custa uma migração de uma linha E uma entrada aqui —
 * as duas no mesmo commit, senão o tipo promete o que a coluna recusa.
 *
 * **Ainda não sai pela API.** `StockMovementDto` não declara `sourceType` nem
 * `sourceId`, e o serializador do Fastify apaga em silêncio o que não está no
 * schema da resposta — devolver os campos daqui não faria nada visível. Expor
 * exige PR no `cabinet-erp-web` antes (blocker registrado na api#100).
 */

/**
 * As origens que carregam DOCUMENTO. `manual` fica de fora porque ela é
 * definida pela ausência dele — ver `OrigemDoMovimento`.
 */
export const ORIGENS_COM_DOCUMENTO = [
  'sale',
  'purchase',
  'transfer',
  'return',
  // O EMPRÉSTIMO da demonstração (`0037`), e ele é origem PRÓPRIA e não `sale`:
  // a peça sai e VOLTA, e estornar uma demonstração procurando por `sale`
  // acharia também as vendas do mesmo dia. O documento atrás é o pedido de
  // demonstração, o mesmo id nas duas pontas.
  'demo',
  'inventory',
  // As duas da `0069`, e as duas existem porque `manual` NÃO carrega documento:
  // um lote de ajuste e uma requisição são N movimentos vindos de UMA decisão, e
  // sem palavra própria o que os ligaria seria o `reason` — texto livre.
  //
  // `adjustment` guarda o DELTA que alguém decidiu aplicar; `inventory` guarda a
  // diferença entre o contado e o esperado. Parecem a mesma coisa na tabela e
  // não são na tela: uma tem contagem atrás, a outra tem decisão.
  'adjustment',
  // Consumo INTERNO — a peça que a empresa gasta em vez de vender. Separada de
  // `sale` de propósito: junta, ela entraria em todo relatório de faturamento.
  'requisition',
  // A COMPLEMENTAÇÃO (`0076`) — a peça mandada de graça para consertar uma
  // entrega, sem venda nova. Separada de `sale` porque nada é cobrado: junta,
  // ela entraria em todo relatório de faturamento como receita que ninguém
  // recebeu, e a margem apareceria boa demais.
  //
  // E separada de `requisition` porque consumo interno é peça que a empresa
  // GASTA, e esta a empresa ENTREGA — o cliente fica com ela. Estornar uma
  // complementação procurando por `requisition` acharia também a amostra e o
  // material de obra própria.
  'complement',
] as const

export type OrigemComDocumento = (typeof ORIGENS_COM_DOCUMENTO)[number]

/**
 * Ou é lançamento de tela, sem documento atrás, ou é consequência de um
 * documento e diz QUAL. Não há terceiro estado, e é o CHECK da `0035` que
 * garante isso também para quem escrever por fora deste módulo.
 */
export type OrigemDoMovimento =
  | { readonly tipo: 'manual' }
  | { readonly tipo: OrigemComDocumento; readonly documento: string }

/** O que a rota do kardex lança: operador na tela, sem documento. */
export const ORIGEM_MANUAL: OrigemDoMovimento = { tipo: 'manual' }

/**
 * As duas colunas de `stock_movements`, prontas para o INSERT. A conversão mora
 * num lugar só porque o par é uma invariante: montá-lo à mão em cada chamador é
 * o caminho por onde `source_type` e `source_id` se descolam.
 */
export function colunasDaOrigem(origem: OrigemDoMovimento): {
  source_type: string
  source_id: string | null
} {
  return origem.tipo === 'manual'
    ? { source_type: 'manual', source_id: null }
    : { source_type: origem.tipo, source_id: origem.documento }
}
