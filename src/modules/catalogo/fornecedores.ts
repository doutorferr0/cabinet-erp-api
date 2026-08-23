/**
 * A grade multi-fornecedor do produto — de QUEM se compra cada peça.
 *
 * ## Por que a regra mora aqui e não num handler
 *
 * Não há caminho no contrato. `ProductDto` tem 17 campos e nenhum deles é
 * fornecedor; `suppliers[]` é proposta da FASE A do G11 (issue #117), que espera
 * a faixa de contrato do web. Regra dentro de um handler inexistente não seria
 * exercitável, e a alternativa — esperar a fila para só então escrever a regra —
 * é o que mantém o trilho parado.
 *
 * É o mesmo caminho da `#101` (serviços) e da `#121` (recebimento): a migração e
 * a regra entram por baixo, exercitadas contra Postgres de verdade, e o handler é
 * um `export` a mais no mapa de `servidor.ts` no dia em que o caminho existir.
 *
 * **A consequência que esse caminho tem, e que não é esquecimento:** nada aqui
 * grava `audit_log`. O rastro sai da borda, no `onSend` da transação do request
 * (`src/core/auditoria/registro.ts`), e a linha em `ENTIDADES` só nasce com o
 * caminho HTTP. Todo módulo que entra por baixo herda esse buraco, e ele se fecha
 * quando a rota chegar — não antes, e não escrevendo à mão daqui, que
 * `tests/arquitetura.test.ts` proíbe.
 *
 * ## O que esta grade alimenta
 *
 * `quote_items` e `order_items` carimbam `supplier_id`/`supplier_name`/
 * `supplier_code`/`supplier_description` na linha desde a `0007`/`0016`, e o
 * servidor já os emite. O que faltava era a FONTE: sem produto × fornecedor, os
 * dois últimos ou são digitados a cada linha ou ficam vazios. `padraoDoProduto`
 * é o que o documento consulta para carimbar sem perguntar.
 *
 * O carimbo continua sendo VALOR na linha do documento. Trocar o código no
 * fornecedor não pode reescrever o pedido do ano passado.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos, type ErroDeCampo, naoEncontrado } from '../../core/http/problema.ts'

/** Uma linha da grade, na forma em que a tela a edita. */
export type EntradaDeFornecedor = {
  supplierId?: string | null
  supplierCode?: string | null
  supplierDescription?: string | null
  isDefault?: boolean | null
  active?: boolean | null
}

/** Uma linha da grade, como ela sai do banco — já com o nome do parceiro. */
export type FornecedorDoProduto = {
  id: string
  supplierId: string
  supplierName: string
  supplierCode: string | null
  supplierDescription: string | null
  isDefault: boolean
  active: boolean
}

/** O que o documento precisa saber para carimbar a linha. */
export type CarimboDeFornecedor = {
  supplierId: string
  supplierName: string
  supplierCode: string | null
  supplierDescription: string | null
}

/**
 * A grade do produto, na ordem em que a tela mostra: o padrão primeiro, o resto
 * por nome. Ordenar por nome sozinho faria o padrão pular de lugar quando o
 * fornecedor mudasse de razão social — e o padrão é a linha que se procura.
 */
export async function listarDoProduto(
  cliente: PoolClient,
  productId: string,
): Promise<FornecedorDoProduto[]> {
  const { rows } = await cliente.query<FornecedorDoProduto>(
    `SELECT ps.id,
            ps.supplier_id          AS "supplierId",
            pa.legal_name           AS "supplierName",
            ps.supplier_code        AS "supplierCode",
            ps.supplier_description AS "supplierDescription",
            ps.is_default           AS "isDefault",
            ps.active
       FROM product_suppliers ps
       JOIN partners pa ON pa.id = ps.supplier_id
      WHERE ps.product_id = $1
      ORDER BY ps.is_default DESC, pa.legal_name`,
    [productId],
  )
  return rows
}

/**
 * O fornecedor que o documento carimba sem perguntar.
 *
 * **Só o ATIVO conta.** Um fornecedor desativado que continue marcado como padrão
 * carimbaria o documento novo com quem não se compra mais — e a desativação é
 * justamente o gesto de parar de comprar dele. Sem padrão ativo a resposta é
 * `null`, e quem digita escolhe: é melhor perguntar do que carimbar errado.
 */
export async function padraoDoProduto(
  cliente: PoolClient,
  productId: string,
): Promise<CarimboDeFornecedor | null> {
  const { rows } = await cliente.query<CarimboDeFornecedor>(
    `SELECT ps.supplier_id          AS "supplierId",
            pa.legal_name           AS "supplierName",
            ps.supplier_code        AS "supplierCode",
            ps.supplier_description AS "supplierDescription"
       FROM product_suppliers ps
       JOIN partners pa ON pa.id = ps.supplier_id
      WHERE ps.product_id = $1 AND ps.is_default AND ps.active
      LIMIT 1`,
    [productId],
  )
  return rows[0] ?? null
}

/**
 * SUBSTITUI a grade inteira do produto — a semântica de PUT do contrato.
 *
 * Substituir e não mesclar: a tela edita a grade como um todo, e mesclar faria a
 * linha que o operador APAGOU sobreviver calada, porque "não veio no corpo" é
 * indistinguível de "não mudou" quando não há id no envio.
 *
 * As quatro recusas, todas ANTES de qualquer escrita:
 *
 * 1. `supplierId` ausente — linha de grade sem fornecedor não é nada;
 * 2. o parceiro não existe, OU existe e **não tem `is_supplier`** — vender para
 *    ele não o torna fornecedor, e deixar passar faria a lista de "quem me
 *    fornece" encher de cliente;
 * 3. o mesmo fornecedor duas vezes — o banco recusaria no COMMIT, com uma
 *    mensagem que fala de índice; aqui a recusa diz a linha e o campo;
 * 4. mais de um padrão — idem, e este é o que a tela erra sozinha ao marcar o
 *    novo sem desmarcar o antigo.
 *
 * O índice único parcial `uq_product_suppliers_padrao` continua sendo a
 * autoridade: esta função recusa o corpo malformado, ele recusa a CORRIDA entre
 * dois operadores na mesma janela. Um não substitui o outro.
 */
export async function definirDoProduto(
  cliente: PoolClient,
  productId: string,
  entradas: readonly EntradaDeFornecedor[],
): Promise<FornecedorDoProduto[]> {
  const { rowCount } = await cliente.query('SELECT 1 FROM products WHERE id = $1', [productId])
  if (rowCount === 0) throw naoEncontrado('Produto não encontrado.')

  const erros: ErroDeCampo[] = []
  const vistos = new Set<string>()
  let padroes = 0

  for (const [i, entrada] of entradas.entries()) {
    const fornecedor = (entrada.supplierId ?? '').trim()
    if (!fornecedor) {
      erros.push({ path: `suppliers[${i}].supplierId`, message: 'Informe o fornecedor.' })
      continue
    }
    if (vistos.has(fornecedor)) {
      erros.push({
        path: `suppliers[${i}].supplierId`,
        message: 'Este fornecedor já está na grade deste produto.',
      })
      continue
    }
    vistos.add(fornecedor)
    if (entrada.isDefault === true) padroes += 1
  }

  if (padroes > 1) {
    erros.push({
      path: 'suppliers',
      message: 'Só um fornecedor pode ser o padrão do produto.',
    })
  }

  // A conferência de existência e de papel é UMA consulta para a grade inteira,
  // não uma por linha: N linhas dariam N idas ao banco para dizer a mesma coisa.
  if (vistos.size > 0) {
    const { rows } = await cliente.query<{ id: string; is_supplier: boolean }>(
      'SELECT id, is_supplier FROM partners WHERE id = ANY($1::uuid[])',
      [[...vistos]],
    )
    const porId = new Map(rows.map((r) => [r.id, r.is_supplier]))
    for (const [i, entrada] of entradas.entries()) {
      const fornecedor = (entrada.supplierId ?? '').trim()
      if (!fornecedor || !vistos.has(fornecedor)) continue
      const ehFornecedor = porId.get(fornecedor)
      if (ehFornecedor === undefined) {
        erros.push({ path: `suppliers[${i}].supplierId`, message: 'Fornecedor não encontrado.' })
      } else if (!ehFornecedor) {
        erros.push({
          path: `suppliers[${i}].supplierId`,
          message: 'Este cadastro não é um fornecedor.',
        })
      }
    }
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  await cliente.query('DELETE FROM product_suppliers WHERE product_id = $1', [productId])

  for (const entrada of entradas) {
    await cliente.query(
      `INSERT INTO product_suppliers
         (product_id, supplier_id, supplier_code, supplier_description, is_default, active)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        productId,
        (entrada.supplierId ?? '').trim(),
        textoOuNulo(entrada.supplierCode),
        textoOuNulo(entrada.supplierDescription),
        entrada.isDefault === true,
        entrada.active !== false,
      ],
    )
  }

  return listarDoProduto(cliente, productId)
}

/**
 * Texto vazio vira NULO na gravação.
 *
 * O input de tela devolve `''` quando o operador apaga o conteúdo, e gravar `''`
 * criaria dois jeitos de dizer "não tem código no fornecedor" — um que o
 * `IS NULL` acha e outro que não.
 */
function textoOuNulo(valor: string | null | undefined): string | null {
  const limpo = (valor ?? '').trim()
  return limpo === '' ? null : limpo
}
