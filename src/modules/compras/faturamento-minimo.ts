/**
 * O FATURAMENTO MÍNIMO do fornecedor — a regra que decide se uma ordem de
 * compra pode existir.
 *
 * É a regra que o legado carrega no cadastro do fornecedor e cobra na ordem
 * (comparativo Softlux, vols. 01 §2 e 03), e a primeira deste servidor em que a
 * recusa depende de um cadastro de TERCEIRO — não do que o cliente mandou, não
 * do papel de quem pede. Por isso ela responde **409** e não 400: o corpo pode
 * estar perfeitamente bem formado, e o que está errado é o estado do mundo lá
 * fora, que o cliente não tinha como validar sozinho.
 *
 * ## Módulo PURO, e é decisão
 *
 * Nada aqui abre transação, lê banco ou conhece Fastify. A entrada é o que já
 * foi lido; a saída é o veredito. O motivo é que esta é a única regra do módulo
 * de compras com aritmética de dinheiro e mais de um caminho — geral, por grupo,
 * e a combinação dos dois —, e regra assim escrita dentro do handler só é
 * exercitável subindo Postgres e falando HTTP. Aqui ela é exercitável por
 * tabela, e o handler fica com o que é dele: ler, chamar, traduzir em resposta.
 *
 * ## As duas contas, e por que o mínimo por grupo SUBSTITUI o geral
 *
 * O contrato fixa: "o mínimo por grupo SUBSTITUI o geral para os itens daquele
 * grupo, não soma com ele". Somar tudo num total só deixaria o fornecedor que
 * exige R$ 3.000 de LED aceitar uma ordem de R$ 3.000 de perfil — que é
 * exatamente o que o mínimo por grupo existe para impedir.
 *
 * Então são N+1 contas independentes:
 *
 *   · uma por GRUPO que tenha mínimo próprio, contra os itens daquele grupo;
 *   · uma GERAL, contra todo o resto — os itens sem grupo e os de grupo que não
 *     tem mínimo próprio.
 *
 * Uma ordem com itens de dois grupos com mínimo próprio tem de atender os dois.
 * A recusa diz TODAS as contas que faltaram, não a primeira: o comprador que
 * corrige uma de cada vez descobre a segunda depois de refazer o trabalho.
 *
 * ## O que entra na conta, e o que NÃO entra
 *
 * **O desconto geral entra.** Ele é percentual e uniforme, então aplicá-lo por
 * linha dá o mesmo resultado que aplicá-lo no total — não há escolha de rateio a
 * fazer, e é por isso que ele pode entrar sem arbitrariedade. Se o comprador
 * negociou 5% de desconto, o fornecedor recebe 5% a menos, e é contra o que ele
 * recebe que o mínimo dele é medido.
 *
 * **O ACRÉSCIMO não entra, e esta é a decisão que precisa estar escrita.**
 * `surchargeCents` é frete cobrado à parte, embalagem, taxa — não é mercadoria.
 * Um fornecedor que exige R$ 3.000 exige R$ 3.000 de PEÇA; deixar o frete
 * completar o mínimo faria uma ordem de R$ 2.900 passar por ter R$ 150 de frete,
 * e o fornecedor recusaria o faturamento que este servidor tinha aprovado.
 *
 * O arredondamento do desconto é feito UMA vez por linha, com `Math.round`, e o
 * resultado é somado. A alternativa — somar e depois descontar — dá um centavo
 * diferente em algumas ordens, e as duas contas conviveriam no mesmo sistema no
 * dia em que a tela reproduzisse a errada.
 */

/** Uma linha da ordem, reduzida ao que a regra precisa. */
import { DESCONTO_TOTAL, dividirArredondando } from '../orcamento/calculo.ts'

export type LinhaParaMinimo = {
  /** Total da linha em CENTAVOS, antes do desconto geral. */
  readonly totalCents: number
  /**
   * O grupo de produto da linha, ou `null` na linha sem grupo.
   *
   * Linha sem grupo NUNCA tem mínimo próprio — ela soma contra o geral. É o
   * comportamento certo e não um caso omisso: "sem grupo" não é um grupo, e
   * tratá-lo como um faria todas as linhas soltas da ordem virarem uma conta
   * separada que nenhum fornecedor pediu.
   */
  readonly productGroupId: string | null
}

/** O que o cadastro do fornecedor diz sobre mínimos. */
export type MinimosDoFornecedor = {
  /** `null` = o fornecedor não impõe mínimo geral, e a conta geral nem roda. */
  readonly geralCents: number | null
  /** Mínimo por grupo. Grupo ausente do mapa não tem mínimo próprio. */
  readonly porGrupoCents: ReadonlyMap<string, number>
}

/** Uma conta que não fechou. */
export type Falta = {
  /** `null` na conta GERAL; o id do grupo na conta de grupo. */
  readonly productGroupId: string | null
  /** Quanto a ordem somou nesta conta, já com o desconto. */
  readonly somaCents: number
  /** Quanto o fornecedor exige. */
  readonly minimoCents: number
  /** `minimoCents - somaCents`, sempre positivo. */
  readonly faltamCents: number
}

/**
 * Aplica o desconto geral a UMA linha.
 *
 * Exportada porque o total da ordem tem de ser calculado com a MESMA conta —
 * duas fórmulas para o mesmo desconto é como o total gravado e o total validado
 * divergem em um centavo, e ninguém descobre até o fornecedor reclamar.
 *
 * **`descontoPercent` está na escala do projeto: 10000 = 1%, 1000000 = 100%.**
 * A `0038` nasceu com escala própria (0–100) e a `0057` a corrigiu; o número
 * que entra aqui é o mesmo que entra em orçamento e pedido, e a conta é a mesma
 * (`DESCONTO_TOTAL` e `dividirArredondando` vêm de lá, não de uma cópia). Em
 * `bigint` porque `totalCents * 1_000_000` passa do inteiro seguro do
 * JavaScript numa ordem grande, e passar dele arredonda em silêncio.
 */
export function comDesconto(totalCents: number, descontoPercent: number): number {
  if (descontoPercent <= 0) return totalCents
  const restante = DESCONTO_TOTAL - BigInt(descontoPercent)
  return Number(dividirArredondando(BigInt(totalCents) * restante, DESCONTO_TOTAL))
}

/**
 * As contas que NÃO fecharam. Lista vazia = a ordem pode existir.
 *
 * Devolve lista e não booleano porque a resposta precisa dizer QUANTO falta e
 * PARA QUAL grupo: o mínimo é cadastro do fornecedor, e a tela não tem como
 * calcular isso sozinha. É o que vai para o `detail` do 409.
 */
export function faltasDeFaturamentoMinimo(
  linhas: readonly LinhaParaMinimo[],
  descontoPercent: number,
  minimos: MinimosDoFornecedor,
): Falta[] {
  const porGrupo = new Map<string, number>()
  let geral = 0

  for (const linha of linhas) {
    const valor = comDesconto(linha.totalCents, descontoPercent)
    const grupo = linha.productGroupId
    // A pergunta não é "tem grupo?" e sim "tem mínimo PRÓPRIO?". Uma linha de um
    // grupo que o fornecedor não singularizou soma contra o geral, junto com as
    // linhas sem grupo nenhum — é o que "substitui" quer dizer.
    if (grupo !== null && minimos.porGrupoCents.has(grupo)) {
      porGrupo.set(grupo, (porGrupo.get(grupo) ?? 0) + valor)
    } else {
      geral += valor
    }
  }

  const faltas: Falta[] = []

  for (const [grupo, soma] of porGrupo) {
    const minimo = minimos.porGrupoCents.get(grupo) as number
    if (soma < minimo) {
      faltas.push({
        productGroupId: grupo,
        somaCents: soma,
        minimoCents: minimo,
        faltamCents: minimo - soma,
      })
    }
  }

  // **A conta geral só roda se sobrou linha para ela.** Uma ordem inteiramente
  // composta de grupos com mínimo próprio tem `geral === 0`, e cobrar o mínimo
  // geral contra zero recusaria uma ordem que atende tudo que o fornecedor
  // pediu. O `null` já significa "não impõe mínimo"; este ramo cobre o outro
  // caso, que é "impõe, mas não há nada nesta conta".
  const temLinhaNoGeral = linhas.some(
    (l) => l.productGroupId === null || !minimos.porGrupoCents.has(l.productGroupId),
  )
  if (minimos.geralCents !== null && temLinhaNoGeral && geral < minimos.geralCents) {
    faltas.push({
      productGroupId: null,
      somaCents: geral,
      minimoCents: minimos.geralCents,
      faltamCents: minimos.geralCents - geral,
    })
  }

  return faltas
}

/**
 * A frase do `detail` do 409.
 *
 * Mora aqui e não no handler porque ela é a única parte acionável da resposta —
 * o contrato diz que a tela mostra o que veio, nunca "algo deu errado" — e uma
 * frase montada no handler seria montada de novo, diferente, no próximo caminho
 * que precisasse dela.
 */
export function frasePorFaltar(
  faltas: readonly Falta[],
  nomeDoGrupo: (id: string) => string,
): string {
  return faltas
    .map((f) => {
      const onde =
        f.productGroupId === null ? 'no total' : `no grupo ${nomeDoGrupo(f.productGroupId)}`
      return `${onde}, faltam ${emReais(f.faltamCents)} para o mínimo de ${emReais(f.minimoCents)}`
    })
    .join('; ')
}

/** Centavos em reais, para a frase. Nunca para conta — conta é em inteiro. */
function emReais(centavos: number): string {
  return `R$ ${(centavos / 100).toFixed(2).replace('.', ',')}`
}
