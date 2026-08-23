/**
 * A entrada no estoque da peça devolvida — o passo que o legado guarda como
 * CARIMBO, e que este módulo mantém como passo próprio.
 *
 * ## Por que é um segundo passo, e não efeito de gravar a devolução
 *
 * `DevolucaoProduto` tem o par `DevPro_usuarioestoque` + `DevPro_DtHrUsuarioEstoque`:
 * quem deu entrada e quando. **Enquanto ele é nulo, a peça voltou no PAPEL e não
 * na prateleira** — é o "condicionada a análise" da tela, medido na api#116, e
 * não é status nenhum. O documento é do vendedor; a conferência é do
 * almoxarifado, e acontece depois, às vezes dias depois, às vezes nunca (a peça
 * volta quebrada e não retorna ao saldo).
 *
 * Fazer a devolução somar estoque na hora de gravar apagaria essa distinção — e
 * o saldo passaria a contar peça que ninguém viu.
 *
 * ## A idempotência é do BANCO, não do `if`
 *
 * O carimbo entra por `UPDATE ... WHERE stock_entry_at IS NULL RETURNING`. Ler,
 * decidir e escrever deixaria dois cliques simultâneos passarem pelos dois
 * `SELECT` antes de qualquer um gravar — e o resultado seria a MESMA peça
 * entrando duas vezes no kardex, que é justamente o erro que o inventário
 * descobre meses depois. Zero linha de volta não é "nada a fazer": é a pergunta
 * de por que, e a resposta sai de uma segunda consulta, já sem corrida possível.
 *
 * ## O movimento é `return`, e a palavra já existia
 *
 * `ck_stock_movements_source_type` (`0035`) declara `return` desde sempre — e
 * até hoje ninguém a emitia. O CHECK `ck_stock_movements_origem_completa` exige
 * o documento junto, então a origem não podia nem ser gravada à mão. Este é o
 * primeiro produtor dela.
 */

import { and, eq, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'
import { type LinhaDeMovimento, lancarMovimento } from '../estoque/lancamento.ts'

export type PedidoDeEntrada = {
  readonly devolucaoId: string
  readonly lineNumber: number
  /** Já resolvido pelo chamador, como em `lancarMovimento`. */
  readonly localId: string
  /** Quem está conferindo. É ele que vira o carimbo — o par exige os dois. */
  readonly funcionarioId: string
}

export type EntradaRegistrada = {
  /**
   * `null` quando a linha não tem variante — peça digitada à mão volta no papel
   * e não tem o que somar em saldo nenhum. O carimbo acontece do mesmo jeito:
   * ele é sobre a CONFERÊNCIA, não sobre o kardex.
   */
  readonly movimento: LinhaDeMovimento | null
  readonly quantidade: string
}

export async function darEntradaNoEstoque(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeEntrada,
): Promise<EntradaRegistrada> {
  const carimbado = await banco.execute<{
    variant_id: string | null
    quantity: string
    description: string
    number: string
  }>(sql`
    UPDATE sales_return_items AS i
       SET stock_entry_by = ${pedido.funcionarioId}, stock_entry_at = now()
      FROM sales_returns AS d
     WHERE d.tenant_id = i.tenant_id
       AND d.id = i.return_id
       AND i.return_id = ${pedido.devolucaoId}
       AND i.line_number = ${pedido.lineNumber}
       AND i.stock_entry_at IS NULL
       AND d.status = 'active'
    RETURNING i.variant_id, i.quantity, i.description, d.number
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
    // Entrada é POSITIVO: a devolução devolve peça ao saldo. O sinal sai daqui e
    // não do chamador — origem que decide o próprio sinal é como uma tela de
    // devolução acaba baixando estoque.
    delta: Number(linha.quantity),
    motivo: `Devolução ${linha.number}`,
    origem: { tipo: 'return', documento: pedido.devolucaoId },
    funcionarioId: pedido.funcionarioId,
  })

  return { movimento, quantidade: linha.quantity }
}

/**
 * Por que o `UPDATE` não pegou nada — e as três respostas são diferentes para
 * quem está na tela.
 *
 * Sem isto, "já conferido", "documento cancelado" e "linha que não existe"
 * responderiam a mesma coisa, e o operador tentaria de novo nos três casos.
 */
async function explicarRecusa(banco: BancoTipado, pedido: PedidoDeEntrada) {
  const achado = await banco
    .select({
      stock_entry_at: esquema.sales_return_items.stock_entry_at,
      status: esquema.sales_returns.status,
    })
    .from(esquema.sales_return_items)
    .innerJoin(
      esquema.sales_returns,
      and(
        eq(esquema.sales_returns.tenant_id, esquema.sales_return_items.tenant_id),
        eq(esquema.sales_returns.id, esquema.sales_return_items.return_id),
      ),
    )
    .where(
      and(
        eq(esquema.sales_return_items.return_id, pedido.devolucaoId),
        eq(esquema.sales_return_items.line_number, pedido.lineNumber),
      ),
    )
    .limit(1)

  const linha = achado[0]
  if (linha === undefined) return naoEncontrado('Linha da devolução não encontrada.')
  if (linha.status !== 'active') return conflito('A devolução está cancelada.')
  return conflito('Esta linha já teve entrada no estoque.')
}
