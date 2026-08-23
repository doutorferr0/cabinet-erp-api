/**
 * A transferência entre DEPÓSITOS da mesma empresa (`0042`).
 *
 * Um documento, N linhas, e **dois movimentos de kardex por linha**: a saída da
 * origem e a entrada no destino, na MESMA transação do request. É o "par
 * atômico" — não há instante em que a peça não esteja em lugar nenhum, e não há
 * caminho em que metade tenha acontecido.
 *
 * **Por que o documento existe.** Não é enfeite de tela: o CHECK
 * `ck_stock_movements_origem_completa` da `0035` diz `(source_type = 'manual') =
 * (source_id IS NULL)`. Movimento que se declara `transfer` TEM de apontar um
 * documento — sem esta tabela, os dois movimentos seriam `manual` e a única
 * coisa que os ligaria seria o `reason`, que é texto livre digitado por gente.
 * Um estorno que casa texto livre é um estorno que erra a linha.
 *
 * **Nada aqui escreve saldo.** As duas pontas passam por `lancarMovimento`, que
 * é a única escrita de estoque do repositório — ver `lancamento.ts` para por que
 * isso é estrutural. Em particular, a recusa de saldo negativo do DEPÓSITO vale
 * para a saída sem que este arquivo saiba dela: quem transfere mais do que tem
 * no galpão de origem recebe 409 e o `ROLLBACK` da borda desfaz o documento
 * junto, incluindo as linhas já lançadas.
 *
 * **A ORDEM é saída-depois-entrada, e ela importa.** Lançar a entrada primeiro
 * faria o destino ganhar peça antes de a origem provar que a tinha; sob a mesma
 * transação o resultado final é idêntico, mas o kardex guardaria os dois
 * movimentos em ordem invertida e a leitura do histórico contaria a história ao
 * contrário. `occurred_at` é `now()` nos dois, que dentro de uma transação é o
 * MESMO instante — logo o que ordena é a inserção, não o relógio.
 *
 * **Entre EMPRESAS não passa por aqui, e não é falta de generalizar.** Gravar em
 * duas empresas exige redeclarar o GUC dentro de uma transação de ESCRITA, o que
 * hoje não existe (`emCadaEmpresa` é `BEGIN READ ONLY`), e exige uma segunda
 * autorização que a borda não fez. As formas possíveis e o preço de cada uma
 * estão na issue #115, §2 — decisão do user ANTES da migração.
 */

import { eq, or } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'
import { type LinhaDeMovimento, lancarMovimento } from './lancamento.ts'

export type LinhaDaTransferencia = {
  readonly variantId: string
  /** `numeric(18,3)` como texto — ver a nota de precisão em `Lancamento`. */
  readonly quantity: string
}

export type PedidoDeTransferencia = {
  readonly empresa: string
  readonly origemId: string
  readonly destinoId: string
  readonly reason: string
  readonly employeeId: string | null
  readonly linhas: readonly LinhaDaTransferencia[]
}

export type TransferenciaGravada = {
  readonly id: string
  readonly number: string
  /** Na ordem em que foram lançados: saída[0], entrada[0], saída[1], … */
  readonly movimentos: readonly LinhaDeMovimento[]
}

export async function transferir(
  banco: BancoTipado,
  pedido: PedidoDeTransferencia,
): Promise<TransferenciaGravada> {
  const { empresa, origemId, destinoId, linhas } = pedido

  // Documento sem linha nenhuma passaria por todo o caminho, gravaria cabeçalho
  // e não moveria nada — um registro de transferência que não transferiu. O
  // banco não pega isso (não há como um CHECK contar linhas de outra tabela),
  // então é aqui ou em lugar nenhum.
  if (linhas.length === 0) {
    throw conflito('Transferência sem itens não move nada.')
  }
  // O CHECK `ck_stock_transfers_locais_distintos` também recusa, e é a garantia
  // que vale para quem escrever por fora daqui. A recusa antecipada existe para
  // a mensagem: a do banco chegaria como 500 de constraint violada.
  if (origemId === destinoId) {
    throw conflito('Origem e destino são o mesmo depósito.')
  }

  await exigirDepositoUtilizavel(banco, origemId, 'origem')
  await exigirDepositoUtilizavel(banco, destinoId, 'destino')

  const cabecalho = await banco
    .insert(esquema.stock_transfers)
    .values({
      tenant_id: empresa,
      origin_location_id: origemId,
      destination_location_id: destinoId,
      reason: pedido.reason,
      employee_id: pedido.employeeId,
    })
    .returning({
      id: esquema.stock_transfers.id,
      number: esquema.stock_transfers.number,
    })

  const documento = cabecalho[0]
  if (documento === undefined) {
    throw new Error('transferência: INSERT não devolveu o cabeçalho gravado.')
  }

  await banco.insert(esquema.stock_transfer_items).values(
    linhas.map((linha, indice) => ({
      tenant_id: empresa,
      transfer_id: documento.id,
      line_number: indice + 1,
      variant_id: linha.variantId,
      quantity: linha.quantity,
    })),
  )

  const origem = { tipo: 'transfer', documento: documento.id } as const
  const movimentos: LinhaDeMovimento[] = []
  for (const linha of linhas) {
    // `-${quantity}` e não `Number(...) * -1`: a quantidade é `numeric(18,3)` e
    // atravessa como texto exato. Passar por `number` para trocar o sinal é
    // trocar precisão por conveniência num número que precisa fechar.
    movimentos.push(
      await lancarMovimento(banco, {
        empresa,
        varianteId: linha.variantId,
        localId: origemId,
        delta: `-${linha.quantity}`,
        motivo: pedido.reason,
        funcionarioId: pedido.employeeId,
        origem,
      }),
    )
    movimentos.push(
      await lancarMovimento(banco, {
        empresa,
        varianteId: linha.variantId,
        localId: destinoId,
        delta: linha.quantity,
        motivo: pedido.reason,
        funcionarioId: pedido.employeeId,
        origem,
      }),
    )
  }

  return { id: documento.id, number: String(documento.number), movimentos }
}

/**
 * As duas recusas do depósito, com a mesma semântica da rota do kardex: **404
 * para depósito que a empresa não tem** — "não existe" e "existe, mas não é seu"
 * são a mesma resposta de propósito, porque distinguir contaria o galpão da
 * vizinha — e **409 para depósito inativo**, que é cadastro fora de uso e não
 * engano de digitação.
 *
 * Quem recorta por empresa é a política, não um `WHERE tenant_id` daqui.
 */
async function exigirDepositoUtilizavel(
  banco: BancoTipado,
  id: string,
  lado: 'origem' | 'destino',
): Promise<void> {
  const linhas = await banco
    .select({ active: esquema.stock_locations.active })
    .from(esquema.stock_locations)
    .where(eq(esquema.stock_locations.id, id))
    .limit(1)

  const deposito = linhas[0]
  if (deposito === undefined) {
    throw naoEncontrado(`Depósito de ${lado} não encontrado.`)
  }
  if (!deposito.active) {
    throw conflito(`Depósito de ${lado} está inativo.`)
  }
}

/**
 * As linhas de uma transferência, para a leitura do documento.
 *
 * Existe separado da escrita porque a escrita nunca lê: ela devolve o que
 * gravou. Ler aqui de volta seria uma segunda consulta que pode divergir.
 */
export async function linhasDaTransferencia(
  banco: BancoTipado,
  transferId: string,
): Promise<Array<{ line_number: number; variant_id: string; quantity: string }>> {
  return await banco
    .select({
      line_number: esquema.stock_transfer_items.line_number,
      variant_id: esquema.stock_transfer_items.variant_id,
      quantity: esquema.stock_transfer_items.quantity,
    })
    .from(esquema.stock_transfer_items)
    .where(eq(esquema.stock_transfer_items.transfer_id, transferId))
    .orderBy(esquema.stock_transfer_items.line_number)
}

/**
 * As transferências que tocaram um depósito — de saída OU de entrada.
 *
 * Os dois índices da `0042` (`ix_stock_transfers_origem` e `..._destino`)
 * existem para esta pergunta, e é por isso que ela é um `OR` de duas colunas e
 * não uma coluna "local" com um tipo ao lado: a mesma linha É as duas coisas,
 * uma para cada galpão que a lê.
 */
export async function transferenciasDoDeposito(
  banco: BancoTipado,
  locationId: string,
): Promise<Array<{ id: string; number: string }>> {
  // O `OR` vai para o BANCO, e não para um `.filter()` depois: recortar em
  // memória traria a tabela inteira da empresa para descartar quase tudo, e os
  // dois índices que a `0042` cria para esta pergunta nunca seriam usados. O
  // defeito dessa versão não aparece em teste — aparece no galpão com histórico.
  const linhas = await banco
    .select({
      id: esquema.stock_transfers.id,
      number: esquema.stock_transfers.number,
    })
    .from(esquema.stock_transfers)
    .where(
      or(
        eq(esquema.stock_transfers.origin_location_id, locationId),
        eq(esquema.stock_transfers.destination_location_id, locationId),
      ),
    )
    .orderBy(esquema.stock_transfers.occurred_at)

  return linhas.map((l) => ({ id: l.id, number: String(l.number) }))
}
