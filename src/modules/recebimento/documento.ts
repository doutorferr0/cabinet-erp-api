/**
 * O RECEBIMENTO como documento: o que ele é, e como ele é lido inteiro.
 *
 * A tabela é a `0047`. Este arquivo é o vocabulário do lado da aplicação — os
 * três estados, a linha conferida e a leitura que traz cabeçalho e grade juntos,
 * que é como toda decisão sobre o documento precisa vê-lo.
 *
 * **Ainda não existe rota, e a razão MUDOU — conferido em 2026-08-25.** Quando
 * este arquivo nasceu, `GoodsReceipt` não estava no `contracts/openapi-v1.json`
 * e a regra entrou na frente pelo precedente da `0034` (serviço) e da `0031`
 * (permissões fase 1). **Aquilo caducou:** a FASE A do G3 mergeou no
 * `cabinet-erp-web` e o contrato — a cópia daqui inclusive — publica as SEIS
 * operações do recebimento: `GET`/`POST /api/goods-receipts`, `GET`/`PUT
 * /api/goods-receipts/{id}`, `POST .../check` e `POST .../post`.
 *
 * O que falta agora é só o registro: nenhuma dessas chaves está no mapa de
 * manipuladores de `src/core/http/servidor.ts`, e `rotasDeRecebimento` sequer
 * existe. Enquanto isso durar, as seis respondem **501** — que é o combinado, e
 * é o que as separa de um 404. Este módulo é a metade que já está pronta: os
 * três estados, a divergência de linha e o lançamento no estoque.
 *
 * Consequência disso, e vale registrar porque parece esquecimento: **o evento em
 * `audit_log` ainda não é gravável daqui.** O rastro é escrito num ponto único,
 * pela borda, no `onSend` da transação do request (`src/core/auditoria/`), e o
 * que ele grava sai do CAMINHO HTTP — que não existe. Escrever à mão a partir
 * daqui é proibido por `tests/arquitetura.test.ts`, e com razão: rastro fora da
 * transação da borda é rastro fantasma no ROLLBACK. O que falta para o
 * recebimento ser auditado é a linha em `ENTIDADES` apontando o caminho novo
 * para `goods_receipts` — e ela só pode nascer com o caminho.
 */

import { asc, eq } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito } from '../../core/http/problema.ts'

/**
 * Os três estados da `0047`, no vocabulário fechado que o CHECK do banco também
 * fecha. O tipo e a coluna andam juntos: abrir um sem o outro faz o tipo
 * prometer o que a coluna recusa.
 */
export const ESTADOS = ['draft', 'checked', 'posted'] as const
export type EstadoDoRecebimento = (typeof ESTADOS)[number]

export type LinhaConferida = {
  readonly lineNumber: number
  readonly variantId: string
  readonly description: string
  /** `null` = recebimento AVULSO: não havia ordem, logo não há o que divergir. */
  readonly quantityOrdered: number | null
  readonly quantityReceived: number
  readonly divergenceReason: string | null
}

export type Recebimento = {
  readonly id: string
  readonly status: EstadoDoRecebimento
  readonly locationId: string
  readonly supplierId: string
  readonly employeeId: string | null
  readonly itens: readonly LinhaConferida[]
}

/**
 * A DIVERGÊNCIA da linha: recebido menos pedido.
 *
 * Zero quando bateu, negativo quando veio a menos, positivo quando veio a mais —
 * e a mais acontece (fornecedor que arredonda a caixa). `null` no avulso, porque
 * ali não há divergência: há mercadoria e ninguém com quem comparar. Devolver
 * zero para o avulso diria "bateu certinho", que é afirmação sobre uma ordem que
 * não existe.
 */
export function divergencia(linha: LinhaConferida): number | null {
  if (linha.quantityOrdered === null) return null
  return linha.quantityReceived - linha.quantityOrdered
}

/** Divergiu, e por isso precisa de motivo declarado para a conferência fechar. */
export function divergiu(linha: LinhaConferida): boolean {
  const delta = divergencia(linha)
  return delta !== null && delta !== 0
}

/**
 * O documento inteiro — cabeçalho e grade — ou `undefined`.
 *
 * `undefined` aqui é "não existe PARA ESTA EMPRESA", e as duas coisas são a
 * mesma resposta de propósito: quem recorta é a política sobre a empresa
 * declarada na transação, e distinguir "não existe" de "existe, mas é da
 * vizinha" contaria a compra da outra empresa. Nenhuma consulta daqui escreve
 * `WHERE tenant_id` — ver `src/core/tenancy/contexto.ts`.
 *
 * A grade vem ORDENADA por `line_number`, que é a ordem do documento. Ela também
 * é a ordem em que a tela mostra a conferência, e é por isso que ela não pode
 * ser a ordem em que o lançamento pega travas — ver `confirmacao.ts`.
 */
export async function lerRecebimento(
  banco: BancoTipado,
  id: string,
): Promise<Recebimento | undefined> {
  const cabecalhos = await banco
    .select({
      id: esquema.goods_receipts.id,
      status: esquema.goods_receipts.status,
      location_id: esquema.goods_receipts.location_id,
      supplier_id: esquema.goods_receipts.supplier_id,
      employee_id: esquema.goods_receipts.employee_id,
    })
    .from(esquema.goods_receipts)
    .where(eq(esquema.goods_receipts.id, id))
    .limit(1)

  const cabecalho = cabecalhos[0]
  if (cabecalho === undefined) return undefined

  const linhas = await banco
    .select({
      line_number: esquema.goods_receipt_items.line_number,
      variant_id: esquema.goods_receipt_items.variant_id,
      description: esquema.goods_receipt_items.description,
      quantity_ordered: esquema.goods_receipt_items.quantity_ordered,
      quantity_received: esquema.goods_receipt_items.quantity_received,
      divergence_reason: esquema.goods_receipt_items.divergence_reason,
    })
    .from(esquema.goods_receipt_items)
    .where(eq(esquema.goods_receipt_items.receipt_id, id))
    .orderBy(asc(esquema.goods_receipt_items.line_number))

  return {
    id: cabecalho.id,
    status: cabecalho.status as EstadoDoRecebimento,
    locationId: cabecalho.location_id,
    supplierId: cabecalho.supplier_id,
    employeeId: cabecalho.employee_id,
    itens: linhas.map((linha) => ({
      lineNumber: linha.line_number,
      variantId: linha.variant_id,
      description: linha.description,
      // `numeric` chega do `pg` como string. A conversão mora aqui, num lugar
      // só, pelo mesmo motivo de `paraIso` no kardex.
      quantityOrdered: linha.quantity_ordered === null ? null : Number(linha.quantity_ordered),
      quantityReceived: Number(linha.quantity_received),
      divergenceReason: linha.divergence_reason,
    })),
  }
}

/**
 * A trava de escrita do documento: recebimento LANÇADO não muda mais.
 *
 * Isto não está no banco, e a ausência é decisão. Retirar `UPDATE` do GRANT
 * fecharia também o rascunho, que é justamente o que se digita; e uma política
 * de UPDATE com `status <> 'posted'` faria a recusa depender de o GUC estar
 * declarado — que é exatamente a dependência da qual o append-only do kardex NÃO
 * depende (lá é privilégio, e privilégio ausente não se contorna). O que sustenta
 * a garantia aqui é outra coisa: o efeito FÍSICO já saiu para `stock_movements`,
 * que é append-only por privilégio. Editar a nota depois de lançada não desfaz
 * movimento nenhum — e é por isso que a correção de um lançamento é um documento
 * NOVO, não uma edição do velho, como toda migração aplicada é passado.
 */
export function exigirEditavel(recebimento: Recebimento): void {
  if (recebimento.status === 'posted') {
    throw conflito('Recebimento lançado não é editável.')
  }
}
