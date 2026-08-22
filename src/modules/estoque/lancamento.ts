/**
 * O LANÇAMENTO no kardex — a sequência de escritas que faz um movimento existir.
 *
 * Até a `0035` havia um caminho só até `stock_movements`: a rota manual
 * (`CreateStockMovement`), e a sequência morava dentro dela. A `0047` trouxe o
 * segundo — o recebimento de compra —, e é aí que a sequência precisa sair do
 * handler: ela não é um detalhe de rota, é a INVARIANTE do estoque.
 *
 * ## O que é a invariante, e por que duas cópias dela seriam duas invariantes
 *
 * Um movimento não é uma linha; são cinco escritas que só fazem sentido juntas:
 *
 *   1. `product_tenant` nasce se ainda não existe — movimento em variante nunca
 *      precificada CRIA a linha (decisão do user, 2026-08-18). Estoque é fato
 *      físico, preço é decisão comercial, e um não espera o outro.
 *   2. `stock_balances` anda por DELTA, com `ON CONFLICT DO UPDATE` — o UPSERT
 *      trava a linha e o `RETURNING` devolve o saldo que DE FATO ficou.
 *   3. Esse número — e nunca um saldo lido numa segunda consulta — é o
 *      `balance_after`. A segunda consulta é a janela por onde kardex e saldo
 *      divergem, e a divergência não se descobre no dia: descobre-se no
 *      inventário, meses depois.
 *   4. `product_tenant.stock_qty` recebe o MESMO delta, na mesma transação: a
 *      soma dos depósitos e este número andam juntos ou não andam.
 *   5. `stock_movements` por último, com o "onde", o saldo do local e o "de
 *      onde".
 *
 * A segunda cópia dessa sequência não erra no dia em que é escrita. Ela erra no
 * dia em que UMA delas ganha um passo — a reconciliação do ADR-009 passa a valer
 * para o `product_tenant` e não para o saldo do depósito, e o relatório de
 * estoque passa a discordar de si mesmo dependendo de a peça ter entrado por
 * compra ou pela tela. É o mesmo motivo pelo qual listagem nova COMPÕE
 * `src/core/listagem/` em vez de reimplementar página e teto.
 *
 * ## O que NÃO mora aqui
 *
 * **Resolver o depósito.** Quem pede um `locationId` recebe 404 se ele não é da
 * empresa e 409 se está inativo, e essas duas recusas são sobre o PEDIDO — o
 * recebimento resolve o depósito no cabeçalho, uma vez, e não por movimento.
 * Quem chega aqui já sabe onde está lançando.
 *
 * **A ORDEM entre chamadas.** Quem lança N movimentos numa transação só (o
 * recebimento) precisa de uma ordem determinística entre eles, senão duas
 * transações que tocam as mesmas variantes em ordens diferentes se enroscam.
 * Isso é decisão de quem tem a lista na mão, não de quem grava uma linha — ver
 * `src/modules/recebimento/confirmacao.ts`.
 */

import { eq, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito } from '../../core/http/problema.ts'
import { colunasDaOrigem, type OrigemDoMovimento } from './origem.ts'

/**
 * `pg` devolve `numeric` como string — chega em texto e sai convertido, porque
 * o contrato declara `delta`/`balanceAfter` como NUMBER. `occurred_at` chega
 * como `Date` pelo `pg` cru e como STRING pelo Drizzle (o schema gerado declara
 * `timestamp({ mode: 'string' })`, e essa escolha não é editável à mão).
 *
 * O tipo carrega os dois porque o kardex é lido pelos dois caminhos, e a
 * conversão mora num lugar só: o que não pode existir é a conversão em duas
 * cópias, porque no dia em que uma delas mudasse a listagem e a criação
 * responderiam `occurredAt` em formatos diferentes para o mesmo movimento.
 */
export type LinhaDeMovimento = {
  id: string
  variant_id: string
  location_id: string
  delta: string
  balance_after: string
  reason: string
  occurred_at: Date | string
  employee_id: string | null
}

export type PedidoDeLancamento = {
  /** A empresa da transação. O `WITH CHECK` da política é quem confere. */
  readonly empresa: string
  readonly varianteId: string
  /** Já resolvido pelo chamador — ver "o que NÃO mora aqui". */
  readonly localId: string
  /**
   * Entrada é positivo, saída é negativo. Zero é aceito: ver `conferirMovimento`.
   *
   * **Aceita STRING além de `number`, e a `0042` é quem precisou disso.** A rota
   * do kardex recebe `delta` como número do JSON e não tem escolha; mas o balanço
   * calcula a diferença (`counted_qty - expected_qty`) em `numeric` DENTRO do
   * Postgres, e ela chega como texto exato. Passá-la por `number` só para caber
   * aqui reintroduziria o ponto flutuante num valor que tem de fechar com a soma
   * dos saldos — `0.1 + 0.2` em três casas é o exemplo de sempre. O corpo da
   * função já faz `String(...)`, então o texto atravessa sem conversão nenhuma.
   */
  readonly delta: number | string
  readonly motivo: string
  readonly origem: OrigemDoMovimento
  readonly funcionarioId: string | null
  /**
   * Deixa o saldo do depósito ficar NEGATIVO. Ausente ou `false` é a regra
   * normal — ver a recusa em `lancarMovimento`.
   *
   * A separação de venda é a única origem que a liga hoje, e o motivo é de
   * loja, não de código: peça vendida sai do galpão antes de a nota de entrada
   * do fornecedor ser lançada, e isso é a rotina, não um defeito. Recusar ali
   * pararia a expedição por causa da papelada de terceiro. É a mesma decisão
   * que o ADR-009 já tinha tomado no banco, ao deixar `stock_balances.qty` sem
   * CHECK de sinal — aqui ela só ganha quem pode invocá-la.
   *
   * **Quem liga isto assume o saldo negativo como ESTADO, não como erro:** a
   * conferência que o descobre é o balanço (`inventory_counts`), não esta
   * gravação.
   */
  readonly permitirNegativo?: boolean
}

/**
 * Grava um movimento e devolve a linha do kardex.
 *
 * **A ordem das escritas é fixa, e é o que evita deadlock:** `product_tenant` →
 * `stock_balances` → `product_tenant` (delta) → `stock_movements`. Dois
 * movimentos simultâneos na mesma variante pegam as mesmas travas na mesma
 * ordem, e serializam em vez de se enroscarem.
 *
 * **A recusa de saldo negativo mora aqui, e não no chamador**, porque ela é
 * sobre o efeito FÍSICO e não sobre o pedido HTTP: qualquer origem que tire mais
 * do que há no depósito tem de bater na mesma parede. Ela vem DEPOIS do UPSERT
 * de propósito — a linha já está travada e o `RETURNING` já disse o número que
 * ficaria, então não existe janela entre conferir e gravar. Quem desfaz é o
 * `ROLLBACK` da transação, que é o que a borda faz com toda resposta 4xx.
 *
 * **A exceção é DECLARADA e não herdada:** `permitirNegativo` existe porque a
 * separação de venda tem de sair com o saldo no vermelho, e a rotina da loja não
 * é defeito (ver o campo). Ela é opt-in de propósito — origem nova que se cale
 * sobre isso cai na regra normal, que é a que protege. Deixar o padrão aberto
 * faria o próximo caminho até o kardex herdar em SILÊNCIO a permissão que só a
 * expedição precisa.
 */
export async function lancarMovimento(
  banco: BancoTipado,
  pedido: PedidoDeLancamento,
): Promise<LinhaDeMovimento> {
  const delta = String(pedido.delta)

  await banco
    .insert(esquema.product_tenant)
    .values({ tenant_id: pedido.empresa, variant_id: pedido.varianteId })
    .onConflictDoNothing()

  const saldoDoLocal = await banco
    .insert(esquema.stock_balances)
    .values({
      tenant_id: pedido.empresa,
      location_id: pedido.localId,
      variant_id: pedido.varianteId,
      qty: delta,
    })
    .onConflictDoUpdate({
      target: [
        esquema.stock_balances.tenant_id,
        esquema.stock_balances.location_id,
        esquema.stock_balances.variant_id,
      ],
      set: {
        qty: sql`${esquema.stock_balances.qty} + ${delta}::numeric`,
        updated_at: sql`now()`,
      },
    })
    .returning({ qty: esquema.stock_balances.qty })

  if (!pedido.permitirNegativo && Number(saldoDoLocal[0]?.qty ?? 0) < 0) {
    throw conflito('O movimento deixaria o saldo do depósito negativo.')
  }

  await banco
    .update(esquema.product_tenant)
    .set({
      stock_qty: sql`${esquema.product_tenant.stock_qty} + ${delta}::numeric`,
      updated_at: sql`now()`,
    })
    .where(eq(esquema.product_tenant.variant_id, pedido.varianteId))

  const movimento = await banco
    .insert(esquema.stock_movements)
    .values({
      tenant_id: pedido.empresa,
      variant_id: pedido.varianteId,
      location_id: pedido.localId,
      delta,
      balance_after: saldoDoLocal[0]?.qty as string,
      reason: pedido.motivo,
      employee_id: pedido.funcionarioId,
      ...colunasDaOrigem(pedido.origem),
    })
    .returning({
      id: esquema.stock_movements.id,
      variant_id: esquema.stock_movements.variant_id,
      location_id: esquema.stock_movements.location_id,
      delta: esquema.stock_movements.delta,
      balance_after: esquema.stock_movements.balance_after,
      reason: esquema.stock_movements.reason,
      occurred_at: esquema.stock_movements.occurred_at,
      employee_id: esquema.stock_movements.employee_id,
    })

  return gravado(movimento[0])
}

/**
 * O `RETURNING` de um INSERT de uma linha só. Vazio aqui não é "nada a fazer": é
 * a política tendo recusado a gravação, e seguir daqui devolveria sucesso sobre
 * uma linha que não existe.
 */
function gravado(linha: LinhaDeMovimento | undefined): LinhaDeMovimento {
  if (linha === undefined) throw new Error('INSERT do movimento não devolveu linha')
  return linha
}
