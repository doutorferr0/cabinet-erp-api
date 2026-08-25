/**
 * As SETE operações da tesouraria — o extrato, o lançamento manual, a
 * conciliação, a transferência e as três listas de apoio.
 *
 * | pedido | resposta | quem decide |
 * | --- | --- | --- |
 * | sem empresa ativa, em LISTA | `{rows:[],total:0}` | o contrato |
 * | sem empresa ativa, em ESCRITA | **409** | a borda |
 * | destino ausente ou duplicado | **400** com `fields[]` | `destino.ts` |
 * | data em período fechado | **409** `periodo-fechado` | `fechamento.ts` |
 * | conciliar duas vezes | **409** `movimento-ja-conciliado` | `movimento.ts` |
 *
 * ## As três listas de apoio são SÓ LEITURA, e a ausência é declarada
 *
 * O cadastro de banco, agência, conta, caixa e espécie é o menu `Tabelas →
 * Financeiro`, que é trilho próprio. Publicá-lo aqui por conveniência criaria a
 * escrita antes de existir a decisão de quem pode escrever — e a linha delas em
 * `classificacao.ts` nasce em `PERMISSAO_RESERVADA` exatamente por isso.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { naoEncontrado, semEmpresaAtiva } from '../../core/http/problema.ts'
import type { PedidoDeLista } from '../../core/listagem/consulta.ts'
import {
  type FiltroDoExtrato,
  type LinhaDaConta,
  type LinhaDoCaixa,
  type LinhaDoModo,
  type LinhaDoMovimento,
  listarCaixas,
  listarContas,
  listarModos,
  listarMovimentos,
  movimentoPorId,
  movimentosDaTransferencia,
  recorteDasContas,
  recorteDoExtrato,
  recorteDosCaixas,
  recorteDosModos,
} from './consulta.ts'
import { conferirDestino } from './destino.ts'
import {
  conciliar,
  conferirCentroDeCusto,
  conferirContaAtiva,
  conferirContaContabil,
  lancarMovimento,
} from './movimento.ts'
import { transferir } from './transferencia.ts'

/** O corpo de `CashMovementWriteRequest`. */
type CorpoDoMovimento = {
  bankAccountId?: string | null
  cashRegisterId?: string | null
  direction?: string | null
  amountCents?: number | null
  occurredOn?: string | null
  chartAccountId?: string | null
  costCenterId?: string | null
  description?: string | null
}

/** O corpo de `CashTransferRequest`. */
type CorpoDaTransferencia = {
  occurredOn?: string | null
  amountCents?: number | null
  description?: string | null
  fromBankAccountId?: string | null
  fromCashRegisterId?: string | null
  toBankAccountId?: string | null
  toCashRegisterId?: string | null
}

type FiltroAtivo = { active?: boolean; usableInSettlement?: boolean }

export function rotasDeTesouraria(): Record<string, RouteHandlerMethod> {
  return {
    ListCashMovements: async (req, reply) => {
      // O recorte antes da conexão, como em toda listagem daqui: `sortBy` fora
      // da whitelist e o par de contas duplicado são 400 mesmo sem empresa
      // ativa, senão o mesmo pedido errado responderia 400 numa sessão e 200
      // vazio na outra.
      const recorte = recorteDoExtrato(req.query as PedidoDeLista, req.query as FiltroDoExtrato)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarMovimentos(req.db, recorte)
      return reply.send({ rows: linhas.map(movimentoParaDto), total })
    },

    CreateCashMovement: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDoMovimento

      const destino = conferirDestino(corpo, 'bankAccountId', 'cashRegisterId')
      await conferirContaAtiva(cliente, destino)
      await conferirContaContabil(cliente, corpo.chartAccountId)
      await conferirCentroDeCusto(cliente, corpo.costCenterId)

      const gravado = await lancarMovimento(cliente, empresa, {
        destino,
        direction: corpo.direction === 'out' ? 'out' : 'in',
        amountCents: corpo.amountCents ?? 0,
        occurredOn: corpo.occurredOn ?? (await hojeNoBanco(cliente)),
        description: corpo.description ?? '',
        // **Só `manual` entra por aqui**, e o tipo somado de `OrigemDoMovimento`
        // é o que impede o handler de escolher outro: transferência nasce no
        // caminho dela e baixa nasce na quitação. Aceitar os dois aqui deixaria
        // existir transferência de uma perna só e baixa sem parcela.
        origem: { tipo: 'manual' },
        chartAccountId: corpo.chartAccountId ?? null,
        costCenterId: corpo.costCenterId ?? null,
        employeeId: req.session.employeeId,
      })
      const movimento = await movimentoPorId(cliente, gravado.id)
      if (movimento === undefined) throw new Error('movimento recém-criado não foi encontrado')
      return reply.code(201).send(movimentoParaDto(movimento))
    },

    ReconcileCashMovement: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const { id } = req.params as { id: string }

      // 404 antes do `UPDATE` condicional: sem ele, movimento de outra empresa e
      // movimento já conciliado sairiam com o mesmo 409, e o operador iria
      // procurar quem conciliou uma linha que ele nunca teve.
      if ((await movimentoPorId(cliente, id)) === undefined) {
        throw naoEncontrado('Movimento não encontrado.')
      }
      await conciliar(cliente, id, req.session.employeeId)

      const depois = await movimentoPorId(cliente, id)
      if (depois === undefined) throw new Error('movimento recém-conciliado não foi encontrado')
      return reply.send(movimentoParaDto(depois))
    },

    CreateCashTransfer: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDaTransferencia

      // Os dois pares conferidos com o NOME do lado no erro: um `fields[]` que
      // não dissesse qual ponta falhou mandaria o operador adivinhar.
      const origem = conferirDestino(
        { bankAccountId: corpo.fromBankAccountId, cashRegisterId: corpo.fromCashRegisterId },
        'fromBankAccountId',
        'fromCashRegisterId',
      )
      const destino = conferirDestino(
        { bankAccountId: corpo.toBankAccountId, cashRegisterId: corpo.toCashRegisterId },
        'toBankAccountId',
        'toCashRegisterId',
      )

      const transferencia = await transferir(cliente, empresa, {
        origem,
        destino,
        amountCents: corpo.amountCents ?? 0,
        occurredOn: corpo.occurredOn ?? (await hojeNoBanco(cliente)),
        description: corpo.description ?? '',
        employeeId: req.session.employeeId,
      })
      const movimentos = await movimentosDaTransferencia(cliente, transferencia.id)
      return reply.code(201).send({
        id: transferencia.id,
        occurredOn: transferencia.occurredOn,
        amountCents: transferencia.amountCents,
        description: transferencia.description,
        movements: movimentos.map(movimentoParaDto),
      })
    },

    ListBankAccounts: async (req, reply) => {
      const recorte = recorteDasContas(
        req.query as PedidoDeLista,
        (req.query as FiltroAtivo).active,
      )
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })
      const { linhas, total } = await listarContas(req.db, recorte)
      return reply.send({ rows: linhas.map(contaParaDto), total })
    },

    ListCashRegisters: async (req, reply) => {
      const recorte = recorteDosCaixas(
        req.query as PedidoDeLista,
        (req.query as FiltroAtivo).active,
      )
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })
      const { linhas, total } = await listarCaixas(req.db, recorte)
      return reply.send({ rows: linhas.map(caixaParaDto), total })
    },

    ListPaymentModes: async (req, reply) => {
      const filtro = req.query as FiltroAtivo
      const recorte = recorteDosModos(
        req.query as PedidoDeLista,
        filtro.active,
        filtro.usableInSettlement,
      )
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })
      const { linhas, total } = await listarModos(req.db, recorte)
      return reply.send({ rows: linhas.map(modoParaDto), total })
    },
  }
}

// --- DTOs ---------------------------------------------------------------------

function movimentoParaDto(linha: LinhaDoMovimento): unknown {
  return {
    id: linha.id,
    // A tela não deveria ter de olhar qual dos dois ids veio preenchido para
    // saber de que espécie é a linha.
    accountKind: linha.bank_account_id !== null ? 'bank' : 'cash',
    accountName: linha.account_name,
    bankAccountId: linha.bank_account_id,
    cashRegisterId: linha.cash_register_id,
    direction: linha.direction,
    amountCents: Number(linha.amount_cents),
    occurredOn: linha.occurred_on,
    chartAccountId: linha.chart_account_id,
    costCenterId: linha.cost_center_id,
    description: linha.description,
    sourceType: linha.source_type,
    sourceId: linha.source_id,
    sourceNumber: linha.source_number,
    transferId: linha.transfer_id,
    reconciledAt: linha.reconciled_at,
    createdAt: linha.created_at,
  }
}

function contaParaDto(linha: LinhaDaConta): unknown {
  return {
    id: linha.id,
    name: linha.name,
    bankId: linha.bank_id,
    bankCode: linha.bank_code,
    bankName: linha.bank_name,
    branchId: linha.branch_id,
    branchNumber: linha.branch_number,
    number: linha.number,
    digit: linha.digit,
    kind: linha.kind,
    openingBalanceCents: Number(linha.opening_balance_cents),
    active: linha.active,
  }
}

function caixaParaDto(linha: LinhaDoCaixa): unknown {
  return {
    id: linha.id,
    code: linha.code,
    name: linha.name,
    openingBalanceCents: Number(linha.opening_balance_cents),
    active: linha.active,
  }
}

function modoParaDto(linha: LinhaDoModo): unknown {
  return {
    id: linha.id,
    code: linha.code,
    name: linha.name,
    adminFeePercent: linha.admin_fee_percent,
    termDays: linha.term_days,
    fixedDay: linha.fixed_day,
    usableInSettlement: linha.usable_in_settlement,
    active: linha.active,
  }
}

/**
 * O dia do BANCO, e não o do processo — a mesma razão de `baixa.ts`: a
 * comparação com `closed_through` é sobre o dia de caixa, e `new Date()` daria o
 * dia do container.
 */
async function hojeNoBanco(cliente: PoolClient): Promise<string> {
  const { rows } = await cliente.query<{ hoje: string }>('SELECT CURRENT_DATE::text AS hoje')
  const hoje = rows[0]?.hoje
  if (hoje === undefined) throw new Error('o banco não devolveu CURRENT_DATE')
  return hoje
}

function exigirCliente(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}
