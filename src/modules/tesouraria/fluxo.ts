/**
 * O EXTRATO por conta e o FLUXO DE CAIXA realizado.
 *
 * ## O previsto não está aqui, e o motivo MUDOU — é dívida, não impedimento
 *
 * O trilho pede "realizado × previsto", com previsto = parcelas em aberto. A
 * #126 não podia entregá-lo: não havia tabela de título nem de parcela na `main`
 * de então. Agora há — `financial_installments` (`0071`), com `due_date`,
 * `amount_cents`, `settled_cents` e `status` GERADO. O previsto é uma segunda
 * consulta, agregando `amount_cents - settled_cents` por `due_date` das parcelas
 * ainda abertas, ao lado desta.
 *
 * Ela fica de fora AQUI porque este arquivo é o realizado e nada mais: casar as
 * duas grandezas é decisão de LEITURA — qual direção conta como entrada, se
 * parcela vencida e não paga aparece no mês dela ou no de hoje —, e essas
 * perguntas são da tela, que ainda não existe (o contrato não declara
 * tesouraria). Entregar a coluna somando zero seria pior que não entregá-la: uma
 * tela com previsto vazio é indistinguível de uma empresa sem nada a receber, e
 * ninguém abre chamado sobre um número que parece certo. A forma do realizado
 * não muda quando o previsto entrar.
 *
 * ## Saldo é CONTA, não coluna
 *
 * `bank_accounts` e `cash_registers` guardam `opening_balance_cents` e mais
 * nada: o saldo de hoje é a abertura mais a soma dos movimentos. A alternativa
 * — coluna de saldo mantida por delta — é cache, e cache precisa de quem o
 * reconcilie; o ADR-009 já paga essa conta uma vez em `product_tenant.stock_qty`
 * e a dívida está declarada lá. Aqui a soma é sobre índice
 * (`ix_cash_movements_extrato_*`, da `0065`) e a leitura é por período, não pela tabela
 * inteira.
 */

import type { PoolClient } from 'pg'
import { type ContaDeDinheiro, colunasDaConta } from './conta.ts'

export type Periodo = {
  /** `YYYY-MM-DD`, inclusivo nas duas pontas — é como o operador lê "de … até". */
  readonly de: string
  readonly ate: string
}

export type LinhaDoExtrato = {
  readonly id: string
  readonly dia: string
  readonly sentido: 'in' | 'out'
  readonly valorEmCentavos: number
  readonly descricao: string
  readonly conciliado: boolean
  readonly transferenciaId: string | null
}

export type Extrato = {
  readonly saldoAnteriorEmCentavos: number
  readonly linhas: readonly LinhaDoExtrato[]
  readonly saldoFinalEmCentavos: number
}

/**
 * A granularidade do fluxo. Vocabulário FECHADO porque ele entra no SQL como
 * texto: `date_trunc` não aceita parâmetro ligado no lugar do campo, então um
 * valor vindo do cliente ali seria interpolação de string — o mesmo motivo pelo
 * qual `SET LOCAL` não serve para o GUC da empresa (ver `contexto.ts`).
 */
export const GRANULARIDADES = { dia: 'day', mes: 'month' } as const
export type Granularidade = keyof typeof GRANULARIDADES

export type LinhaDoFluxo = {
  /** O primeiro dia do período agregado, `YYYY-MM-DD`. */
  readonly periodo: string
  readonly entradasEmCentavos: number
  readonly saidasEmCentavos: number
  readonly liquidoEmCentavos: number
}

/**
 * O extrato de uma conta no período, com o saldo que vinha de antes.
 *
 * Sem `WHERE tenant_id` em nenhuma das três consultas: quem recorta é a
 * política. O par de colunas é comparado com `IS NOT DISTINCT FROM` porque uma
 * delas é sempre nula.
 */
export async function extrato(
  cliente: PoolClient,
  conta: ContaDeDinheiro,
  periodo: Periodo,
): Promise<Extrato> {
  const colunas = colunasDaConta(conta)
  const chave = [colunas.bank_account_id, colunas.cash_register_id]

  const abertura = await saldoDeAbertura(cliente, conta)

  // O saldo anterior é a abertura mais tudo o que se moveu ANTES do primeiro dia
  // do período. Somar entrada e subtrair saída no SQL, e não no TypeScript, é o
  // que mantém a conta em `bigint` do lado do Postgres — number de JavaScript
  // perde inteiro exato acima de 2^53, e centavos chegam lá com R$ 90 trilhões.
  // Acima disso o valor volta como texto e quem o lê decide; a soma em si nunca
  // é feita em ponto flutuante.
  const { rows: anteriores } = await cliente.query<{ saldo: string }>(
    `SELECT coalesce(sum(CASE WHEN direction = 'in' THEN amount_cents ELSE -amount_cents END), 0)::text AS saldo
       FROM cash_movements
      WHERE bank_account_id  IS NOT DISTINCT FROM $1
        AND cash_register_id IS NOT DISTINCT FROM $2
        AND occurred_on < $3`,
    [...chave, periodo.de],
  )

  const { rows: linhas } = await cliente.query<{
    id: string
    dia: string
    direction: 'in' | 'out'
    amount_cents: string
    description: string
    conciliado: boolean
    transfer_id: string | null
  }>(
    `SELECT id, occurred_on::text AS dia, direction, amount_cents::text AS amount_cents,
            description, (reconciled_at IS NOT NULL) AS conciliado, transfer_id
       FROM cash_movements
      WHERE bank_account_id  IS NOT DISTINCT FROM $1
        AND cash_register_id IS NOT DISTINCT FROM $2
        AND occurred_on BETWEEN $3 AND $4
      ORDER BY occurred_on, created_at, id`,
    [...chave, periodo.de, periodo.ate],
  )

  const saldoAnterior = abertura + Number(anteriores[0]?.saldo ?? '0')
  const doPeriodo = linhas.reduce(
    (soma, l) => soma + (l.direction === 'in' ? Number(l.amount_cents) : -Number(l.amount_cents)),
    0,
  )

  return {
    saldoAnteriorEmCentavos: saldoAnterior,
    linhas: linhas.map((l) => ({
      id: l.id,
      dia: l.dia,
      sentido: l.direction,
      valorEmCentavos: Number(l.amount_cents),
      descricao: l.description,
      conciliado: l.conciliado,
      transferenciaId: l.transfer_id,
    })),
    saldoFinalEmCentavos: saldoAnterior + doPeriodo,
  }
}

/**
 * O fluxo de caixa REALIZADO da empresa, agregado por dia ou por mês.
 *
 * **Atravessa todas as contas da empresa de propósito** — é a pergunta "quanto
 * entrou e saiu no mês", e ela não é por conta. As transferências internas
 * aparecem dos dois lados e se cancelam no líquido, que é a leitura correta:
 * mover dinheiro do caixa para o banco não é entrada nem saída da empresa. Elas
 * NÃO são filtradas fora porque as colunas de entrada e saída existem para
 * mostrar movimento, e esconder metade de um par faria a soma das colunas parar
 * de bater com o extrato.
 */
export async function fluxoRealizado(
  cliente: PoolClient,
  periodo: Periodo,
  granularidade: Granularidade = 'mes',
): Promise<readonly LinhaDoFluxo[]> {
  const unidade = GRANULARIDADES[granularidade]

  const { rows } = await cliente.query<{
    periodo: string
    entradas: string
    saidas: string
  }>(
    `SELECT date_trunc('${unidade}', occurred_on)::date::text AS periodo,
            coalesce(sum(amount_cents) FILTER (WHERE direction = 'in'), 0)::text  AS entradas,
            coalesce(sum(amount_cents) FILTER (WHERE direction = 'out'), 0)::text AS saidas
       FROM cash_movements
      WHERE occurred_on BETWEEN $1 AND $2
      GROUP BY 1
      ORDER BY 1`,
    [periodo.de, periodo.ate],
  )

  return rows.map((r) => ({
    periodo: r.periodo,
    entradasEmCentavos: Number(r.entradas),
    saidasEmCentavos: Number(r.saidas),
    liquidoEmCentavos: Number(r.entradas) - Number(r.saidas),
  }))
}

async function saldoDeAbertura(cliente: PoolClient, conta: ContaDeDinheiro): Promise<number> {
  // O nome da tabela entra por interpolação porque nome de tabela não aceita
  // parâmetro ligado — e é seguro aqui pelo mesmo motivo que `GRANULARIDADES` é:
  // o valor sai de uma união fechada de dois literais, decidida pelo TIPO da
  // conta, e não de nada que o cliente escreveu. O `id` continua ligado.
  const tabela = conta.tipo === 'banco' ? 'bank_accounts' : 'cash_registers'
  const { rows } = await cliente.query<{ abertura: string }>(
    `SELECT opening_balance_cents::text AS abertura FROM ${tabela} WHERE id = $1`,
    [conta.id],
  )
  return Number(rows[0]?.abertura ?? '0')
}
