/**
 * O SQL de leitura do pedido de venda.
 *
 * Nenhuma consulta aqui escreve `WHERE tenant_id`: as três tabelas do documento
 * estão sob `FORCE ROW LEVEL SECURITY`, e quem recorta é a política, sobre a
 * empresa que a borda declarou na transação deste request.
 *
 * **Datas saem como `::text`.** O contrato declara `format: date` — dia sem hora
 * —, e o driver devolveria `Date`, que o serializador transformaria em
 * `2026-08-19T00:00:00.000Z`. Um pedido emitido dia 19 apareceria como 18 para
 * quem lê em fuso negativo.
 *
 * **`number`, `total_cents` e `unit_price_cents` são `bigint`** e chegam do `pg`
 * em string. `number` fica string, que é o que o contrato pede; os de dinheiro
 * viram `Number`, que é o que ele declara.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'
import type { CarimboDoDocumento } from '../pagamento/documento.ts'

/**
 * A whitelist que o contrato PUBLICA, palavra por palavra: "`sortBy` aceita
 * `number`, `issuedAt`, `customerName` e `projectName`; fora da lista é 400".
 *
 * **Um campo a menos que o orçamento**, e é o contrato quem tira: `expiresAt`
 * não existe no pedido — documento de venda não vence. Copiar a whitelist de lá
 * publicaria uma ordenação sobre coluna que esta tabela não tem, e o primeiro
 * clique de cabeçalho viraria erro de SQL.
 */
export const CAMPOS: MapaDeCampos = {
  number: { coluna: 'o.number', variante: 'number' },
  issuedAt: { coluna: 'o.issued_at', variante: 'date' },
  customerName: { coluna: 'o.customer_name', variante: 'text' },
  projectName: { coluna: 'o.project_name', variante: 'text' },
  // A OBRA pelo NOME (`0055`) — ver o gêmeo em `orcamento/consulta.ts`.
  workName: { coluna: 'obra.description', variante: 'text' },
}

/**
 * O `filters` deste recurso — e ele deixou de ser a MESMA constante do `sortBy`.
 *
 * As duas perguntas divergiram com o ciclo de vida (G13): `status` e `type`
 * RECORTAM ("o que ainda está em aberto", "quais demonstrações estão na rua") e
 * não ORDENAM — uma lista em ordem de situação não põe nada em ordem para quem
 * lê, e o contrato publica os dois campos só em `filters`. Servir ordenação por
 * campo que o contrato não publica é o defeito simétrico do que a whitelist
 * existe para impedir: a tela não sabe que ele existe, e ele já entra na
 * consulta.
 *
 * O vocabulário FECHADO de `status` e `type` (`valores`) é o que a listagem já
 * fazia com `status` antes do ciclo: valor fora da lista é 400, e não lista
 * vazia. Vazio faria "não há pedido concluído" e "esse estado não existe"
 * responderem a mesma coisa — e quem digitou `concluded` errado concluiria que
 * a empresa não tem nenhum.
 */
const FILTRAVEIS: MapaDeCampos = {
  ...CAMPOS,
  workId: { coluna: 'o.work_id', variante: 'uuid' },
  status: {
    coluna: 'o.status',
    variante: 'text',
    valores: ['active', 'concluded', 'cancelled'],
  },
  type: { coluna: 'o.type', variante: 'text', valores: ['sale', 'demo'] },
}

/**
 * Onde o `q` procura: o número, o cliente, o nome do projeto e a OBRA — o que o
 * operador decorou. Mesma lista do orçamento, e pelo mesmo motivo: ver
 * `../orcamento/consulta.ts`, onde a dívida que este comentário escondia está
 * descrita por extenso.
 */
const BUSCA_EM = ['o.number', 'o.customer_name', 'o.project_name', 'obra.description'] as const

const COLUNAS_DA_GRADE = `o.id, o.number, o.series,
       o.issued_at::text AS issued_at,
       o.customer_id, o.customer_name, o.project_name,
       o.work_id, obra.description AS work_name,
       o.status, o.type, o.demo_due_date::text AS demo_due_date, o.demo_returned_at,
       o.total_cents, o.quote_id`

const COLUNAS_DO_DOCUMENTO = `${COLUNAS_DA_GRADE},
       orc.number AS quote_number,
       o.folder_number, o.closed_at::text AS closed_at,
       o.cancelled_at, o.cancel_reason_id, motivo.name AS cancel_reason_name, o.cancel_note,
       o.salesperson_id, pessoa.name AS salesperson_name,
       o.professional_id, prof.legal_name AS professional_name,
       o.discount_mode, o.discount_percent,
       o.payment_term_id, cond.name AS payment_term_name,
       o.policy_min_total_to_install_cents, o.policy_min_installment_cents,
       o.policy_max_installments`

/**
 * O `LEFT JOIN quotes` existe por um campo só, e o contrato diz por quê:
 * `quoteNumber` é "resolvido pelo servidor — a tela mostra 'veio do orçamento
 * 1234' sem uma segunda consulta".
 *
 * `LEFT` e não `JOIN`: pedido lançado direto tem `quote_id` nulo, e um join
 * interno faria sumir da tela exatamente os pedidos que nunca foram orçamento.
 */
const DE = `FROM orders o
       LEFT JOIN quotes          orc    ON orc.id    = o.quote_id
       LEFT JOIN works           obra   ON obra.tenant_id = o.tenant_id AND obra.id = o.work_id
       LEFT JOIN employees       pessoa ON pessoa.id = o.salesperson_id
       LEFT JOIN partners        prof   ON prof.id   = o.professional_id
       LEFT JOIN catalog_lookups motivo ON motivo.id = o.cancel_reason_id
       LEFT JOIN payment_terms   cond   ON cond.id   = o.payment_term_id`

export type LinhaDaGrade = {
  id: string
  number: string
  series: string | null
  issued_at: string | null
  customer_id: string
  customer_name: string
  project_name: string | null
  work_id: string | null
  work_name: string | null
  status: string
  type: string
  demo_due_date: string | null
  demo_returned_at: Date | null
  total_cents: string
  quote_id: string | null
}

export type LinhaDoDocumento = LinhaDaGrade &
  CarimboDoDocumento & {
    quote_number: string | null
    folder_number: string | null
    closed_at: string | null
    cancelled_at: Date | null
    cancel_reason_id: string | null
    cancel_reason_name: string | null
    cancel_note: string | null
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
  /**
   * O PROGRESSO FÍSICO da linha (`0062`), publicado no `OrderItemDto` pela Fase A
   * do G4. Sai do cache em `order_items`, que a mesma transação de
   * `order_fulfillments` mantém — a grade do documento não varre o log para
   * desenhar "6 de 10".
   *
   * A situação COMPLETA, com degrau derivado e data herdada do ambiente, é
   * `GET /api/orders/{id}/fulfillment`. Aqui vão só os três números, que é o que
   * o detalhe do documento precisa.
   */
  quantity_released: string
  quantity_picked: string
  quantity_delivered: string
  /** Data prometida da LINHA. A herdada do ambiente é resolvida na situação. */
  scheduled_delivery_at: string | null
}

/**
 * O recorte do pedido de lista, SEPARADO da consulta de propósito.
 *
 * O handler o calcula antes de olhar se há conexão: `sortBy` inválido é 400 mesmo
 * sem empresa ativa, senão o mesmo pedido errado responderia 400 para quem tem
 * empresa e 200 vazio para quem não tem — e a tela concluiria que a ordenação
 * existe.
 */
export function recorteDaListagem(pedido: PedidoDeLista): Recorte {
  // `filters` deste recurso é a whitelist do `sortBy` MAIS `workId`, `status` e
  // `type` — ver `FILTRAVEIS`. Os três recortam e nenhum ordena: uuid e situação
  // não produzem ordem legível para a tela.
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

/** `undefined` = não existe NESTA empresa. Documento de outra empresa não é visível. */
export async function porId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDoDocumento | undefined> {
  const { rows } = await cliente.query<LinhaDoDocumento>(
    `SELECT ${COLUNAS_DO_DOCUMENTO} ${DE} WHERE o.id = $1`,
    [id],
  )
  return rows[0]
}

/**
 * Só o que o CICLO DE VIDA precisa, para decidir 404 × 409 sem carregar o
 * documento inteiro.
 *
 * Três colunas e não uma: a matriz de transição olha `status`, e a recusa de
 * concluir demonstração em aberto olha as outras duas. Buscá-las em consultas
 * separadas abriria janela entre a leitura do estado e a da devolução — na mesma
 * transação, mas com o documento podendo ser lido em dois instantes lógicos.
 */
export async function situacaoDe(
  cliente: PoolClient,
  id: string,
): Promise<{ status: string; type: string; demo_returned_at: Date | null } | undefined> {
  const { rows } = await cliente.query<{
    status: string
    type: string
    demo_returned_at: Date | null
  }>('SELECT status, type, demo_returned_at FROM orders WHERE id = $1', [id])
  return rows[0]
}

export async function ambientesDe(
  cliente: PoolClient,
  orderId: string,
): Promise<LinhaDeAmbiente[]> {
  // `sort_order` primeiro e `name` para desempatar: sem ordem explícita o
  // Postgres devolve na ordem física, e os ambientes trocariam de lugar entre
  // dois `GET` do mesmo documento — no PDF que vai para o cliente.
  const { rows } = await cliente.query<LinhaDeAmbiente>(
    `SELECT code, name, sort_order FROM order_environments
      WHERE order_id = $1 ORDER BY sort_order, name`,
    [orderId],
  )
  return rows
}

export async function itensDe(cliente: PoolClient, orderId: string): Promise<LinhaDeItem[]> {
  const { rows } = await cliente.query<LinhaDeItem>(
    `SELECT line_number, environment_code, variant_id, description, finish, size,
            quantity, unit, unit_price_cents, discount_percent,
            supplier_id, supplier_name, supplier_code, supplier_description,
            product_group, product_group_id, piece_type, total_cents,
            quantity_released, quantity_picked, quantity_delivered,
            scheduled_delivery_at
       FROM order_items
      WHERE order_id = $1 ORDER BY line_number`,
    [orderId],
  )
  return rows
}

/**
 * O orçamento de origem, para a CONVERSÃO — cabeçalho, ambientes e itens.
 *
 * Lê de `quotes`, que está sob a mesma política: orçamento de outra empresa
 * simplesmente não existe deste lado, e a conversão responde 404 sem precisar
 * comparar `tenant_id` em lugar nenhum.
 *
 * Devolve as linhas CRUAS do orçamento porque converter é COPIAR com o preço
 * congelado: nada aqui é recalculado a partir do catálogo de hoje, que é o erro
 * que faria o pedido sair mais caro que o orçamento aprovado pelo cliente.
 */
export async function orcamentoParaConverter(
  cliente: PoolClient,
  quoteId: string,
): Promise<
  | {
      cabecalho: {
        status: string
        series: string | null
        issued_at: string | null
        closed_at: string | null
        customer_id: string
        customer_name: string
        project_name: string | null
        work_id: string | null
        folder_number: string | null
        salesperson_id: string | null
        professional_id: string | null
        discount_mode: string
        discount_percent: number
        total_cents: string
        payment_term_id: string | null
        policy_min_total_to_install_cents: string | null
        policy_min_installment_cents: string | null
        policy_max_installments: number | null
      }
      ambientes: LinhaDeAmbiente[]
      itens: LinhaDeItem[]
    }
  | undefined
> {
  const { rows } = await cliente.query<{
    status: string
    series: string | null
    issued_at: string | null
    closed_at: string | null
    customer_id: string
    customer_name: string
    project_name: string | null
    work_id: string | null
    folder_number: string | null
    salesperson_id: string | null
    professional_id: string | null
    discount_mode: string
    discount_percent: number
    total_cents: string
    payment_term_id: string | null
    policy_min_total_to_install_cents: string | null
    policy_min_installment_cents: string | null
    policy_max_installments: number | null
  }>(
    `SELECT status, series, issued_at::text AS issued_at, closed_at::text AS closed_at,
            customer_id, customer_name, project_name, work_id, folder_number,
            salesperson_id, professional_id, discount_mode, discount_percent, total_cents,
            payment_term_id, policy_min_total_to_install_cents,
            policy_min_installment_cents, policy_max_installments
       FROM quotes WHERE id = $1`,
    [quoteId],
  )
  const cabecalho = rows[0]
  if (cabecalho === undefined) return undefined

  const ambientes = await cliente.query<LinhaDeAmbiente>(
    `SELECT code, name, sort_order FROM quote_environments
      WHERE quote_id = $1 ORDER BY sort_order, name`,
    [quoteId],
  )
  const itens = await cliente.query<LinhaDeItem>(
    `SELECT line_number, environment_code, variant_id, description, finish, size,
            quantity, unit, unit_price_cents, discount_percent,
            supplier_id, supplier_name, supplier_code, supplier_description,
            product_group, product_group_id, piece_type, total_cents
       FROM quote_items
      WHERE quote_id = $1 ORDER BY line_number`,
    [quoteId],
  )
  return { cabecalho, ambientes: ambientes.rows, itens: itens.rows }
}

/** O pedido que já nasceu deste orçamento, se houver. É o 409 da conversão repetida. */
export async function pedidoDoOrcamento(
  cliente: PoolClient,
  quoteId: string,
): Promise<{ id: string } | undefined> {
  const { rows } = await cliente.query<{ id: string }>(
    'SELECT id FROM orders WHERE quote_id = $1',
    [quoteId],
  )
  return rows[0]
}
