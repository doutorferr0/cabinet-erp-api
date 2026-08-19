/**
 * `/api/dashboard` — o resumo dos KPIs e a agenda do calendário.
 *
 * Duas LEITURAS agregadas, nenhuma tabela própria: este módulo não tem migração
 * e não entra em `tabelas.ts`, porque tudo o que ele devolve é recorte do que os
 * outros módulos já guardam. Nenhuma consulta daqui escreve `WHERE tenant_id`:
 * quem recorta é a política, sobre a empresa que a borda declarou na transação.
 *
 * ## As decisões que o schema não registra
 *
 * - **`incomingOrders`/`incomingOrdersToday` saem SEMPRE `0`, e é dívida
 *   declarada, não número medido.** O contrato não tem rota nem schema de compra
 *   (varredura `purchase|compra|receb`: zero), então "pedidos de compra a
 *   receber" é incalculável — e o DTO declara os dois como `integer`
 *   OBRIGATÓRIO, sem `null` para dizer "sem dado". `0` aqui afirma "nenhum
 *   pedido a receber" quando a verdade é "este sistema ainda não registra
 *   compra". A saída honesta é o front tirar os campos ou o backend ganhar o
 *   módulo de compras — pergunta para o `cabinet-erp-web`, por PR lá. Até lá,
 *   zero é o que o tipo permite.
 * - **Venda do mês é `orders.total_cents` por `issued_at`, situação ativa.** O
 *   cancelado não é venda; o não emitido ainda não é. "Mês" é o do RELÓGIO DO
 *   SERVIDOR — não há fuso por empresa no schema, e inventar um aqui faria o
 *   KPI do fim de mês depender de uma suposição.
 * - **Estoque crítico = variante ATIVA com `stock_qty < min_stock`.** A mesma
 *   conta do mock do front: mínimo zero (padrão) nunca dispara, e variante
 *   inativa não acende alerta de um item que ninguém vende mais.
 * - **A agenda só tem duas fontes hoje: vencimento de orçamento (`quote`) e
 *   atividade do tipo `meeting`.** `delivery` e `payment` não aparecem porque
 *   não existe dado que os sustente — pedido ainda não tem data de entrega e
 *   não há título a receber no schema. Enum do contrato com quatro valores não
 *   obriga os quatro a terem fonte no dia um; inventar evento seria mentir no
 *   calendário.
 * - **`startsAt` de data sem hora vira MEIO-DIA UTC.** `expires_at` e
 *   `due_date` são `date` (dia civil, sem fuso). O front recorta pelo dia LOCAL
 *   do operador, e meio-dia UTC é o único instante que cai no dia certo em
 *   qualquer fuso das Américas e da Europa — meia-noite UTC jogaria o
 *   compromisso para o dia anterior no Brasil. Quando o compromisso ganhar hora
 *   de verdade, a convenção morre junto.
 * - **Atividade `call`/`email`/`task` NÃO vira evento.** O enum do
 *   `AgendaEventDto` é o que dá a cor da barra e a legenda do calendário;
 *   rebaixar telefonema para `meeting` faria a legenda mentir.
 * - **`from` > `to` é 400, não lista vazia.** Intervalo invertido é pedido
 *   malformado; devolver `[]` faria a tela mostrar um mês vazio que na verdade
 *   era um parâmetro errado, e ninguém desconfiaria.
 *
 * ## Sem empresa ativa
 *
 * Leitura agregada segue a semântica da listagem: **vazio, não erro**. Para a
 * agenda o vazio é `[]`; para o resumo, **zero em todo número** — o mock do
 * front já responde assim, e 409 aqui quebraria o painel inteiro do operador
 * recém-criado, que ainda não tem vínculo nenhum. Nos dois caminhos nenhuma
 * conexão é aberta: a borda nem pega uma, e a validação de `from`/`to` acontece
 * ANTES do desvio, para o pedido malformado errar igual nos dois estados de
 * sessão.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { pedidoInvalido } from '../../core/http/problema.ts'

/** O resumo, em UMA ida ao banco: quatro contagens e duas somas, sem N+1 de KPI. */
const RESUMO_SQL = `
  SELECT
    (SELECT count(*) FROM quotes WHERE status = 'active') AS open_quotes,
    (SELECT count(*) FROM quotes
      WHERE status = 'active'
        AND expires_at >= CURRENT_DATE
        AND expires_at <= CURRENT_DATE + 7) AS open_quotes_due_this_week,
    (SELECT count(*) FROM product_tenant pt
       JOIN product_variants v ON v.id = pt.variant_id
      WHERE v.active AND pt.stock_qty < pt.min_stock) AS critical_stock_items,
    (SELECT COALESCE(SUM(total_cents), 0) FROM orders
      WHERE status = 'active'
        AND issued_at >= date_trunc('month', CURRENT_DATE)::date
        AND issued_at <  (date_trunc('month', CURRENT_DATE) + interval '1 month')::date)
      AS month_sales_cents,
    (SELECT COALESCE(SUM(total_cents), 0) FROM orders
      WHERE status = 'active'
        AND issued_at >= (date_trunc('month', CURRENT_DATE) - interval '1 month')::date
        AND issued_at <  date_trunc('month', CURRENT_DATE)::date)
      AS previous_month_sales_cents`

type LinhaDoResumo = {
  open_quotes: string
  open_quotes_due_this_week: string
  critical_stock_items: string
  month_sales_cents: string
  previous_month_sales_cents: string
}

/**
 * As duas fontes, na forma do `AgendaEventDto`. O `context` da atividade sai do
 * alvo que ela aponta, e o contrato o define por extenso: "a quem o compromisso
 * se refere (cliente, obra, fornecedor)" — uma PESSOA, não o nome do documento.
 * Daí a coluna escolhida em cada alvo:
 *
 * - `partner` → `legal_name` do cadastro do GRUPO, sem recorte: o nome em si não
 *   é da empresa, e é `partner_tenant` que diz de quem ele é visível.
 * - `quote` e `purchaseOrder` → `customer_name`, o nome CONGELADO na emissão. É
 *   o mesmo que o documento levou ao cliente; resolver pelo cadastro vivo faria
 *   a agenda de ontem mudar quando a razão social muda hoje.
 * - `opportunity` → parceiro quando o negócio tem cadastro, `contact_name`
 *   quando é lead solto. A tabela permite os dois (`partner_id` é nulável de
 *   propósito), então uma coluna só responderia `null` na metade dos cartões.
 *
 * Os três últimos já saem recortados pela política; `partners` não, porque não
 * tem `tenant_id`.
 *
 * **`opportunity` e `purchaseOrder` não são mais buraco.** As tabelas existem —
 * `crm_opportunities` (0019) e `orders` (0016) — e são as MESMAS que o
 * `exigirAlvo` de `src/modules/atividades/rotas.ts` consulta desde a #23. A
 * agenda ficou para trás por uma rodada: aceitava a atividade e depois a
 * mostrava sem contexto, que é o pior dos dois mundos — o compromisso aparece no
 * calendário sem dizer de quem é.
 */
const AGENDA_SQL = `
  SELECT ev.id, ev.starts_at, ev.title, ev.context, ev.kind
    FROM (
      SELECT q.id,
             (q.expires_at + time '12:00') AT TIME ZONE 'UTC' AS starts_at,
             'Orçamento ' || q.number AS title,
             q.customer_name AS context,
             'quote' AS kind
        FROM quotes q
       WHERE q.status = 'active'
         AND q.expires_at BETWEEN $1::date AND $2::date
      UNION ALL
      SELECT a.id,
             (a.due_date + time '12:00') AT TIME ZONE 'UTC',
             a.title,
             COALESCE(p.legal_name, qc.customer_name,
                      neg_parceiro.legal_name, neg.contact_name,
                      ped.customer_name),
             'meeting'
        FROM activities a
        LEFT JOIN partners p ON a.entity_type = 'partner' AND p.id = a.entity_id
        LEFT JOIN quotes qc ON a.entity_type = 'quote' AND qc.id = a.entity_id
        LEFT JOIN crm_opportunities neg
               ON a.entity_type = 'opportunity' AND neg.id = a.entity_id
        LEFT JOIN partners neg_parceiro ON neg_parceiro.id = neg.partner_id
        LEFT JOIN orders ped
               ON a.entity_type = 'purchaseOrder' AND ped.id = a.entity_id
       WHERE a.kind = 'meeting'
         AND a.due_date BETWEEN $1::date AND $2::date
    ) ev
   ORDER BY ev.starts_at, ev.id`

type LinhaDaAgenda = {
  id: string
  starts_at: Date
  title: string
  context: string | null
  kind: string
}

/** Zeros com a forma do `DashboardSummaryDto` — o "vazio" de um painel de números. */
const RESUMO_VAZIO = {
  openQuotes: 0,
  openQuotesDueThisWeek: 0,
  incomingOrders: 0,
  incomingOrdersToday: 0,
  criticalStockItems: 0,
  monthSalesCents: 0,
  previousMonthSalesCents: 0,
}

export function rotasDeDashboard(): Record<string, RouteHandlerMethod> {
  return {
    GetDashboardSummary: async (req, reply) => {
      // Sem empresa ativa: vazio, não erro — ver o cabeçalho. Sem conexão aqui.
      if (req.db === undefined) return reply.send({ ...RESUMO_VAZIO })

      const { rows } = await req.db.query<LinhaDoResumo>(RESUMO_SQL)
      const linha = rows[0] as LinhaDoResumo
      return reply.send({
        // `count` e `sum` chegam como string: o `pg` não arrisca int64 em
        // número de JavaScript. Os valores aqui cabem — são contagens de
        // documento e centavos de um mês.
        openQuotes: Number(linha.open_quotes),
        openQuotesDueThisWeek: Number(linha.open_quotes_due_this_week),
        incomingOrders: 0,
        incomingOrdersToday: 0,
        criticalStockItems: Number(linha.critical_stock_items),
        monthSalesCents: Number(linha.month_sales_cents),
        previousMonthSalesCents: Number(linha.previous_month_sales_cents),
      })
    },

    ListAgendaEvents: async (req, reply) => {
      // `required` e `format: date` quem confere é o glue, no schema do contrato.
      const { from, to } = req.query as { from: string; to: string }

      // ANTES de olhar a conexão, como nas outras listagens: intervalo
      // invertido é 400 mesmo sem empresa ativa, senão o mesmo pedido errado
      // responderia 400 numa sessão e 200 vazio na outra. A comparação de
      // string vale porque o formato é `YYYY-MM-DD`.
      if (from > to) {
        throw pedidoInvalido(
          'Intervalo invertido: `from` tem de vir antes de `to` (ou no mesmo dia).',
        )
      }

      if (req.db === undefined) return reply.send([])

      const eventos = await agendaDoPeriodo(req.db, from, to)
      return reply.send(
        eventos.map((ev) => ({
          id: ev.id,
          // `Date` do `pg`; o JSON o serializa em ISO-8601, que é o
          // `format: date-time` do contrato — o mesmo caminho do `doneAt`.
          startsAt: ev.starts_at,
          title: ev.title,
          context: ev.context,
          kind: ev.kind,
        })),
      )
    },
  }
}

async function agendaDoPeriodo(
  cliente: PoolClient,
  de: string,
  ate: string,
): Promise<LinhaDaAgenda[]> {
  const { rows } = await cliente.query<LinhaDaAgenda>(AGENDA_SQL, [de, ate])
  return rows
}
