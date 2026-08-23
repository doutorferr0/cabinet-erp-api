/**
 * A apuração: o que cada pessoa ganhou num período, calculado NO SERVIDOR.
 *
 * Nenhuma consulta aqui escreve `WHERE tenant_id`. As seis tabelas da `0044`
 * estão sob `FORCE ROW LEVEL SECURITY`, e quem recorta é a política sobre a
 * empresa que a borda declarou na transação deste request — ponto ÚNICO em
 * `src/core/tenancy/contexto.ts`.
 *
 * ## Por que o percentual NUNCA vem do cliente
 *
 * Percentual vindo do corpo do request é afirmação do cliente sobre o próprio
 * ganho. É a mesma família do papel que a borda tira da consulta de vínculo e não
 * do cookie: a sessão guarda id, nunca poder. Aqui, tudo o que entra na conta —
 * base, percentual, faixa, desconto — sai de linha gravada; o chamador só escolhe
 * o PERÍODO.
 *
 * ## Sobre venda FECHADA
 *
 * `status <> 'cancelled'` é o que hoje significa "fechada", e é medida, não
 * escolha: `orders.status` só tem `active` e `cancelled` na `main` (`0016`). O
 * ciclo do documento (`POST /api/orders/{id}/conclude`) já existe no contrato do
 * web e entra por outro trilho — quando `concluded` chegar à `main`, é ESTA linha
 * que muda, e o teste `apura só venda não cancelada` é quem cobra a mudança.
 */

import type { PoolClient } from 'pg'
import {
  type ApuracaoDeParticipante,
  apurarParticipante,
  ehOperador,
  type Faixa,
  type ItemApurado,
} from './faixas.ts'

export type Periodo = {
  /** `YYYY-MM-DD`, inclusive. */
  de: string
  /** `YYYY-MM-DD`, inclusive — o legado chama de `dataFinal`. */
  ate: string
}

export type GanhoApurado = ApuracaoDeParticipante & {
  orderId: string
  orderNumber: string
  participantId: string
  papel: 'attendant' | 'professional'
  employeeId: string | null
  partnerId: string | null
  /** O nome que o relatório mostra — colaborador ou parceiro, o que houver. */
  nome: string
  descontoDaVenda: number
}

type LinhaDeParticipante = {
  participant_id: string
  order_id: string
  order_number: string
  role: 'attendant' | 'professional'
  employee_id: string | null
  partner_id: string | null
  nome: string
  percent: number
  discount_percent: number
}

type LinhaDeItem = {
  participant_id: string
  product_group: string | null
  total_cents: string
}

type LinhaDeFaixa = {
  participant_id: string
  product_group: string
  operator: string
  discount_percent: number
  percent: number
}

/**
 * Os participantes de todo documento não cancelado emitido no período.
 *
 * **O desconto que o operador compara é o do DOCUMENTO** (`orders.discount_percent`),
 * e não o da linha. É o que `sql-por-tela.sql:169` mede no legado: a consulta que
 * casa as faixas com a venda puxa `Venda.Ven_DescontoPorc`, coluna do cabeçalho.
 * Usar o desconto da linha faria a mesma venda pagar percentuais diferentes por
 * item por dois motivos ao mesmo tempo (grupo e desconto), e nenhum relatório
 * conseguiria explicar o número.
 */
const PARTICIPANTES = `
  SELECT p.id AS participant_id, p.order_id, o.number AS order_number, p.role,
         p.employee_id, p.partner_id,
         COALESCE(e.name, pa.legal_name, '') AS nome,
         p.percent, o.discount_percent
    FROM order_participants p
    JOIN orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
    LEFT JOIN employees e ON e.id = p.employee_id
    LEFT JOIN partners  pa ON pa.id = p.partner_id
   WHERE o.status <> 'cancelled'
     AND o.issued_at BETWEEN $1::date AND $2::date
   ORDER BY o.number, p.role, nome`

/**
 * As linhas que formam a base: produto e serviço, do MESMO documento.
 *
 * `UNION ALL` e não duas consultas porque a base da participação é o documento
 * inteiro — o legado quebra o VALOR por natureza (`Ret_tec_luminaria` /
 * `_materiais` / `_servico`), e é exatamente isso que `technical_reserves` guarda
 * em `product_cents`/`service_cents`. Quem apura precisa das duas metades juntas,
 * cada uma sabendo de onde veio.
 *
 * **Serviço não tem `product_group`** (`0034` não deu a coluna a ele), então cai
 * no percentual geral. É o desenho, não omissão: as faixas do legado vivem em
 * `…GrupProd`, tabelas que só o produto alcança.
 */
const ITENS = `
  SELECT p.id AS participant_id, i.product_group, i.total_cents
    FROM order_participants p
    JOIN orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
    JOIN order_items i ON i.tenant_id = p.tenant_id AND i.order_id = p.order_id
   WHERE o.status <> 'cancelled'
     AND o.issued_at BETWEEN $1::date AND $2::date
   UNION ALL
  SELECT p.id AS participant_id, NULL AS product_group, s.total_cents
    FROM order_participants p
    JOIN orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
    JOIN order_service_items s ON s.tenant_id = p.tenant_id AND s.order_id = p.order_id
   WHERE o.status <> 'cancelled'
     AND o.issued_at BETWEEN $1::date AND $2::date`

/**
 * As faixas CONGELADAS no documento — nunca as do perfil.
 *
 * Ler `commission_tiers` aqui seria o defeito que o congelamento existe para
 * evitar: mudar o percentual de uma arquiteta hoje reescreveria o que ela ganhou
 * em janeiro, e o relatório de um período já pago mudaria de valor sozinho.
 */
const FAIXAS = `
  SELECT t.participant_id, t.product_group, t.operator, t.discount_percent, t.percent
    FROM order_participant_tiers t
    JOIN order_participants p ON p.tenant_id = t.tenant_id AND p.id = t.participant_id
    JOIN orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
   WHERE o.status <> 'cancelled'
     AND o.issued_at BETWEEN $1::date AND $2::date`

export async function apurarPeriodo(
  cliente: PoolClient,
  periodo: Periodo,
): Promise<GanhoApurado[]> {
  const argumentos = [periodo.de, periodo.ate]
  const [participantes, itens, faixas] = await Promise.all([
    cliente.query<LinhaDeParticipante>(PARTICIPANTES, argumentos),
    cliente.query<LinhaDeItem>(ITENS, argumentos),
    cliente.query<LinhaDeFaixa>(FAIXAS, argumentos),
  ])

  const itensPor = new Map<string, ItemApurado[]>()
  for (const linha of itens.rows) {
    const lista = itensPor.get(linha.participant_id) ?? []
    lista.push({ productGroup: linha.product_group, totalCents: BigInt(linha.total_cents) })
    itensPor.set(linha.participant_id, lista)
  }

  const faixasPor = new Map<string, Faixa[]>()
  for (const linha of faixas.rows) {
    // O `CHECK` da migração já fecha o vocabulário; a guarda aqui é para o
    // TIPO, não para o dado — sem ela, `operator` entraria como `string` no
    // motor e o `switch` exaustivo pararia de ser exaustivo.
    if (!ehOperador(linha.operator)) continue
    const lista = faixasPor.get(linha.participant_id) ?? []
    lista.push({
      productGroup: linha.product_group,
      operador: linha.operator,
      descontoDaFaixa: linha.discount_percent,
      percentual: linha.percent,
    })
    faixasPor.set(linha.participant_id, lista)
  }

  return participantes.rows.map((linha) => {
    const apuracao = apurarParticipante(
      itensPor.get(linha.participant_id) ?? [],
      faixasPor.get(linha.participant_id) ?? [],
      linha.discount_percent,
      linha.percent,
    )
    return {
      ...apuracao,
      orderId: linha.order_id,
      orderNumber: linha.order_number,
      participantId: linha.participant_id,
      papel: linha.role,
      employeeId: linha.employee_id,
      partnerId: linha.partner_id,
      nome: linha.nome,
      descontoDaVenda: linha.discount_percent,
    }
  })
}

export type GanhoPorPessoa = {
  employeeId: string | null
  partnerId: string | null
  nome: string
  papel: 'attendant' | 'professional'
  baseCents: bigint
  valorCents: bigint
  documentos: number
}

/**
 * O mesmo período, somado por PESSOA — o que a consulta de ganhos mostra.
 *
 * A soma é dos valores JÁ arredondados por documento, e não do arredondamento da
 * soma. É a mesma escolha do orçamento: o documento é o que a pessoa confere, e
 * o total tem de bater com a lista que ela está olhando.
 */
export function somarPorPessoa(ganhos: readonly GanhoApurado[]): GanhoPorPessoa[] {
  const porPessoa = new Map<string, GanhoPorPessoa>()

  for (const ganho of ganhos) {
    const chave = `${ganho.papel}:${ganho.employeeId ?? ''}:${ganho.partnerId ?? ''}`
    const atual = porPessoa.get(chave)
    if (atual) {
      atual.baseCents += ganho.baseCents
      atual.valorCents += ganho.valorCents
      atual.documentos += 1
      continue
    }
    porPessoa.set(chave, {
      employeeId: ganho.employeeId,
      partnerId: ganho.partnerId,
      nome: ganho.nome,
      papel: ganho.papel,
      baseCents: ganho.baseCents,
      valorCents: ganho.valorCents,
      documentos: 1,
    })
  }

  return [...porPessoa.values()].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
}
