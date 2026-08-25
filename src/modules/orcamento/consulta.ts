/**
 * O SQL de leitura do orçamento.
 *
 * Nenhuma consulta aqui escreve `WHERE tenant_id`: as três tabelas do documento
 * estão sob `FORCE ROW LEVEL SECURITY`, e quem recorta é a política, sobre a
 * empresa que a borda declarou na transação deste request.
 *
 * **Datas saem como `::text`.** O contrato declara `format: date` — dia sem hora
 * —, e o driver devolveria `Date`, que o serializador transformaria em
 * `2026-08-18T00:00:00.000Z`. Um documento emitido dia 18 apareceria como 17 para
 * quem lê em fuso negativo, e o PDF sairia com a data errada.
 *
 * **`number`, `total_cents` e `unit_price_cents` são `bigint`** e chegam do `pg`
 * em string. `number` fica string, que é o que o contrato pede (identificador que
 * se lê e se digita, não quantidade que se soma); os de dinheiro viram `Number`,
 * que é o que ele declara.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'
import type { CarimboDoDocumento } from '../pagamento/documento.ts'

/**
 * A whitelist que o contrato PUBLICA, palavra por palavra: "`sortBy` aceita
 * `number`, `issuedAt`, `expiresAt`, `customerName` e `projectName`; fora da
 * lista é 400".
 *
 * `status` e `totalCents` ficam de fora porque o contrato não os cita — publicar
 * aqui o que ele não declara faria a tela oferecer uma ordenação que o cliente
 * gerado não sabe pedir, e que ninguém testa do outro lado.
 */
export const CAMPOS: MapaDeCampos = {
  number: { coluna: 'q.number', variante: 'number' },
  issuedAt: { coluna: 'q.issued_at', variante: 'date' },
  expiresAt: { coluna: 'q.expires_at', variante: 'date' },
  customerName: { coluna: 'q.customer_name', variante: 'text' },
  projectName: { coluna: 'q.project_name', variante: 'text' },
  // A OBRA pelo NOME (`0055`). Ordena pelo nome resolvido e não pelo
  // `project_name` digitado: são dois dados, e ordenar pelo texto livre
  // embaralha documentos da mesma obra.
  workName: { coluna: 'obra.description', variante: 'text' },
}

/**
 * O `filters` do orçamento — a whitelist do `sortBy` MAIS `workId`.
 *
 * As duas perguntas divergem, e o contrato as separa: ordenar por uuid não põe
 * nada em ordem para quem lê, mas `workId` é COMO a tela pergunta "os documentos
 * desta obra".
 */
const FILTRAVEIS: MapaDeCampos = {
  ...CAMPOS,
  workId: { coluna: 'q.work_id', variante: 'uuid' },
}

/**
 * Onde o `q` procura: o número, o cliente, o nome do projeto e a OBRA — o que o
 * operador decorou.
 *
 * A obra entrou aqui depois das outras três, e a linha mede uma dívida que o
 * comentário escondia: ele já prometia "o número, o cliente e a obra" quando
 * `work_id` não existia em migração nenhuma, e `project_name` — texto livre do
 * documento — fazia as vezes dela. São coisas diferentes: o projeto é como ESTE
 * documento se chama, a obra é o lugar onde o móvel vai ser instalado, e o mesmo
 * endereço costuma ter vários documentos.
 *
 * Custo zero de plano: `obra` já está no `DE` desta consulta, servindo
 * `sortBy=workName`. O `q` só não olhava para ela.
 */
const BUSCA_EM = ['q.number', 'q.customer_name', 'q.project_name', 'obra.description'] as const

const COLUNAS_DA_GRADE = `q.id, q.number, q.series,
       q.issued_at::text  AS issued_at,
       q.expires_at::text AS expires_at,
       q.customer_id, q.customer_name, q.project_name,
       q.work_id, obra.description AS work_name,
       q.status, q.revision, q.revision_of_id, q.total_cents`

const COLUNAS_DO_DOCUMENTO = `${COLUNAS_DA_GRADE},
       q.folder_number, q.closed_at::text AS closed_at,
       q.cancelled_at, q.cancel_reason_id, motivo.name AS cancel_reason_name, q.cancel_note,
       anterior.number AS revision_of_number,
       q.salesperson_id, pessoa.name AS salesperson_name,
       q.professional_id, prof.legal_name AS professional_name,
       q.discount_mode, q.discount_percent,
       q.payment_term_id, cond.name AS payment_term_name,
       q.policy_min_total_to_install_cents, q.policy_min_installment_cents,
       q.policy_max_installments`

// O nome da condição sai por JOIN, e não de coluna carimbada: o contrato o
// descreve como o par `id`+`name` de `customerName`/`salespersonName`, que são
// resolvidos. O que É carimbado é o PLANO e a POLÍTICA — o nome é rótulo, e
// renomear a condição não muda o que o documento cobra nem quando.
const DE = `FROM quotes q
       LEFT JOIN works           obra     ON obra.tenant_id = q.tenant_id AND obra.id = q.work_id
       LEFT JOIN employees       pessoa   ON pessoa.id   = q.salesperson_id
       LEFT JOIN partners        prof     ON prof.id     = q.professional_id
       LEFT JOIN catalog_lookups motivo   ON motivo.id   = q.cancel_reason_id
       -- A revisão anterior é do MESMO documento e da MESMA empresa: junta pela
       -- chave composta, como a FK da 0060 a declara.
       LEFT JOIN quotes          anterior ON anterior.tenant_id = q.tenant_id
                                         AND anterior.id = q.revision_of_id
       LEFT JOIN payment_terms   cond     ON cond.id     = q.payment_term_id`

export type LinhaDaGrade = {
  id: string
  number: string
  series: string | null
  issued_at: string | null
  expires_at: string | null
  customer_id: string
  customer_name: string
  project_name: string | null
  work_id: string | null
  work_name: string | null
  status: string
  revision: number
  revision_of_id: string | null
  total_cents: string
}

export type LinhaDoDocumento = LinhaDaGrade &
  CarimboDoDocumento & {
    folder_number: string | null
    closed_at: string | null
    cancelled_at: Date | null
    cancel_reason_id: string | null
    cancel_reason_name: string | null
    cancel_note: string | null
    revision_of_number: string | null
    salesperson_id: string | null
    salesperson_name: string | null
    professional_id: string | null
    professional_name: string | null
    discount_mode: string
    discount_percent: number
  }

export type LinhaDeAmbiente = { code: string; name: string; sort_order: number }

export type LinhaDeItem = {
  line_number: number
  environment_code: string | null
  variant_id: string | null
  description: string
  finish: string | null
  size: string | null
  quantity: string
  unit: string | null
  unit_price_cents: string
  discount_percent: number
  supplier_id: string | null
  supplier_name: string | null
  supplier_code: string | null
  supplier_description: string | null
  product_group: string | null
  product_group_id: string | null
  piece_type: string | null
  total_cents: string
  /** Nulo em toda linha gravada antes da `0082`, e em quem não tem fórmula. */
  calculated_unit_price_cents: string | null
}

/**
 * O recorte do pedido, SEPARADO da consulta de propósito.
 *
 * O handler o calcula antes de olhar se há conexão: `sortBy` inválido é 400 mesmo
 * sem empresa ativa, senão o mesmo pedido errado responderia 400 para quem tem
 * empresa e 200 vazio para quem não tem — e a tela concluiria que a ordenação
 * existe.
 */
export function recorteDaListagem(pedido: PedidoDeLista): Recorte {
  // `workId` recorta os documentos de uma obra, mas fica fora do `sortBy`:
  // ordenar uuid não produz uma ordem legível para a tela.
  return recortar(pedido, {
    campos: CAMPOS,
    filtraveis: FILTRAVEIS,
    buscaEm: BUSCA_EM,
    ordemPadrao: 'number',
  })
}

export async function listar(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaGrade[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaGrade & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS_DA_GRADE}
       ${DE}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/** `null` = não existe NESTA empresa. Documento de outra empresa não é visível. */
export async function porId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDoDocumento | undefined> {
  const { rows } = await cliente.query<LinhaDoDocumento>(
    `SELECT ${COLUNAS_DO_DOCUMENTO} ${DE} WHERE q.id = $1`,
    [id],
  )
  return rows[0]
}

/** Só o estado, para decidir 404 × 409 sem carregar o documento inteiro. */
export async function situacaoDe(
  cliente: PoolClient,
  id: string,
): Promise<{ status: string } | undefined> {
  const { rows } = await cliente.query<{ status: string }>(
    'SELECT status FROM quotes WHERE id = $1',
    [id],
  )
  return rows[0]
}

export async function ambientesDe(
  cliente: PoolClient,
  quoteId: string,
): Promise<LinhaDeAmbiente[]> {
  // `sort_order` primeiro e `name` para desempatar: sem ordem explícita o
  // Postgres devolve na ordem física, e os ambientes trocariam de lugar entre
  // dois `GET` do mesmo documento — no PDF que vai para o cliente.
  const { rows } = await cliente.query<LinhaDeAmbiente>(
    `SELECT code, name, sort_order FROM quote_environments
      WHERE quote_id = $1 ORDER BY sort_order, name`,
    [quoteId],
  )
  return rows
}

export async function itensDe(cliente: PoolClient, quoteId: string): Promise<LinhaDeItem[]> {
  const { rows } = await cliente.query<LinhaDeItem>(
    `SELECT line_number, environment_code, variant_id, description, finish, size,
            quantity, unit, unit_price_cents, discount_percent,
            supplier_id, supplier_name, supplier_code, supplier_description,
            product_group, product_group_id, piece_type, total_cents,
            calculated_unit_price_cents
       FROM quote_items
      WHERE quote_id = $1 ORDER BY line_number`,
    [quoteId],
  )
  return rows
}
