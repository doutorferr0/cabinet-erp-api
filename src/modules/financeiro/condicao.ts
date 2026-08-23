/**
 * A condição de pagamento vira PARCELAS — a regra pura, sem banco.
 *
 * É o coração do módulo e o que o DoD cobra: "pedido com 3 parcelas → CR com 3
 * parcelas nas datas certas". Sem banco de propósito, porque as duas coisas que
 * podem dar errado aqui não são de banco:
 *
 *   1. **O centavo que sobra.** Dividir R$ 1.000,00 em três não dá três valores
 *      iguais. Arredondar cada parcela e somar produz 999,99 ou 1.000,01 — e um
 *      centavo a menos deixa o título eternamente em aberto, enquanto um a mais
 *      cobra do cliente dinheiro que ele não deve. A soma das parcelas TEM de
 *      ser igual ao total, sempre, e o resto vai na ÚLTIMA parcela.
 *   2. **A data que escorrega.** Vencimento é `date`, não instante. Somar dias
 *      com `Date` local faz a parcela de 30 dias cair no dia 29 ou 31 conforme o
 *      fuso de quem roda — e o servidor de produção não roda no fuso de quem
 *      testa. Aqui a aritmética é sobre UTC e a saída é `YYYY-MM-DD`, que é o
 *      que o Postgres recebe sem reinterpretar.
 *
 * **Percentual com QUATRO casas implícitas** (10000 = 1%, 1000000 = 100%), o
 * mesmo `integer` de `orders.discount_percent`. Ponto flutuante aqui seria a
 * porta pela qual 33,3333% três vezes deixa de somar 100%.
 */

/**
 * Uma linha de `payment_term_installments` — e o par
 * `percent`/`amountCents` espelha o `PaymentTermInstallmentDto` do contrato:
 * **exatamente um dos dois**, nunca ambos e nunca nenhum.
 */
export type LinhaDaCondicao = {
  readonly sequence: number
  /** Dias contados da EMISSÃO — não da parcela anterior. */
  readonly daysFromIssue: number
  /** Quatro casas implícitas: 1000000 = 100%. `null` quando a parcela é de valor fixo. */
  readonly percent: number | null
  /** Valor fixo em centavos — a entrada que não é fração do total. `null` quando é percentual. */
  readonly amountCents: number | null
}

export type ParcelaPlanejada = {
  readonly sequence: number
  /** `YYYY-MM-DD`. */
  readonly dueDate: string
  readonly amountCents: number
}

/** 100% em quatro casas implícitas. */
export const CEM_POR_CENTO = 1_000_000

/**
 * O plano de parcelas de um título.
 *
 * `linhas` vazio é caso REAL e não erro: é a venda à vista, e ela vira UMA
 * parcela vencendo na própria emissão. Tratar como erro obrigaria toda empresa a
 * cadastrar uma condição "à vista" antes de faturar a primeira venda.
 *
 * Lança quando os percentuais não somam 100% — porque aí o título nasceria
 * cobrando menos (ou mais) do que vale, e a diferença só apareceria na
 * conciliação, meses depois.
 */
export function planejarParcelas(
  totalCents: number,
  emissao: string,
  linhas: readonly LinhaDaCondicao[],
): ParcelaPlanejada[] {
  if (!Number.isInteger(totalCents) || totalCents <= 0) {
    throw new Error(`total do título tem de ser inteiro positivo em centavos: ${totalCents}`)
  }

  if (linhas.length === 0) {
    return [{ sequence: 1, dueDate: emissao, amountCents: totalCents }]
  }

  const ordenadas = [...linhas].sort((a, b) => a.sequence - b.sequence)

  // **Parcela de VALOR FIXO é recusada aqui, e isso é dívida DECLARADA, não
  // esquecimento.** A coluna existe porque o contrato a declara
  // (`PaymentTermInstallmentDto.amountCents`, a entrada de R$ 500 que não é
  // fração do total), mas a regra de COMPOSIÇÃO não foi decidida por ninguém: se
  // o fixo sai do total antes de os percentuais incidirem, e o que acontece
  // quando o fixo é maior que o total. O próprio contrato diz isso em palavras e
  // recusa a mistura com 400. Inventar um arredondamento aqui o fixaria no
  // servidor para sempre e ele apareceria num documento assinado.
  const fixa = ordenadas.find((linha) => linha.amountCents !== null)
  if (fixa !== undefined) {
    throw new Error(
      `parcela ${fixa.sequence} é de valor fixo, e a ordem de aplicação entre fixo e ` +
        `percentual ainda não foi decidida — ver PaymentTermWriteRequest no contrato`,
    )
  }

  const somaPercentual = ordenadas.reduce((soma, linha) => soma + (linha.percent ?? 0), 0)
  if (somaPercentual !== CEM_POR_CENTO) {
    throw new Error(
      `os percentuais da condição somam ${somaPercentual}, não ${CEM_POR_CENTO} (100%)`,
    )
  }

  const parcelas: ParcelaPlanejada[] = []
  let distribuido = 0

  ordenadas.forEach((linha, indice) => {
    const ultima = indice === ordenadas.length - 1
    // **O resto vai na última, e é aqui que a soma fecha.** `Math.floor` em todas
    // as anteriores garante que nenhuma passe do que lhe cabe; a última recebe o
    // que faltar — no máximo alguns centavos.
    //
    // **`BigInt` e não `Math.floor` sobre a multiplicação**: `totalCents` é
    // `bigint` no banco, e `total × percent` passa de `Number.MAX_SAFE_INTEGER`
    // (9,007×10^15) num título de R$ 90 milhões — 9×10^9 centavos vezes 10^6.
    // A partir dali a multiplicação em ponto flutuante perde o dígito final e o
    // rateio começa a errar centavo em silêncio, exatamente no tipo de documento
    // em que ninguém confere na mão. A divisão de `BigInt` já trunca para baixo,
    // que é o `floor` que se quer aqui.
    const valor = ultima
      ? totalCents - distribuido
      : Number((BigInt(totalCents) * BigInt(linha.percent ?? 0)) / BigInt(CEM_POR_CENTO))
    distribuido += valor
    parcelas.push({
      sequence: indice + 1,
      dueDate: somarDias(emissao, linha.daysFromIssue),
      amountCents: valor,
    })
  })

  // Uma condição com muitas parcelas de percentual minúsculo pode zerar uma
  // delas por arredondamento. Parcela de zero centavos é recusada pelo CHECK da
  // `0064`, e falhar aqui diz POR QUÊ — o erro do banco diria só "violates check
  // constraint".
  const zerada = parcelas.find((p) => p.amountCents <= 0)
  if (zerada !== undefined) {
    throw new Error(
      `parcela ${zerada.sequence} ficaria com ${zerada.amountCents} centavos — ` +
        `total ${totalCents} é pequeno demais para esta condição`,
    )
  }

  return parcelas
}

/**
 * `YYYY-MM-DD` + N dias, em UTC.
 *
 * `Date.UTC` e `toISOString()` nos dois extremos: nada aqui toca o fuso da
 * máquina, então a mesma emissão produz o mesmo vencimento em São Paulo, na VPS
 * e no container de teste.
 */
export function somarDias(dataISO: string, dias: number): string {
  const [ano, mes, dia] = dataISO.split('-').map(Number)
  if (ano === undefined || mes === undefined || dia === undefined || Number.isNaN(ano)) {
    throw new Error(`data de emissão fora do formato YYYY-MM-DD: ${dataISO}`)
  }
  const base = Date.UTC(ano, mes - 1, dia)
  return new Date(base + dias * 86_400_000).toISOString().slice(0, 10)
}
