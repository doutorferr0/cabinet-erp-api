/**
 * A SAÍDA de estoque da peça complementada — o espelho exato de
 * `devolucao/entrada.ts`, e a simetria é a decisão, não a economia.
 *
 * A devolução guarda o par `stock_entry_by`/`stock_entry_at`: enquanto ele é
 * nulo, a peça voltou no PAPEL e não na prateleira. Aqui o par é
 * `stock_exit_by`/`stock_exit_at` e diz a mesma coisa do outro lado: enquanto
 * nulo, a peça foi PROMETIDA ao cliente e ainda está no galpão.
 *
 * Fazer a complementação baixar estoque na hora de gravar apagaria essa
 * distinção — e o saldo passaria a não contar peça que está lá. Pior: as duas
 * telas são irmãs, e quem aprendeu que a devolução espera a conferência do
 * almoxarifado não reaprende que a complementação não espera. Duas telas
 * simétricas que se comportam diferente é o que faz o operador errar as duas.
 *
 * ## A idempotência é do BANCO, não do `if`
 *
 * O carimbo entra por `UPDATE ... WHERE stock_exit_at IS NULL RETURNING`. Ler,
 * decidir e escrever deixaria dois cliques simultâneos passarem pelos dois
 * `SELECT` antes de qualquer um gravar — e a MESMA peça sairia duas vezes do
 * kardex, que é o erro que o inventário descobre meses depois. Zero linha de
 * volta não é "nada a fazer": é a pergunta de por quê, e a resposta sai de uma
 * segunda consulta, já sem corrida possível.
 *
 * ## O movimento é `complement`, palavra nova da `0077`
 *
 * Não é `sale`: nada é cobrado, e junta ela entraria em todo relatório de
 * faturamento como receita que ninguém recebeu. Não é `requisition`: consumo
 * interno é peça que a empresa GASTA, e esta a empresa ENTREGA. O argumento
 * inteiro está na `0077` e em `estoque/origem.ts`.
 *
 * ## O saldo negativo NÃO é permitido aqui
 *
 * `lancarMovimento` tem `permitirNegativo`, e a separação de venda é a única
 * origem que o liga — porque peça vendida sai antes de a nota do fornecedor ser
 * lançada, e isso é rotina de loja. Complementação não tem essa pressa: ela
 * conserta uma entrega que já aconteceu, e mandar peça que o sistema diz não
 * existir é o momento certo de parar e conferir.
 */

import { and, eq, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'
import { type LinhaDeMovimento, lancarMovimento } from '../estoque/lancamento.ts'

export type PedidoDeSaida = {
  readonly complementacaoId: string
  readonly lineNumber: number
  /** Já resolvido pelo chamador, como em `lancarMovimento`. */
  readonly localId: string
  /** Quem está separando. É ele que vira o carimbo — o par exige os dois. */
  readonly funcionarioId: string
}

export type SaidaRegistrada = {
  /**
   * `null` quando a linha não tem variante — peça digitada à mão sai no papel e
   * não tem o que baixar em saldo nenhum. O carimbo acontece do mesmo jeito: ele
   * é sobre a SEPARAÇÃO, não sobre o kardex.
   */
  readonly movimento: LinhaDeMovimento | null
  readonly quantidade: string
}

export async function darSaidaNoEstoque(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeSaida,
): Promise<SaidaRegistrada> {
  const carimbado = await banco.execute<{
    variant_id: string | null
    quantity: string
    description: string
    number: string
  }>(sql`
    UPDATE sales_complement_items AS i
       SET stock_exit_by = ${pedido.funcionarioId}, stock_exit_at = now()
      FROM sales_complements AS c
     WHERE c.tenant_id = i.tenant_id
       AND c.id = i.complement_id
       AND i.complement_id = ${pedido.complementacaoId}
       AND i.line_number = ${pedido.lineNumber}
       AND i.stock_exit_at IS NULL
       AND c.status = 'active'
    RETURNING i.variant_id, i.quantity, i.description, c.number
  `)

  const linha = carimbado.rows[0]
  if (linha === undefined) throw await explicarRecusa(banco, pedido)

  if (linha.variant_id === null) {
    return { movimento: null, quantidade: linha.quantity }
  }

  const movimento = await lancarMovimento(banco, {
    empresa,
    varianteId: linha.variant_id,
    localId: pedido.localId,
    // Saída é NEGATIVO, e o sinal sai daqui e não do chamador — origem que
    // decide o próprio sinal é como uma tela de complementação acaba SOMANDO
    // estoque. O espelho está em `devolucao/entrada.ts`, onde o mesmo comentário
    // justifica o positivo.
    delta: `-${linha.quantity}`,
    motivo: `Complementação ${linha.number}`,
    origem: { tipo: 'complement', documento: pedido.complementacaoId },
    funcionarioId: pedido.funcionarioId,
  })

  return { movimento, quantidade: linha.quantity }
}

/**
 * Por que o `UPDATE` não pegou nada — e as três respostas são diferentes para
 * quem está na tela.
 *
 * Sem isto, "já separado", "documento cancelado" e "linha que não existe"
 * responderiam a mesma coisa, e o operador tentaria de novo nos três casos.
 */
async function explicarRecusa(banco: BancoTipado, pedido: PedidoDeSaida) {
  const achado = await banco
    .select({
      stock_exit_at: esquema.sales_complement_items.stock_exit_at,
      status: esquema.sales_complements.status,
    })
    .from(esquema.sales_complement_items)
    .innerJoin(
      esquema.sales_complements,
      and(
        eq(esquema.sales_complements.tenant_id, esquema.sales_complement_items.tenant_id),
        eq(esquema.sales_complements.id, esquema.sales_complement_items.complement_id),
      ),
    )
    .where(
      and(
        eq(esquema.sales_complement_items.complement_id, pedido.complementacaoId),
        eq(esquema.sales_complement_items.line_number, pedido.lineNumber),
      ),
    )
    .limit(1)

  const linha = achado[0]
  if (linha === undefined) return naoEncontrado('Linha da complementação não encontrada.')
  if (linha.status !== 'active') return conflito('A complementação está cancelada.')
  return conflito('Esta linha já teve saída do estoque.')
}
