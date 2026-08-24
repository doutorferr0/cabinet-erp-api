/**
 * Gravar a COMPLEMENTAÇÃO — a peça mandada de graça para consertar uma entrega.
 *
 * ## O que ela é, já que o legado não diz
 *
 * `Saida_complementacao` tem ZERO linhas em 11 anos (api#116, §1): a tela existe
 * e nunca recebeu um registro. Isto entra como **decisão de produto**, e a
 * consequência prática é que não há coluna medida para copiar — cada escolha
 * abaixo se defende sozinha, e onde o legado calaria a forma vem da IRMÃ, a
 * devolução.
 *
 * Complementar é mandar peça a mais para um pedido já entregue, sem cobrar. Não
 * é venda (nada é faturado), não é requisição (o cliente fica com a peça) e não
 * é troca (nada volta). É o outro lado da devolução, e a `0077` a modelou assim.
 *
 * ## O pedido de origem é OBRIGATÓRIO, e é aqui que ela difere da devolução
 *
 * A `0063` deixou `sales_returns.order_id` NULÁVEL porque
 * `Devolucao.ven_codigopre` é nulável no legado: peça trocada no balcão volta sem
 * venda de origem. Complementar é o contrário — complementa-se ALGO. "Mandei uma
 * peça a mais, não sei de qual pedido" é uma saída de estoque sem causa, e essa
 * já tem nome desde a `0069`: `requisition`.
 *
 * ## O cliente sai do PEDIDO, nunca do corpo
 *
 * Mesma regra do crédito: documento cujo cliente vem do que o cliente digitou é
 * documento que muda de dono por digitação. Aqui o `customer_id` e o
 * `customer_name` são lidos de `orders` e CONGELADOS — renomear a razão social
 * depois não pode reescrever o papel que já foi para a casa dele.
 */

import { sql } from 'drizzle-orm'
import type { BancoTipado } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'

export type ItemDaComplementacao = {
  readonly variantId?: string | null
  /** A linha do pedido que está sendo complementada. Nula quando a peça não estava na venda. */
  readonly orderLineNumber?: number | null
  readonly description: string
  readonly finish?: string | null
  readonly size?: string | null
  readonly unit?: string | null
  /** `numeric(18,3)` — texto, para não passar por ponto flutuante no caminho. */
  readonly quantity: string
  /** CUSTO, não preço: a complementação não fatura, ela produz prejuízo. */
  readonly unitCostCents?: bigint
}

export type PedidoDeComplementacao = {
  readonly orderId: string
  readonly reasonId?: string | null
  readonly description?: string | null
  readonly notes?: string | null
  readonly itens: ReadonlyArray<ItemDaComplementacao>
}

export type ComplementacaoRegistrada = {
  readonly id: string
  readonly number: string
  readonly customerId: string
  readonly linhas: number
}

/**
 * O pedido de origem, com o que a complementação precisa congelar.
 *
 * Recusa pedido CANCELADO: complementar uma venda que declara não valer é mandar
 * peça de graça para um documento que ninguém honra. Pedido `concluded` é
 * justamente o caso normal — é de entrega concluída que falta peça —, e por isso
 * a recusa é só `cancelled` e não "diferente de `active`". A `0063` pagou
 * exatamente esse defeito no rebase dela.
 */
async function pedidoDeOrigem(
  banco: BancoTipado,
  orderId: string,
): Promise<{ customerId: string; customerName: string }> {
  const { rows } = await banco.execute<{
    customer_id: string
    customer_name: string
    status: string
  }>(sql`
    SELECT customer_id, customer_name, status FROM orders WHERE id = ${orderId} LIMIT 1
  `)

  const pedido = rows[0]
  if (pedido === undefined) throw naoEncontrado('Pedido de origem não encontrado.')
  if (pedido.status === 'cancelled') {
    throw conflito('O pedido de origem está cancelado e não aceita complementação.')
  }
  return { customerId: pedido.customer_id, customerName: pedido.customer_name }
}

/**
 * Grava o documento inteiro: cabeçalho e grade.
 *
 * Não abre transação e não pode — módulo de negócio não abre conexão nem emite
 * `BEGIN` (`tests/arquitetura.test.ts` cobra). Quem envolve isto numa transação
 * é a borda, e é por isso que cabeçalho e itens não podem divergir: ou os dois
 * entram, ou nenhum.
 */
export async function registrarComplementacao(
  banco: BancoTipado,
  empresa: string,
  pedido: PedidoDeComplementacao,
): Promise<ComplementacaoRegistrada> {
  if (pedido.itens.length === 0) {
    throw conflito('Complementação precisa de pelo menos uma linha.')
  }

  const origem = await pedidoDeOrigem(banco, pedido.orderId)

  const criado = await banco.execute<{ id: string; number: string }>(sql`
    INSERT INTO sales_complements
      (tenant_id, order_id, customer_id, customer_name, description, notes, reason_id)
    VALUES
      (${empresa}, ${pedido.orderId}, ${origem.customerId}, ${origem.customerName},
       ${pedido.description ?? null}, ${pedido.notes ?? null}, ${pedido.reasonId ?? null})
    RETURNING id, number
  `)

  const cabecalho = criado.rows[0]
  // `INSERT ... RETURNING` sem linha com RLS ligado é a política recusando em
  // silêncio: a empresa do GUC não é a do `tenant_id` proposto.
  if (cabecalho === undefined) {
    throw conflito('A complementação foi recusada pela empresa ativa.')
  }

  // `line_number` sai do ÍNDICE e não do corpo: numeração é DO documento, e
  // deixar o cliente escolhê-la é deixá-lo mandar duas linhas 3 — que a PK
  // recusaria com um erro sobre chave duplicada, falando de banco para quem
  // digitou uma grade.
  let linha = 0
  for (const item of pedido.itens) {
    linha += 1
    await banco.execute(sql`
      INSERT INTO sales_complement_items
        (tenant_id, complement_id, line_number, order_line_number, variant_id,
         description, finish, size, unit, quantity, unit_cost_cents)
      VALUES
        (${empresa}, ${cabecalho.id}, ${linha}, ${item.orderLineNumber ?? null},
         ${item.variantId ?? null}, ${item.description}, ${item.finish ?? null},
         ${item.size ?? null}, ${item.unit ?? null}, ${item.quantity},
         ${(item.unitCostCents ?? 0n).toString()})
    `)
  }

  return {
    id: cabecalho.id,
    number: cabecalho.number,
    customerId: origem.customerId,
    linhas: linha,
  }
}

/**
 * Cancela a complementação.
 *
 * `WHERE status = 'active'` no próprio `UPDATE`, e não um `SELECT` antes: dois
 * cliques simultâneos passariam pelas duas leituras. Zero linha de volta é a
 * pergunta de por quê, respondida por uma segunda consulta já sem corrida.
 *
 * **Cancelar NÃO estorna o estoque.** A peça que já saiu está com o cliente, e
 * um documento cancelado não a traz de volta — quem a traz de volta é uma
 * devolução, que é o outro documento. Cancelar aqui impede o que ainda não
 * saiu: as linhas sem carimbo param de poder ser separadas, porque
 * `darSaidaNoEstoque` exige `status = 'active'`.
 */
export async function cancelarComplementacao(
  banco: BancoTipado,
  complementacaoId: string,
): Promise<void> {
  const { rows } = await banco.execute<{ id: string }>(sql`
    UPDATE sales_complements
       SET status = 'cancelled', updated_at = now()
     WHERE id = ${complementacaoId} AND status = 'active'
    RETURNING id
  `)
  if (rows.length > 0) return

  const achado = await banco.execute<{ status: string }>(sql`
    SELECT status FROM sales_complements WHERE id = ${complementacaoId} LIMIT 1
  `)
  if (achado.rows[0] === undefined) throw naoEncontrado('Complementação não encontrada.')
  throw conflito('A complementação já está cancelada.')
}
