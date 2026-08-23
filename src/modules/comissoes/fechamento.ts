/**
 * O fechamento do período — o passo em que participação apurada vira dinheiro.
 *
 * ## A idempotência é do BANCO, e a chave é a do legado
 *
 * A issue #118 mediu a chave pronta e mandou não inventar outra: o título de RT
 * no Softlux é `contas_apagar` com `Tpd_codigo = 1004` (tipo RESERVADO — 1001 a
 * 1007 são excluídos da lista escolhível pelo usuário) e
 * `Ctp_cod_documento = Reserva_tecnica.Ret_codigo`. O par (tipo reservado, id do
 * lançamento) é a chave natural do refechamento.
 *
 * Aqui ela vive em `ux_commission_closing_entries_origem`, sobre
 * `(tenant_id, source_type, source_id, employee_id, partner_id)` — **sem o
 * `closing_id`, de propósito**. Fosse por fechamento, refechar o período com
 * datas um dia diferentes pagaria tudo de novo, e cada pagamento duplicado seria
 * legal para o banco.
 *
 * Guardar a idempotência em código (consultar antes de inserir) seria a versão
 * que passa em teste e falha em produção: entre o SELECT e o INSERT cabe outro
 * request. Quem responde é o índice único, dentro da transação do request.
 *
 * ## Este módulo não conhece HTTP
 *
 * Devolve resultado TIPADO — `ja-fechado`, `nada-a-fechar`, `fechado` — e quem
 * traduz para Problem Details é o handler, no dia em que o contrato publicar a
 * rota. Misturar as duas coisas aqui obrigaria a testar dinheiro através de uma
 * porta que ainda não existe.
 */

import type { PoolClient } from 'pg'
import { apurarPeriodo, type GanhoApurado, type Periodo } from './apuracao.ts'

/** O `source_type` da linha do fechamento — o "tipo de documento" do legado. */
export type OrigemDoGanho = 'order' | 'technical_reserve'

export type LinhaDoFechamento = {
  employeeId: string | null
  partnerId: string | null
  sourceType: OrigemDoGanho
  sourceId: string
  baseCents: bigint
  percent: number
  amountCents: bigint
}

export type ResultadoDoFechamento =
  | { tipo: 'fechado'; closingId: string; linhas: number; totalCents: bigint }
  /** O período já foi fechado. Refechar responde isto — nunca duplica título. */
  | { tipo: 'ja-fechado'; closingId: string; fechadoEm: string }
  /**
   * Não há o que fechar, e **não é erro**: período sem venda é o mês parado, não
   * pedido inválido. Criar um fechamento vazio deixaria o período travado para
   * quando o lançamento atrasado entrar.
   */
  | { tipo: 'nada-a-fechar' }
  /**
   * Alguma origem JÁ foi paga em outro fechamento — o índice único recusou.
   * Acontece quando períodos se sobrepõem, que é o acidente que a chave existe
   * para pegar. Nada é gravado: a transação do request desfaz tudo.
   */
  | { tipo: 'origem-ja-paga'; sourceId: string }

/**
 * As linhas que o fechamento gravaria, a partir do que a apuração devolveu.
 *
 * **Ganho zero não vira linha.** Participante com percentual zero (o atendente
 * que só responde pela venda, `is_principal` sem comissão) apareceria como título
 * de R$ 0,00 no contas a pagar — e o legado tem 1.212 lançamentos para 11.103
 * pedidos justamente porque nem toda participação vira pagamento.
 */
export function linhasDoFechamento(ganhos: readonly GanhoApurado[]): LinhaDoFechamento[] {
  return ganhos
    .filter((ganho) => ganho.valorCents > 0n)
    .map((ganho) => ({
      employeeId: ganho.employeeId,
      partnerId: ganho.partnerId,
      // A origem é o DOCUMENTO. `technical_reserve` entra quando o lançamento de
      // RT existe — ver `fecharPeriodo`, que dá preferência a ele: onde há RT
      // lançada, é ela que representa o combinado com o profissional, e o
      // documento sozinho pagaria por cima.
      sourceType: 'order' as const,
      sourceId: ganho.orderId,
      baseCents: ganho.baseCents,
      percent: ganho.percentualEfetivo,
      amountCents: ganho.valorCents,
    }))
}

const JA_EXISTE = `SELECT id, status, closed_at::text AS closed_at
                     FROM commission_closings
                    WHERE period_start = $1::date AND period_end = $2::date`

/**
 * **A empresa entra como PARÂMETRO.** O GUC `app.current_tenant` é emitido em um
 * lugar só (`src/core/tenancy/contexto.ts`); nomeá-lo aqui criaria um segundo
 * ponto de verdade sobre de quem é este fechamento, e `tests/arquitetura.test.ts`
 * reprova por isso. O RLS continua conferindo — o `WITH CHECK` recusa `$1` que
 * não seja a empresa declarada na transação.
 */
const CRIAR = `INSERT INTO commission_closings
                 (tenant_id, period_start, period_end, status, closed_at, closed_by)
               VALUES ($1, $2::date, $3::date, 'closed', now(), $4)
            RETURNING id`

const GRAVAR_LINHA = `INSERT INTO commission_closing_entries
                        (tenant_id, closing_id, employee_id, partner_id,
                         source_type, source_id, base_cents, percent, amount_cents)
                      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`

/** As RTs ATIVAS do período, por documento — quando existem, mandam. */
const RESERVAS = `SELECT r.id, r.order_id, r.partner_id, r.total_cents
                    FROM technical_reserves r
                    JOIN orders o ON o.tenant_id = r.tenant_id AND o.id = r.order_id
                   WHERE r.status = 'active'
                     AND o.status <> 'cancelled'
                     AND o.issued_at BETWEEN $1::date AND $2::date`

/** `23505` — violação de unicidade. É o índice de idempotência falando. */
const UNICIDADE = '23505'

/**
 * Fecha o período, uma vez.
 *
 * Roda DENTRO da transação do request, com a empresa já declarada — o mesmo
 * contrato de todo o resto do repositório. Se qualquer linha for recusada pelo
 * índice de origem, o chamador desfaz tudo: fechamento pela metade é pior que
 * fechamento nenhum, porque o segundo tentaria completar e o índice recusaria o
 * que já entrou.
 */
export async function fecharPeriodo(
  cliente: PoolClient,
  empresa: string,
  periodo: Periodo,
  fechadoPor: string | null,
): Promise<ResultadoDoFechamento> {
  const existente = await cliente.query<{ id: string; status: string; closed_at: string | null }>(
    JA_EXISTE,
    [periodo.de, periodo.ate],
  )
  const anterior = existente.rows[0]
  if (anterior && anterior.status === 'closed') {
    return { tipo: 'ja-fechado', closingId: anterior.id, fechadoEm: anterior.closed_at ?? '' }
  }

  const ganhos = await apurarPeriodo(cliente, periodo)
  const linhas = linhasDoFechamento(ganhos)

  // **Onde há RT lançada, a origem é ela.** É o que a #118 mediu: a participação
  // é registrada em quase todo documento (34.666/34.136), mas só 10,9% viraram
  // `Reserva_tecnica` — o lançamento é o ato humano que diz "isto vira dinheiro".
  // Trocar a origem, e não somar as duas, é o que impede o profissional de
  // receber duas vezes pelo mesmo documento.
  const reservas = await cliente.query<{
    id: string
    order_id: string
    partner_id: string
    total_cents: string
  }>(RESERVAS, [periodo.de, periodo.ate])

  const porDocumentoEProfissional = new Map(
    reservas.rows.map((r) => [`${r.order_id}:${r.partner_id}`, r]),
  )
  for (const linha of linhas) {
    if (linha.partnerId === null) continue
    const reserva = porDocumentoEProfissional.get(`${linha.sourceId}:${linha.partnerId}`)
    if (!reserva) continue
    linha.sourceType = 'technical_reserve'
    linha.sourceId = reserva.id
    // O valor passa a ser o do LANÇAMENTO, não o da apuração: a RT é o combinado
    // que alguém conferiu e assinou. Divergência entre os dois é informação, e
    // aparece na consulta de ganhos ao lado do valor apurado.
    linha.amountCents = BigInt(reserva.total_cents)
  }

  if (linhas.length === 0) return { tipo: 'nada-a-fechar' }

  const criado = await cliente.query<{ id: string }>(CRIAR, [
    empresa,
    periodo.de,
    periodo.ate,
    fechadoPor,
  ])
  const closingId = (criado.rows[0] as { id: string }).id

  let totalCents = 0n
  for (const linha of linhas) {
    try {
      await cliente.query(GRAVAR_LINHA, [
        empresa,
        closingId,
        linha.employeeId,
        linha.partnerId,
        linha.sourceType,
        linha.sourceId,
        linha.baseCents.toString(),
        linha.percent,
        linha.amountCents.toString(),
      ])
    } catch (erro) {
      if ((erro as { code?: string }).code === UNICIDADE) {
        return { tipo: 'origem-ja-paga', sourceId: linha.sourceId }
      }
      throw erro
    }
    totalCents += linha.amountCents
  }

  return { tipo: 'fechado', closingId, linhas: linhas.length, totalCents }
}
