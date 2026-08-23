/**
 * O elo entre o PERFIL (cadastro) e o DOCUMENTO (congelado).
 *
 * O perfil diz quanto uma pessoa costuma ganhar; o documento guarda quanto ela
 * ganhou NESTE. São duas coisas, e a distância entre elas é a razão de metade da
 * `0044` existir: perfil editado hoje não pode reescrever apuração de ontem.
 *
 * O legado faz o mesmo, e é por isso que `VendaIndicacaoGrupProd` tem 232.415
 * linhas contra 7.569 de `IndicacaoGrupProd` — a cópia por documento é 30× o
 * cadastro. Quem só guardasse o cadastro teria uma tabela pequena e um relatório
 * que muda de valor sozinho.
 */

import type { PoolClient } from 'pg'

export type PapelNaVenda = 'attendant' | 'professional'

export type PessoaDaParticipacao =
  | { papel: 'attendant'; employeeId: string }
  | { papel: 'professional'; partnerId: string }

export type ParticipacaoCriada = {
  participantId: string
  /** Quantas faixas o perfil trouxe para dentro do documento. */
  faixas: number
}

/**
 * **A empresa entra como PARÂMETRO, e não lida do GUC.** O predicado das
 * políticas nomeia `app.current_tenant`, mas quem o emite é o ponto único
 * (`src/core/tenancy/contexto.ts`) — repetir o nome aqui criaria um segundo lugar
 * que sabe de quem é o trabalho, e `tests/arquitetura.test.ts` reprova por isso.
 * O valor vem da borda, que já provou vínculo e papel antes de chegar aqui.
 */
const CRIAR_PARTICIPANTE = `
  INSERT INTO order_participants
    (tenant_id, order_id, role, employee_id, partner_id, percent, is_principal, valid_from)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date)
  RETURNING id`

/**
 * A cópia das faixas, em UMA instrução.
 *
 * `INSERT … SELECT` e não um laço de `INSERT`: a leitura e a escrita acontecem na
 * mesma transação e sob a mesma política, então o congelamento é atômico com a
 * criação do participante. Um laço deixaria a janela em que o perfil muda no meio
 * da cópia — e o documento sairia com metade de cada versão.
 *
 * **Só faixas COM grupo entram.** A faixa geral do perfil (`product_group IS
 * NULL`) vira o `percent` do participante, que é onde o percentual geral mora no
 * documento — copiá-la também para `order_participant_tiers` a faria concorrer
 * com ela mesma no desempate.
 */
const CONGELAR_FAIXAS = `
  INSERT INTO order_participant_tiers
    (tenant_id, participant_id, product_group, operator, discount_percent, percent)
  SELECT t.tenant_id, $1, t.product_group, t.operator, t.discount_percent, t.percent
    FROM commission_tiers t
   WHERE t.active
     AND t.product_group IS NOT NULL
     AND t.employee_id IS NOT DISTINCT FROM $2
     AND t.partner_id  IS NOT DISTINCT FROM $3`

/** O percentual geral do perfil, se houver — a faixa sem grupo. */
const PERCENTUAL_GERAL = `
  SELECT percent
    FROM commission_tiers
   WHERE active
     AND product_group IS NULL
     AND employee_id IS NOT DISTINCT FROM $1
     AND partner_id  IS NOT DISTINCT FROM $2
   ORDER BY updated_at DESC
   LIMIT 1`

/**
 * Põe uma pessoa no documento, com o percentual e as faixas do perfil dela.
 *
 * `percentualExplicito` ganha do perfil quando vem — é o operador dizendo "nesta
 * venda é 3%". O que ele NÃO pode fazer é escolher as faixas: elas saem do
 * cadastro, que é dado da empresa, e não do corpo do request. Percentual vindo do
 * cliente sobre o próprio ganho é afirmação, não fato; aqui ele só entra porque a
 * borda já provou que quem pede tem papel de ESCRITA nesta empresa.
 */
export async function porParticipante(
  cliente: PoolClient,
  empresa: string,
  orderId: string,
  pessoa: PessoaDaParticipacao,
  opcoes: {
    percentualExplicito?: number
    principal?: boolean
    vigenteDe?: string | null
  } = {},
): Promise<ParticipacaoCriada> {
  const employeeId = pessoa.papel === 'attendant' ? pessoa.employeeId : null
  const partnerId = pessoa.papel === 'professional' ? pessoa.partnerId : null

  let percentual = opcoes.percentualExplicito
  if (percentual === undefined) {
    const geral = await cliente.query<{ percent: number }>(PERCENTUAL_GERAL, [
      employeeId,
      partnerId,
    ])
    // Sem perfil e sem percentual explícito, a pessoa entra com ZERO — participar
    // do documento e ganhar são coisas diferentes, e o atendente que só responde
    // pela venda é o caso comum disso. Ganho zero não vira linha no fechamento.
    percentual = geral.rows[0]?.percent ?? 0
  }

  const criado = await cliente.query<{ id: string }>(CRIAR_PARTICIPANTE, [
    empresa,
    orderId,
    pessoa.papel,
    employeeId,
    partnerId,
    percentual,
    opcoes.principal ?? false,
    opcoes.vigenteDe ?? null,
  ])
  const participantId = (criado.rows[0] as { id: string }).id

  const faixas = await cliente.query(CONGELAR_FAIXAS, [participantId, employeeId, partnerId])
  return { participantId, faixas: faixas.rowCount ?? 0 }
}
