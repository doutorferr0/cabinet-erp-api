/**
 * A metade VENDA da formação de preço do legado — a conta, e só a conta.
 *
 * Arquivo sem `import`, sem banco e sem `req`: é função pura de propósito, porque
 * é a única peça deste trilho que dá para conferir contra valor conhecido sem
 * subir nada. Quando o dump do SoftLux estiver acessível, o teste de ouro
 * (≥5 produtos reais conferidos pelo user, DoD da api#114) exercita ESTAS
 * funções, não a rota.
 *
 * ## A fórmula
 *
 * ```
 * liquido = Pre_Tabela − desc1..desc4 em CASCATA − créditos ICMS/PIS/COFINS
 * VENDA   = round(liquido × Ipr_Indice, 2)
 * ```
 *
 * Vinda das procs `CalcularProduto`/`CalcularPorProduto`, medida na api#114 §2.
 * **O preço de venda é o líquido de COMPRA multiplicado pelo índice, aplicado
 * ANTES de qualquer imposto de saída** — imposto e taxa entram só na apuração de
 * CUSTO e LUCRO, que não estão aqui e dependem da decisão do contador.
 *
 * ## Por que tudo é `bigint`, inclusive o que caberia em `number`
 *
 * Float em dinheiro é veto do projeto, e a razão fica visível justamente numa
 * conta como esta: são SEIS multiplicações encadeadas antes do primeiro
 * arredondamento. Em ponto flutuante, `0.1 * 0.9` já não é `0.09`, e o erro entra
 * na sexta casa da PRIMEIRA e sai na segunda casa da SEXTA. Com `bigint` não há
 * erro para acumular — o que existe é uma fração exata, arredondada UMA vez, no
 * fim.
 *
 * Arredondar a cada degrau da cascata seria a outra armadilha: quatro
 * arredondamentos a favor da casa somam alguns centavos por peça, e num orçamento
 * de trinta linhas isso é a diferença que o cliente confere na calculadora.
 *
 * ## As duas escalas, e por que não são a mesma
 *
 * - **Percentual: 4 casas implícitas sobre 100%** — `1_000_000` = 100%,
 *   `100_000` = 10%. É a escala de `discountPercent` do contrato e de
 *   `electrician_percent` (0075).
 * - **Índice: 4 casas implícitas sobre 1** — `10_000` = 1,0000, `25_600` = 2,56.
 *   Ele é MULTIPLICADOR, não percentual: a mediana do legado é 2,56, e escrevê-la
 *   como 256% seria dizer a mesma coisa com um fator 100 de armadilha entre as
 *   duas leituras.
 *
 * As duas têm quatro casas e bases diferentes; é por isso que elas têm nomes
 * diferentes aqui e não uma constante só.
 */

/** `1_000_000` = 100%, na escala de 4 casas implícitas do contrato. */
export const PERCENTUAL_TOTAL = 1_000_000

/** `10_000` = 1,0000 — o índice é multiplicador, não percentual. */
export const INDICE_NEUTRO = 10_000

const PERCENTUAL_TOTAL_N = BigInt(PERCENTUAL_TOTAL)
const INDICE_NEUTRO_N = BigInt(INDICE_NEUTRO)

/**
 * Os fatores que a conta consome — sete de `price_indexes`, um de
 * `variant_table_prices`.
 *
 * Não é a linha do banco: é o que a FÓRMULA precisa. Passar a linha inteira
 * faria esta função depender do formato da tabela, e o teste de ouro teria de
 * montar uma linha de banco para conferir uma multiplicação.
 */
export type FatoresDePreco = {
  /** `Preco_Produto.Pre_Tabela` em centavos — o preço de LISTA da compra. */
  tablePriceCents: number
  /** `Ipr_Indice`, escala `INDICE_NEUTRO`. */
  indexValue: number
  /** Os quatro descontos da cascata, escala `PERCENTUAL_TOTAL`. */
  discount1Percent: number
  discount2Percent: number
  discount3Percent: number
  discount4Percent: number
  /** Créditos da COMPRA, escala `PERCENTUAL_TOTAL`. */
  icmsCreditPercent: number
  pisCreditPercent: number
  cofinsCreditPercent: number
}

/**
 * Os três créditos SOMAM sobre a mesma base; os quatro descontos CASCATEIAM.
 *
 * **A diferença não é estilística, e a razão de cada lado é diferente.**
 *
 * Desconto comercial em cascata é como o fornecedor negocia: "10 mais 10" são
 * duas reduções sucessivas sobre o que sobrou, e dão 19%, não 20%. Somá-los daria
 * líquido MENOR que o real — e preço de venda abaixo do que a peça custa.
 *
 * Crédito de imposto não se acumula assim: ICMS, PIS e COFINS incidem, cada um,
 * sobre o valor da NOTA — a mesma base. Cascateá-los faria o crédito de COFINS
 * ser calculado sobre um valor já reduzido pelos outros dois, que não é como
 * apuração de crédito funciona.
 *
 * **Confiança: alta na cascata, MÉDIA na soma dos créditos.** A cascata está
 * escrita na fórmula do legado, campo a campo. A soma é leitura da linha
 * `− créditos ICMS/PIS/COFINS`, que aparece como UM termo — e é também o
 * comportamento fiscalmente correto. Sem o dump não dá para fechar em alta, e é
 * exatamente esta a linha que o teste de ouro decide. Se ela estiver errada, o
 * conserto é AQUI, num lugar só, e não espalhado por handler.
 */
export function creditosSomados(f: FatoresDePreco): number {
  return f.icmsCreditPercent + f.pisCreditPercent + f.cofinsCreditPercent
}

/**
 * O líquido de compra em centavos — `Pre_Tabela` menos cascata menos créditos.
 *
 * Devolve `bigint` e NÃO arredonda: quem arredonda é `precoDeVenda`, uma vez só,
 * no fim. Um líquido arredondado aqui seria o primeiro dos dois arredondamentos
 * que este arquivo existe para evitar.
 *
 * A fração vai como par (numerador, denominador) porque é isso que ela é —
 * reduzi-la a um inteiro já seria arredondar.
 */
function liquidoExato(f: FatoresDePreco): { num: bigint; den: bigint } {
  let num = BigInt(f.tablePriceCents)
  let den = 1n

  // A CASCATA: cada desconto incide sobre o que sobrou do anterior.
  for (const percentual of [
    f.discount1Percent,
    f.discount2Percent,
    f.discount3Percent,
    f.discount4Percent,
  ]) {
    num *= PERCENTUAL_TOTAL_N - BigInt(percentual)
    den *= PERCENTUAL_TOTAL_N
  }

  // OS CRÉDITOS: uma dedução só, sobre o líquido já descontado.
  //
  // O `max(0)` não é paranoia de tipo: a escrita recusa soma de créditos acima de
  // 100% (400), mas linha semeada por ETL ou por migração futura entra sem passar
  // pela rota. Preço NEGATIVO é o defeito que ninguém vê até a fatura — aqui ele
  // vira zero, que pelo menos é visivelmente errado na tela.
  const credito = BigInt(Math.max(0, Math.min(creditosSomados(f), PERCENTUAL_TOTAL)))
  num *= PERCENTUAL_TOTAL_N - credito
  den *= PERCENTUAL_TOTAL_N

  return { num, den }
}

/**
 * O líquido de compra ARREDONDADO ao centavo — para exibir, não para calcular.
 *
 * `precoDeVenda` NÃO passa por aqui: ele multiplica a fração exata pelo índice e
 * arredonda uma vez. Esta função existe para a tela e para o teste de ouro
 * poderem conferir o degrau do meio contra a planilha de quem opera.
 */
export function liquidoDeCompraCents(f: FatoresDePreco): number {
  const { num, den } = liquidoExato(f)
  return Number(arredondar(num, den))
}

/**
 * **O coração do preço:** `round(líquido de compra × índice)`.
 *
 * O resultado é em CENTAVOS, inteiro. O `round(…, 2)` do legado arredonda a duas
 * casas de REAIS, que aqui é o próprio centavo — a conversão de escala já
 * aconteceu na entrada, e arredondar de novo seria arredondar duas vezes.
 *
 * Devolve `number` e não `bigint` porque é isto que atravessa a fronteira HTTP:
 * o contrato declara `int64`, e `JSON.stringify` não serializa `bigint`. A conta
 * inteira acontece em `bigint`; a conversão é o último passo, depois do
 * arredondamento — na ordem contrária, o float voltaria pela porta dos fundos.
 */
export function precoDeVenda(f: FatoresDePreco): number {
  const { num, den } = liquidoExato(f)
  return Number(arredondar(num * BigInt(f.indexValue), den * INDICE_NEUTRO_N))
}

/**
 * Arredondamento MEIO-PARA-CIMA de uma fração não-negativa, sem tocar em float.
 *
 * `floor(x + 1/2)` escrito só com inteiros: `(2·num + den) / (2·den)`. A divisão
 * de `bigint` já trunca para baixo, e como `num` e `den` são não-negativos (o
 * líquido nunca fica negativo — ver `liquidoExato`), truncar É o piso.
 *
 * Meio-para-cima e não meio-para-par: é o que `ROUND()` do SQL Server faz, e o
 * legado é a referência contra a qual o teste de ouro vai comparar. Divergir aqui
 * daria um centavo de diferença em metade das peças cujo preço cai exatamente no
 * meio — e "quase igual" é o pior resultado possível de uma migração de preço.
 */
function arredondar(num: bigint, den: bigint): bigint {
  return (num * 2n + den) / (den * 2n)
}
