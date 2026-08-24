/**
 * De onde saem os fatores da conta — a ponte entre o banco e `./calculo.ts`.
 *
 * `calculo.ts` não sabe o que é uma tabela; este arquivo não sabe multiplicar. A
 * separação é o que deixa o teste de ouro (api#114, DoD) conferir a fórmula
 * contra valor conhecido sem subir Postgres, e o que deixa esta busca ser trocada
 * por uma consulta mais rápida sem tocar na aritmética.
 *
 * ## As três pontas que a conta precisa juntar
 *
 *   `variant_table_prices`  o preço de LISTA daquele fornecedor para a variante
 *   `cost_profiles`         as deduções da compra — cascata e créditos (web#335)
 *   `price_indexes`         o multiplicador de venda
 *
 * O índice é UM por fornecedor e aponta para UM perfil; a tabela é por
 * (variante × fornecedor). Quem escolhe o fornecedor é a linha do documento, ou
 * o `is_default` de `product_suppliers` (0052).
 *
 * ## Quem chama isto
 *
 * O orçamento, ao inserir item (`src/modules/orcamento/rotas.ts`). É por isso que
 * a função é EXPORTADA daqui em vez de morar lá: o repreçamento em massa
 * ("Atualizar Valores" do legado, trilho P11/G10) precisa da MESMA resolução, e
 * duas cópias divergiriam no dia em que uma passasse a exigir índice ativo e a
 * outra não — com o sintoma aparecendo como preço diferente entre incluir a peça
 * e repreçar o documento.
 *
 * ## Duas consultas, e não uma por item
 *
 * Um orçamento de trinta linhas não pode custar sessenta idas ao banco. As duas
 * consultas levam a lista inteira de variantes e o cruzamento acontece em
 * memória — o que também é o que permite que o item traga `supplierId` próprio
 * sem virar uma consulta a mais.
 *
 * **Nenhuma delas escreve `WHERE tenant_id`.** Quem recorta é a política sobre a
 * empresa que a borda declarou na transação — é a regra do repositório, e
 * repeti-la aqui daria a impressão de que o recorte é deste arquivo.
 */

import type { PoolClient } from 'pg'
import { type FatoresDePreco, precoDeVenda } from './calculo.ts'

/** O que o chamador tem em mãos quando pede um preço. */
export type PedidoDePreco = {
  /**
   * Opcional, e não só nulável: o chamador é a linha do documento, onde o campo
   * pode simplesmente não vir. Exigir a chave presente obrigaria o orçamento a
   * normalizar o corpo antes de pedir preço — trabalho que existiria só para
   * satisfazer este tipo.
   */
  variantId?: string | null
  /**
   * O fornecedor da LINHA, quando o documento já escolheu um.
   *
   * Ausente, vale o `is_default` de `product_suppliers` (0052) — que é
   * exatamente para isso que a coluna existe. **A escolha da linha VENCE o
   * padrão:** quem trocou o fornecedor no item está dizendo de quem se compra
   * aquela peça, e precificar pelo padrão devolveria o preço de outro
   * fornecedor com cara de preço daquele.
   */
  supplierId?: string | null
}

type LinhaDeFatores = {
  variant_id: string
  supplier_id: string
  table_price_cents: string | number
  index_value: number
  discount1_percent: number
  discount2_percent: number
  discount3_percent: number
  discount4_percent: number
  icms_credit_percent: number
  pis_credit_percent: number
  cofins_credit_percent: number
}

/**
 * O preço calculado de cada pedido, na MESMA ordem — `null` onde a fórmula não
 * tem o que multiplicar.
 *
 * `null` e não zero, e a diferença é a que o contrato declara em
 * `calculatedUnitPriceCents`: zero faria a tela desenhar "sugerido R$ 0,00" e
 * sugerir que a peça é de graça. São cinco os caminhos até o nulo, e nenhum
 * deles é erro do cliente:
 *
 * 1. linha livre, sem `variantId` (texto, observação, serviço descrito à mão);
 * 2. variante sem tabela daquele fornecedor;
 * 3. fornecedor sem índice cadastrado na empresa;
 * 4. índice existente, porém INATIVO — o desligamento deliberado;
 * 5. índice apontando para um perfil de custo que foi desativado.
 *
 * Recusar em voz alta seria o desenho errado: o operador está incluindo uma peça,
 * não pedindo um preço, e um 400 aqui impediria de gravar o orçamento inteiro por
 * causa de um cadastro que falta.
 */
export async function precificar(
  cliente: PoolClient,
  pedidos: readonly PedidoDePreco[],
): Promise<Array<number | null>> {
  const variantes = [...new Set(pedidos.map((p) => p.variantId).filter((v): v is string => !!v))]
  if (variantes.length === 0) return pedidos.map(() => null)

  const padrao = await fornecedoresPadrao(cliente, variantes)
  const fatores = await fatoresDasVariantes(cliente, variantes)

  return pedidos.map((pedido) => {
    if (!pedido.variantId) return null
    // A escolha da linha vence o padrão — ver `PedidoDePreco.supplierId`.
    const fornecedor = pedido.supplierId ?? padrao.get(pedido.variantId)
    if (fornecedor === undefined || fornecedor === null) return null

    const linha = fatores.get(chave(pedido.variantId, fornecedor))
    if (linha === undefined) return null

    return precoDeVenda(paraFatores(linha))
  })
}

/**
 * O fornecedor padrão de cada variante — `is_default` de `product_suppliers`.
 *
 * A junção passa pelo PRODUTO porque é lá que o multi-fornecedor mora: a `0052`
 * pendura o fornecedor no produto, e a variante (acabamento × tamanho) não muda
 * de quem se compra. O que muda por variante é o PREÇO, e é isso que
 * `variant_table_prices` guarda.
 *
 * `active` entra na condição: fornecedor desativado no produto não precifica.
 * A única `uq_product_suppliers_padrao` garante no BANCO que há no máximo um
 * padrão por produto, então esta consulta não precisa desempatar.
 */
async function fornecedoresPadrao(
  cliente: PoolClient,
  variantes: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await cliente.query<{ variant_id: string; supplier_id: string }>(
    `SELECT v.id AS variant_id, ps.supplier_id
       FROM product_variants v
       JOIN product_suppliers ps
         ON ps.product_id = v.product_id AND ps.is_default AND ps.active
      WHERE v.id = ANY($1::uuid[])`,
    [variantes],
  )
  return new Map(rows.map((r) => [r.variant_id, r.supplier_id]))
}

/**
 * Tabela × índice × perfil, já cruzados, para todos os pares que precificam.
 *
 * **`JOIN` no índice e `LEFT JOIN` no perfil, e a diferença é uma decisão.**
 * Tabela sem índice não precifica — o par que não volta é o `null` do resultado.
 * Já o perfil é OPCIONAL por desenho (`cost_profile_id` nulável): fornecedor sem
 * cascata e sem crédito existe às dezenas no legado, e ali o líquido É o preço de
 * tabela. `COALESCE` a zero cobre esse caso sem exigir um perfil de zeros.
 *
 * **Perfil DESATIVADO não vira "sem deduções": vira sem preço.** É a condição do
 * `WHERE`, e é a escolha conservadora — ignorar as deduções de um perfil desligado
 * INFLARIA o preço em silêncio, que é o pior dos dois erros possíveis. Índice sem
 * perfil nenhum continua precificando; índice que aponta para perfil desligado
 * para, e o operador vê `null` em vez de um número maior sem explicação.
 */
async function fatoresDasVariantes(
  cliente: PoolClient,
  variantes: readonly string[],
): Promise<Map<string, LinhaDeFatores>> {
  const { rows } = await cliente.query<LinhaDeFatores>(
    `SELECT tp.variant_id, tp.supplier_id, tp.table_price_cents,
            pi.index_value,
            COALESCE(cp.discount1_percent, 0)     AS discount1_percent,
            COALESCE(cp.discount2_percent, 0)     AS discount2_percent,
            COALESCE(cp.discount3_percent, 0)     AS discount3_percent,
            COALESCE(cp.discount4_percent, 0)     AS discount4_percent,
            COALESCE(cp.icms_credit_percent, 0)   AS icms_credit_percent,
            COALESCE(cp.pis_credit_percent, 0)    AS pis_credit_percent,
            COALESCE(cp.cofins_credit_percent, 0) AS cofins_credit_percent
       FROM variant_table_prices tp
       JOIN price_indexes pi ON pi.supplier_id = tp.supplier_id AND pi.active
       LEFT JOIN cost_profiles cp ON cp.id = pi.cost_profile_id
      WHERE tp.variant_id = ANY($1::uuid[])
        AND (pi.cost_profile_id IS NULL OR (cp.id IS NOT NULL AND cp.active))`,
    [variantes],
  )
  return new Map(rows.map((r) => [chave(r.variant_id, r.supplier_id), r]))
}

/** `bigint` do `pg` chega como STRING — é o que preserva 64 bits em JS. */
function paraFatores(linha: LinhaDeFatores): FatoresDePreco {
  return {
    tablePriceCents: Number(linha.table_price_cents),
    indexValue: linha.index_value,
    discount1Percent: linha.discount1_percent,
    discount2Percent: linha.discount2_percent,
    discount3Percent: linha.discount3_percent,
    discount4Percent: linha.discount4_percent,
    icmsCreditPercent: linha.icms_credit_percent,
    pisCreditPercent: linha.pis_credit_percent,
    cofinsCreditPercent: linha.cofins_credit_percent,
  }
}

function chave(variante: string, fornecedor: string): string {
  return `${variante} ${fornecedor}`
}
