/**
 * As LEITURAS de participação e comissão — as cinco listagens que a `web#337`
 * publicou, e as consultas pontuais de que os handlers precisam.
 *
 * **Todas COMPÕEM `src/core/listagem/`.** Página, teto, `sortBy` e a recusa de
 * `filters` são regra de FRONTEIRA, e fronteira em duas cópias vira duas
 * fronteiras — o dia em que uma recusasse `pageSize: 500` e a outra aparasse em
 * silêncio, o defeito apareceria como lista curta demais numa tela só.
 *
 * **Nada aqui escreve `WHERE tenant_id`.** As seis tabelas da `0044` estão sob
 * `FORCE ROW LEVEL SECURITY`, e quem recorta é a política sobre a empresa que a
 * borda declarou na transação deste request — ponto ÚNICO em
 * `src/core/tenancy/contexto.ts`. O `WHERE` daqui é sobre o documento, a pessoa e
 * o período.
 *
 * ## A PONTE ENTRE `productGroupId` E `product_group`, e por que ela existe
 *
 * O contrato fala em `productGroupId` (uuid de `catalog_lookups`, kind
 * `GRUPO_PRODUTO`); as tabelas da `0044` guardam `product_group varchar(60)` — o
 * NOME. Não é descuido de nenhum dos dois lados: a `0044` escreve o motivo por
 * extenso, e ele é o cálculo. A faixa casa contra `order_items.product_group`,
 * que é nome CONGELADO na linha desde a `0016`; guardar o id na faixa faria a
 * comparação nunca casar, e o efeito seria silencioso — toda participação cairia
 * no percentual geral, e ninguém veria erro nenhum.
 *
 * Então a ponte é do HANDLER: a escrita resolve id → nome (e recusa id que não é
 * grupo ativo), a leitura resolve nome → id por igualdade exata. Igualdade e não
 * `sem_acento`: o nome foi gravado A PARTIR do lookup, então ele é o mesmo texto,
 * e uma comparação frouxa aqui casaria dois grupos que o cadastro considera
 * distintos.
 *
 * **A ponte pode ficar órfã, e a órfã é representável num lado só.** Renomear o
 * grupo no catálogo (`PUT /api/catalog-lookups/{id}` existe) deixa a faixa antiga
 * apontando para um nome que não está mais lá. No PERFIL isso sai como
 * `productGroupId: null` com `productGroupName` preenchido — distinguível da
 * faixa GERAL, que tem os DOIS nulos. No congelado (`OrderParticipantTierDto`) o
 * contrato exige os dois não-nulos e não há como dizer a verdade: essa faixa sai
 * da lista, e a dívida está declarada na issue #118 para uma PR de contrato. O
 * CÁLCULO não é afetado em nenhum dos dois casos — ele nunca leu o id.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, type Recorte, recortar } from '../../core/listagem/consulta.ts'

/** O `kind` do lookup que é grupo de produto. O mesmo de `pagamento/consulta.ts`. */
export const KIND_DO_GRUPO = 'GRUPO_PRODUTO'

/**
 * `commission_tiers.product_group` é `varchar(60)`; `catalog_lookups.name` é
 * `varchar(160)`.
 *
 * Grupo com nome mais longo que isto não CABE na faixa, e gravá-lo assim mesmo
 * daria `22001` do Postgres — que chega à tela como 500 e manda quem integra
 * procurar defeito no servidor. O handler confere antes e responde 400 apontando
 * o campo, que é o que o contrato promete para todo o resto deste corpo.
 */
export const TAMANHO_DO_GRUPO = 60

// --- os PARTICIPANTES de um documento ---------------------------------------

/**
 * A whitelist de `GET /api/orders/{id}/participants`, palavra por palavra:
 * `personName`, `role`, `percent`, `isPrincipal`.
 *
 * **Não se ordena por faixa**, e o contrato escreve por quê: ela é linha de
 * DENTRO da participação, e ordenar o conjunto por um campo do filho é ordenar
 * por qual dos N.
 */
export const CAMPOS_DO_PARTICIPANTE: MapaDeCampos = {
  personName: { coluna: "coalesce(e.name, pa.legal_name, '')", variante: 'text' },
  role: { coluna: 'p.role', variante: 'text', valores: ['attendant', 'professional'] },
  percent: { coluna: 'p.percent', variante: 'number' },
  isPrincipal: { coluna: 'p.is_principal', variante: 'boolean' },
}

export type LinhaDoParticipante = {
  id: string
  role: 'attendant' | 'professional'
  employee_id: string | null
  employee_name: string | null
  partner_id: string | null
  partner_name: string | null
  person_name: string
  percent: number
  is_principal: boolean
  valid_from: string | null
}

export type LinhaDaFaixaCongelada = {
  participant_id: string
  product_group: string
  product_group_id: string | null
  operator: string
  discount_percent: number
  percent: number
}

const DE_PARTICIPANTES = `FROM order_participants p
   LEFT JOIN employees e  ON e.id  = p.employee_id
   LEFT JOIN partners  pa ON pa.id = p.partner_id`

export function recorteDeParticipantes(pedido: PedidoDeLista, orderId: string): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DO_PARTICIPANTE,
    // O contrato NÃO publica `filters` nem `q` nesta listagem: a grade da aba tem
    // duas a cinco linhas, e filtrar o que cabe numa tela é parâmetro sem
    // consumidor cobrando whitelist dos dois lados.
    buscaEm: [],
    ordemPadrao: 'personName',
    fixas: (p) => [`p.order_id = ${p.proximo(orderId)}`],
  })
}

export async function listarParticipantes(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDoParticipante[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDoParticipante & { total: string }>(
    `SELECT count(*) OVER () AS total,
            p.id, p.role, p.employee_id, e.name AS employee_name,
            p.partner_id, pa.legal_name AS partner_name,
            coalesce(e.name, pa.legal_name, '') AS person_name,
            p.percent, p.is_principal, p.valid_from::text AS valid_from
       ${DE_PARTICIPANTES}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/**
 * As faixas CONGELADAS de um conjunto de participações, com o id do grupo
 * resolvido.
 *
 * Uma consulta para as N linhas da página, e não uma por linha: a grade da aba
 * chega em UMA requisição, e N+1 aqui seria N+1 do mesmo jeito só que escondido
 * atrás de um `Promise.all`.
 */
export async function faixasCongeladas(
  cliente: PoolClient,
  participantIds: readonly string[],
): Promise<Map<string, LinhaDaFaixaCongelada[]>> {
  const porParticipante = new Map<string, LinhaDaFaixaCongelada[]>()
  if (participantIds.length === 0) return porParticipante

  const { rows } = await cliente.query<LinhaDaFaixaCongelada>(
    `SELECT t.participant_id, t.product_group, cl.id AS product_group_id,
            t.operator, t.discount_percent, t.percent
       FROM order_participant_tiers t
       LEFT JOIN catalog_lookups cl
         ON cl.kind = $2 AND cl.name = t.product_group
      WHERE t.participant_id = ANY($1::uuid[])
      ORDER BY t.product_group, t.discount_percent`,
    [[...participantIds], KIND_DO_GRUPO],
  )
  for (const linha of rows) {
    porParticipante.set(linha.participant_id, [
      ...(porParticipante.get(linha.participant_id) ?? []),
      linha,
    ])
  }
  return porParticipante
}

/** As participações DESTE documento, por id — o que valida o eco do `PUT`. */
export async function participacoesDoDocumento(
  cliente: PoolClient,
  orderId: string,
): Promise<Map<string, LinhaDoParticipante>> {
  const { rows } = await cliente.query<LinhaDoParticipante>(
    `SELECT p.id, p.role, p.employee_id, NULL AS employee_name,
            p.partner_id, NULL AS partner_name, '' AS person_name,
            p.percent, p.is_principal, p.valid_from::text AS valid_from
       FROM order_participants p
      WHERE p.order_id = $1`,
    [orderId],
  )
  return new Map(rows.map((linha) => [linha.id, linha]))
}

/**
 * As PESSOAS que já receberam por este documento, em qualquer fechamento.
 *
 * A pergunta tem duas portas porque a origem tem dois tipos: o fechamento grava
 * `('order', order_id)` quando não houve Reserva Técnica e
 * `('technical_reserve', reserva_id)` quando houve — `fecharPeriodo` TROCA a
 * origem, não soma as duas, e é isso que impede o profissional de receber duas
 * vezes pelo mesmo documento. Perguntar só pela primeira deixaria passar
 * justamente o caso em que o dinheiro saiu.
 *
 * A chave é `employeeId:partnerId` com o vazio no lugar do nulo, a mesma de
 * `somarPorPessoa`.
 */
export async function pessoasJaPagasNoDocumento(
  cliente: PoolClient,
  orderId: string,
): Promise<Set<string>> {
  const { rows } = await cliente.query<{ employee_id: string | null; partner_id: string | null }>(
    `SELECT DISTINCT en.employee_id, en.partner_id
       FROM commission_closing_entries en
       LEFT JOIN technical_reserves r
         ON en.source_type = 'technical_reserve'
        AND r.tenant_id = en.tenant_id AND r.id = en.source_id
      WHERE (en.source_type = 'order' AND en.source_id = $1)
         OR r.order_id = $1`,
    [orderId],
  )
  return new Set(rows.map((r) => `${r.employee_id ?? ''}:${r.partner_id ?? ''}`))
}

/**
 * A whitelist de `GET /api/commissions/earnings` — e este mapa **não vira SQL**.
 *
 * A apuração é do motor em TypeScript (`apurarPeriodo`), então não há coluna para
 * o `ORDER BY` apontar: `baseCents`, `percent` e `amountCents` são calculados, e
 * `personName` já vem resolvido. A ordenação e o fatiamento acontecem em memória,
 * sobre o resultado do período inteiro — que é o mesmo conjunto de que o `summary`
 * precisa, e é por isso que paginar no banco não seria mais barato.
 *
 * O mapa existe assim mesmo porque a FRONTEIRA continua sendo uma só: `recortar`
 * é quem recusa `pageSize` acima de 100, página zero e campo fora da lista, e
 * reescrever essas três recusas aqui seria a segunda fronteira que este projeto
 * proíbe. `coluna` guarda o nome do CAMPO do resultado — é ele que a ordenação em
 * memória lê, e nenhuma string daqui chega ao Postgres.
 */
export const CAMPOS_DO_GANHO: MapaDeCampos = {
  amountCents: { coluna: 'amountCents', variante: 'number' },
  personName: { coluna: 'personName', variante: 'text' },
  orderNumber: { coluna: 'orderNumber', variante: 'text' },
  baseCents: { coluna: 'baseCents', variante: 'number' },
  percent: { coluna: 'percent', variante: 'number' },
}

/**
 * As origens que JÁ viraram linha de fechamento, entre as pedidas.
 *
 * É o que sustenta os dois 409 de `participante-ja-apurado`: mexer numa
 * participação paga, e cancelar uma reserva paga. A pergunta é feita ANTES da
 * escrita porque a resposta é 409 e não 500 — o índice de idempotência protege o
 * pagamento duplicado, não a edição do que já foi pago.
 */
export async function origensJaPagas(
  cliente: PoolClient,
  sourceType: 'order' | 'technical_reserve',
  sourceIds: readonly string[],
): Promise<Set<string>> {
  if (sourceIds.length === 0) return new Set()
  const { rows } = await cliente.query<{ source_id: string }>(
    `SELECT DISTINCT source_id
       FROM commission_closing_entries
      WHERE source_type = $1 AND source_id = ANY($2::uuid[])`,
    [sourceType, [...sourceIds]],
  )
  return new Set(rows.map((r) => r.source_id))
}

// --- o PERFIL de faixas (o cadastro) ----------------------------------------

/**
 * A whitelist dos dois `commission-tiers`: `productGroupName`,
 * `discountPercent`, `percent`, `active`.
 *
 * `productGroupName` ordena pela coluna que EXISTE — `t.product_group`, o nome —,
 * e não pelo nome de hoje do lookup. As duas coincidem enquanto ninguém renomeia,
 * e no dia em que alguém renomear é a coluna da faixa que explica a ordem que a
 * tela mostrou.
 */
export const CAMPOS_DA_FAIXA: MapaDeCampos = {
  productGroupName: { coluna: 't.product_group', variante: 'text' },
  discountPercent: { coluna: 't.discount_percent', variante: 'number' },
  percent: { coluna: 't.percent', variante: 'number' },
  active: { coluna: 't.active', variante: 'boolean' },
}

export type LinhaDaFaixaDoPerfil = {
  id: string
  product_group: string | null
  product_group_id: string | null
  operator: string
  discount_percent: number
  percent: number
  active: boolean
}

/** `employee` ou `partner` — a única diferença entre as duas portas do perfil. */
export type DonoDaFaixa = { coluna: 'employee_id' | 'partner_id'; id: string }

export function recorteDeFaixas(pedido: PedidoDeLista, dono: DonoDaFaixa): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_FAIXA,
    buscaEm: [],
    ordemPadrao: 'productGroupName',
    fixas: (p) => [`t.${dono.coluna} = ${p.proximo(dono.id)}`],
  })
}

export async function listarFaixas(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaFaixaDoPerfil[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const grupo = `$${recorte.valores.length + 3}`
  const { rows } = await cliente.query<LinhaDaFaixaDoPerfil & { total: string }>(
    `SELECT count(*) OVER () AS total,
            t.id, t.product_group, cl.id AS product_group_id,
            t.operator, t.discount_percent, t.percent, t.active
       FROM commission_tiers t
       LEFT JOIN catalog_lookups cl
         ON cl.kind = ${grupo} AND cl.name = t.product_group
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento, KIND_DO_GRUPO],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/**
 * Os grupos ATIVOS pedidos, id → nome — a metade de ida da ponte.
 *
 * `active` entra na condição, e não é conferido depois: grupo desativado não é
 * "encontrado e recusado", ele não é escolhível. Mesma leitura de
 * `gruposDeProdutoValidos`, em `src/modules/pagamento/consulta.ts`, e o par
 * (id → nome) é o que este módulo precisa a mais.
 */
export async function nomesDeGruposAtivos(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map()
  const { rows } = await cliente.query<{ id: string; name: string }>(
    `SELECT id, name FROM catalog_lookups
      WHERE id = ANY($1::uuid[]) AND kind = $2 AND active`,
    [[...ids], KIND_DO_GRUPO],
  )
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** As faixas que são DESTA pessoa, por id — o que valida o eco do `PUT`. */
export async function faixasDoPerfil(cliente: PoolClient, dono: DonoDaFaixa): Promise<Set<string>> {
  const { rows } = await cliente.query<{ id: string }>(
    `SELECT id FROM commission_tiers WHERE ${dono.coluna} = $1`,
    [dono.id],
  )
  return new Set(rows.map((r) => r.id))
}

// --- os LANÇAMENTOS de Reserva Técnica --------------------------------------

/** A whitelist de `/api/technical-reserves`. */
export const CAMPOS_DA_RESERVA: MapaDeCampos = {
  issuedAt: { coluna: 'r.issued_at', variante: 'date' },
  partnerName: { coluna: 'pa.legal_name', variante: 'text' },
  orderNumber: { coluna: 'o.number', variante: 'number' },
  totalCents: { coluna: 'r.total_cents', variante: 'number' },
  status: { coluna: 'r.status', variante: 'text', valores: ['active', 'cancelled'] },
}

export type LinhaDaReserva = {
  id: string
  order_id: string
  order_number: string
  partner_id: string
  partner_name: string
  kind: 'project' | 'standalone'
  status: 'active' | 'cancelled'
  product_cents: string
  service_cents: string
  total_cents: string
  issued_at: string
  note: string | null
  cancelled_at: string | null
}

/**
 * `cancelled_at` não é coluna: a `0044` guarda `status` e `updated_at`, e o
 * carimbo do cancelamento é o `updated_at` da linha cancelada.
 *
 * Derivar em vez de acrescentar coluna é decisão de ZONA — migração é outro
 * passo, com número reservado —, e é honesta enquanto o cancelamento for a
 * ÚNICA atualização que a reserva sofre, que é o caso: não há `PUT` de reserva no
 * contrato, e o `GRANT` da tabela não dá `DELETE`. No dia em que a reserva ganhar
 * edição, esta linha vira mentira e o conserto é a coluna própria.
 */
const CANCELADA_EM = `CASE WHEN r.status = 'cancelled' THEN r.updated_at END`

const DE_RESERVAS = `FROM technical_reserves r
   JOIN orders   o  ON o.tenant_id = r.tenant_id AND o.id = r.order_id
   JOIN partners pa ON pa.id = r.partner_id`

export type FiltroDeReservas = {
  orderId?: string
  partnerId?: string
  status?: string
  from?: string
  to?: string
}

export function recorteDeReservas(pedido: PedidoDeLista, filtro: FiltroDeReservas): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_RESERVA,
    // O contrato NÃO publica `filters` aqui, e o motivo está escrito nele: os
    // recortes que a tela precisa já são parâmetros NOMEADOS, e o filtro
    // estruturado seria parâmetro sem consumidor.
    buscaEm: [],
    ordemPadrao: 'issuedAt',
    fixas: (p) => {
      const condicoes: string[] = []
      if (filtro.orderId !== undefined) condicoes.push(`r.order_id = ${p.proximo(filtro.orderId)}`)
      if (filtro.partnerId !== undefined) {
        condicoes.push(`r.partner_id = ${p.proximo(filtro.partnerId)}`)
      }
      if (filtro.status !== undefined) condicoes.push(`r.status = ${p.proximo(filtro.status)}`)
      if (filtro.from !== undefined)
        condicoes.push(`r.issued_at >= ${p.proximo(filtro.from)}::date`)
      if (filtro.to !== undefined) condicoes.push(`r.issued_at <= ${p.proximo(filtro.to)}::date`)
      return condicoes
    },
  })
}

export async function listarReservas(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaReserva[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaReserva & { total: string }>(
    `SELECT count(*) OVER () AS total,
            r.id, r.order_id, o.number::text AS order_number,
            r.partner_id, pa.legal_name AS partner_name,
            r.kind, r.status, r.product_cents, r.service_cents, r.total_cents,
            r.issued_at::text AS issued_at, r.note,
            ${CANCELADA_EM} AS cancelled_at
       ${DE_RESERVAS}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/** Uma reserva pela chave — `undefined` = não existe NESTA empresa. */
export async function reservaPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDaReserva | undefined> {
  const { rows } = await cliente.query<LinhaDaReserva>(
    `SELECT r.id, r.order_id, o.number::text AS order_number,
            r.partner_id, pa.legal_name AS partner_name,
            r.kind, r.status, r.product_cents, r.service_cents, r.total_cents,
            r.issued_at::text AS issued_at, r.note,
            ${CANCELADA_EM} AS cancelled_at
       ${DE_RESERVAS}
      WHERE r.id = $1`,
    [id],
  )
  return rows[0]
}

// --- os FECHAMENTOS ---------------------------------------------------------

/** A whitelist de `/api/commissions/closings`. */
export const CAMPOS_DO_FECHAMENTO: MapaDeCampos = {
  periodStart: { coluna: 'c.period_start', variante: 'date' },
  periodEnd: { coluna: 'c.period_end', variante: 'date' },
  status: { coluna: 'c.status', variante: 'text', valores: ['open', 'closed'] },
  closedAt: { coluna: 'c.closed_at', variante: 'date' },
  totalCents: { coluna: 'ag.total_cents', variante: 'number' },
}

export type LinhaDoFechamentoDto = {
  id: string
  period_start: string
  period_end: string
  status: 'open' | 'closed'
  closed_at: string | null
  closed_by: string | null
  closed_by_name: string | null
  entry_count: string
  total_cents: string
}

/**
 * A contagem e a soma das linhas vêm de LATERAL, e não de duas subconsultas
 * correlacionadas.
 *
 * Não é gosto: `totalCents` está na whitelist de ordenação, e ordenar por uma
 * subconsulta correlacionada a faria rodar duas vezes por linha — uma para o
 * `ORDER BY` e outra para o `SELECT`. Com o LATERAL a agregação é uma só e tem
 * nome, que é o que a coluna do mapa aponta.
 */
const DE_FECHAMENTOS = `FROM commission_closings c
   LEFT JOIN employees e ON e.id = c.closed_by
   LEFT JOIN LATERAL (
     SELECT count(*) AS entry_count, coalesce(sum(en.amount_cents), 0) AS total_cents
       FROM commission_closing_entries en
      WHERE en.closing_id = c.id
   ) ag ON true`

export function recorteDeFechamentos(pedido: PedidoDeLista): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DO_FECHAMENTO,
    buscaEm: [],
    // O mais recente primeiro é o que a tela pergunta, mas a direção é do
    // cliente: o padrão aqui é o CAMPO, e `sortDesc` continua sendo dele.
    ordemPadrao: 'periodStart',
  })
}

export async function listarFechamentos(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDoFechamentoDto[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDoFechamentoDto & { total: string }>(
    `SELECT count(*) OVER () AS total,
            c.id, c.period_start::text AS period_start, c.period_end::text AS period_end,
            c.status, c.closed_at, c.closed_by, e.name AS closed_by_name,
            ag.entry_count, ag.total_cents
       ${DE_FECHAMENTOS}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

export async function fechamentoPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDoFechamentoDto | undefined> {
  const { rows } = await cliente.query<LinhaDoFechamentoDto>(
    `SELECT c.id, c.period_start::text AS period_start, c.period_end::text AS period_end,
            c.status, c.closed_at, c.closed_by, e.name AS closed_by_name,
            ag.entry_count, ag.total_cents
       ${DE_FECHAMENTOS}
      WHERE c.id = $1`,
    [id],
  )
  return rows[0]
}

// --- as LINHAS de um fechamento ---------------------------------------------

/** A whitelist de `/api/commissions/closings/{id}/entries`. */
export const CAMPOS_DA_LINHA: MapaDeCampos = {
  personName: { coluna: "coalesce(e.name, pa.legal_name, '')", variante: 'text' },
  amountCents: { coluna: 'en.amount_cents', variante: 'number' },
  baseCents: { coluna: 'en.base_cents', variante: 'number' },
  sourceNumber: { coluna: 'coalesce(o.number, ro.number)', variante: 'number' },
}

export type LinhaDaEntrada = {
  id: string
  employee_id: string | null
  partner_id: string | null
  person_name: string
  source_type: 'order' | 'technical_reserve'
  source_id: string
  source_number: string | null
  base_cents: string
  percent: number
  amount_cents: string
}

/**
 * O número da ORIGEM sai de dois caminhos, e nenhum deles é o id.
 *
 * `order` chega direto no documento; `technical_reserve` chega no documento DA
 * reserva — a reserva não tem número próprio, e o que a tela mostra é o pedido
 * que a gerou. As junções trazem `en.source_type` na condição de propósito: sem
 * ela, um id de reserva que por acaso fosse id de pedido casaria nos dois lados.
 */
const DE_LINHAS = `FROM commission_closing_entries en
   LEFT JOIN employees e  ON e.id  = en.employee_id
   LEFT JOIN partners  pa ON pa.id = en.partner_id
   LEFT JOIN orders o
     ON en.source_type = 'order'
    AND o.tenant_id = en.tenant_id AND o.id = en.source_id
   LEFT JOIN technical_reserves r
     ON en.source_type = 'technical_reserve'
    AND r.tenant_id = en.tenant_id AND r.id = en.source_id
   LEFT JOIN orders ro ON ro.tenant_id = r.tenant_id AND ro.id = r.order_id`

export function recorteDeLinhas(pedido: PedidoDeLista, closingId: string): Recorte {
  return recortar(pedido, {
    campos: CAMPOS_DA_LINHA,
    buscaEm: [],
    ordemPadrao: 'personName',
    fixas: (p) => [`en.closing_id = ${p.proximo(closingId)}`],
  })
}

export async function listarLinhas(
  cliente: PoolClient,
  recorte: Recorte,
): Promise<{ linhas: LinhaDaEntrada[]; total: number }> {
  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDaEntrada & { total: string }>(
    `SELECT count(*) OVER () AS total,
            en.id, en.employee_id, en.partner_id,
            coalesce(e.name, pa.legal_name, '') AS person_name,
            en.source_type, en.source_id,
            coalesce(o.number, ro.number)::text AS source_number,
            en.base_cents, en.percent, en.amount_cents
       ${DE_LINHAS}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

// --- a APURAÇÃO de um documento (o que a Reserva Técnica lança) --------------

export type LinhaDeItemDoDocumento = {
  product_group: string | null
  total_cents: string
  natureza: 'product' | 'service'
}

/**
 * Os itens de UM documento, com a natureza marcada.
 *
 * A separação existe porque a reserva sai quebrada em `productCents` e
 * `serviceCents` — é o que o legado guarda em `Ret_tec_luminaria`/`_materiais`/
 * `_servico`, e é o que `technical_reserves` pede com o `CHECK` de que o total é
 * a soma. Somar tudo e depois ratear daria outro número, porque o percentual é
 * por grupo e o serviço não tem grupo nenhum.
 */
export async function itensDoDocumento(
  cliente: PoolClient,
  orderId: string,
): Promise<LinhaDeItemDoDocumento[]> {
  const { rows } = await cliente.query<LinhaDeItemDoDocumento>(
    `SELECT i.product_group, i.total_cents, 'product' AS natureza
       FROM order_items i
      WHERE i.order_id = $1
      UNION ALL
     SELECT NULL AS product_group, s.total_cents, 'service' AS natureza
       FROM order_service_items s
      WHERE s.order_id = $1`,
    [orderId],
  )
  return rows
}

export type LinhaDoDocumento = {
  id: string
  number: string
  status: string
  discount_percent: number
  issued_at: string | null
}

export async function documentoPorId(
  cliente: PoolClient,
  id: string,
): Promise<LinhaDoDocumento | undefined> {
  const { rows } = await cliente.query<LinhaDoDocumento>(
    `SELECT o.id, o.number::text AS number, o.status, o.discount_percent,
            o.issued_at::text AS issued_at
       FROM orders o WHERE o.id = $1`,
    [id],
  )
  return rows[0]
}
