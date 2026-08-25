/**
 * O GRAFO DE UMA EMPRESA — a parte da semeadura que a base não alcança.
 *
 * `semear-dev.ts` deixa o grupo de pé: organização, empresas, colaborador com
 * senha, lookups e catálogo. Daí para frente TUDO nascia vazio — orçamento,
 * pedido, tarefa, a fazer, CRM, planner, atividade e kardex. O front está
 * ligando tela por tela ao backend real, e tela ligada contra tabela vazia é
 * indistinguível de tela quebrada: quem liga não sabe se não veio dado porque
 * não há dado ou porque a consulta erra. Este arquivo fecha essa dúvida.
 *
 * ## Não é volume, é BORDA
 *
 * O que interessa aqui não é ter cem linhas — é ter as linhas que a tela erra:
 *
 * - **orçamento com dois ambientes e desconto**, no modo `product`, e um segundo
 *   no modo `general` com o desconto no teto de 10% do legado. Os dois modos têm
 *   aritmética diferente e o front mostra os dois no mesmo lugar.
 * - **pedido convertido de orçamento**, com `quoteId` apontando para trás e o
 *   total CONGELADO — mais um pedido lançado direto, com `quoteId` nulo. É o par
 *   que prova que converter é copiar, e não trocar a letra do registro.
 * - **atividade nos QUATRO alvos** do contrato (`partner`, `quote`,
 *   `opportunity`, `purchaseOrder`), cada uma apontando para um registro que
 *   EXISTE — é o que a API passou a exigir na #23.
 * - **movimento de estoque em variante SEM PREÇO**, que é o caso em que a linha
 *   de `product_tenant` nasce do kardex e não da precificação (decisão do user
 *   de 2026-08-18, implementada em `src/modules/estoque/rotas.ts`).
 *
 * Some a isso o que o resumo do dashboard soma: pedido no mês corrente E no mês
 * anterior (senão a comparação sai 0 contra 0), orçamento vencendo dentro de sete
 * dias, item abaixo do estoque mínimo e atividade `meeting` com data — as duas
 * fontes da agenda.
 *
 * ## Aritmética IMPORTADA, nunca recalculada à mão
 *
 * `total_cents` sai de `calcularTotais`, o mesmo código que o handler usa. Somar
 * na mão aqui daria um banco de dev onde o total do orçamento não bate com o que
 * a API devolveria ao gravar o MESMO documento — e o front passaria a semana
 * caçando um defeito que é da semeadura.
 *
 * ## Datas em SQL, não em JavaScript
 *
 * Toda data relativa é `CURRENT_DATE ± n` calculada pelo Postgres, porque é o
 * relógio que o resumo do dashboard usa (`date_trunc('month', CURRENT_DATE)`).
 * Calcular em JS e gravar string abriria a divergência de fuso na virada do mês:
 * às 22h de 31/08 em Brasília o `toISOString()` já diz 01/09, e o pedido
 * "do mês corrente" nasceria no mês seguinte.
 *
 * ## Idempotente por PROCURA
 *
 * Como a base: cada linha é procurada por uma chave estável e natural antes de
 * ser inserida — `folder_number` no documento, nome no funil, título na tarefa.
 * Rodar duas vezes não duplica; rodar sobre um banco meio semeado completa o que
 * falta em vez de brigar com o que já está lá.
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  calcularTotais,
  type ItemParaCalculo,
  type ModoDeDesconto,
} from '../../modules/orcamento/calculo.ts'

/** 1% na escala de desconto do contrato — quatro casas implícitas. */
const UM_PORCENTO = 10_000

/** Uma variante do catálogo, já com o preço DESTA empresa (ou sem nenhum). */
export type VarianteDaEmpresa = {
  id: string
  produtoCode: string
  descricao: string
  acabamento: string
  tamanho: string
  /** `null` quando a empresa nunca precificou — o caso que o kardex resolve. */
  precoCents: number | null
}

export type ParceirosDoGrupo = {
  cliente: string
  clienteSecundario: string
  fornecedor: string
  profissional: string
}

/**
 * `completo` recebe o grafo inteiro com as bordas; `enxuto` recebe uma cópia
 * menor e com outros nomes. A diferença é de propósito: duas empresas com o
 * mesmo conteúdo não provam isolamento nenhum na tela — provam que a tela
 * ignora a empresa ativa.
 */
export type Perfil = 'completo' | 'enxuto'

export type ContextoDaEmpresa = {
  empresaId: string
  code: string
  colaboradorId: string
  parceiros: ParceirosDoGrupo
  variantes: VarianteDaEmpresa[]
  perfil: Perfil
}

export type ResumoDaEmpresa = {
  orcamentos: number
  pedidos: number
  tarefas: number
  aFazer: number
  oportunidades: number
  atividades: number
  movimentos: number
  itensDePlano: number
  /** Títulos financeiros (a pagar + a receber) semeados nesta empresa. */
  titulos: number
  /** Linhas de extrato — as baixas e o lançamento manual. */
  lancamentos: number
}

/**
 * Tudo numa transação só, com a empresa declarada uma vez.
 *
 * Semeadura pela metade é pior que banco vazio: a tela mostra orçamento sem
 * item, ou pedido apontando para orçamento que não existe, e quem liga a tela
 * gasta o dia atrás de um defeito que é do dado.
 */
export async function semearGrafoDaEmpresa(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
): Promise<ResumoDaEmpresa> {
  const orcamentos = await orcamentosDaEmpresa(cliente, ctx)
  const pedidos = await pedidosDaEmpresa(cliente, ctx, orcamentos)
  const crm = await crmDaEmpresa(cliente, ctx, orcamentos)
  const plano = await planoDaEmpresa(cliente, ctx)
  const tarefas = await tarefasDaEmpresa(cliente, ctx)
  const atividades = await atividadesDaEmpresa(cliente, ctx, orcamentos, pedidos, crm)
  const movimentos = await estoqueDaEmpresa(cliente, ctx)
  const financeiro = await financeiroDaEmpresa(cliente, ctx)

  return {
    orcamentos: orcamentos.length,
    pedidos: pedidos.length,
    tarefas: tarefas.tarefas,
    aFazer: tarefas.aFazer,
    oportunidades: crm.oportunidades.length,
    atividades,
    movimentos,
    itensDePlano: plano,
    titulos: financeiro.titulos,
    lancamentos: financeiro.lancamentos,
  }
}

// -----------------------------------------------------------------------------
// Financeiro e tesouraria
// -----------------------------------------------------------------------------

/**
 * O que as quinze telas do financeiro precisam ver para NÃO abrirem vazias.
 *
 * **É o defeito que esta semente inteira existe para evitar**, e no financeiro
 * ele é pior que nas outras telas: a baixa exige um destino (conta ou caixa) e o
 * modo de pagamento, então sem cadastro de apoio a tela de quitação não abre um
 * combo — ela abre dois, os dois vazios, e o operador não tem como concluir que
 * o problema é semente e não permissão.
 *
 * O conteúdo é escolhido para que cada leitura tenha caso POSITIVO e NEGATIVO:
 *
 *   - as duas direções (`payable` e `receivable`), porque `direction` é filtro e
 *     não caminho — as duas telas do legado chamam a mesma operação;
 *   - uma parcela VENCIDA e uma a vencer, porque `overdue` é coluna calculada
 *     pelo servidor e um seed só com datas futuras a deixaria sempre `false`;
 *   - um título já com BAIXA, que é o que faz `PUT` e `cancel` responderem 409 —
 *     o caminho de recusa que ninguém consegue produzir na tela sem dado;
 *   - as duas espécies de destino (conta e caixa), porque a transferência tem
 *     quatro direções e com uma espécie só nenhuma delas é exercitável.
 *
 * `banks` e `bank_branches` são da ORGANIZAÇÃO (sem `tenant_id`), então levam o
 * `code` da empresa para não colidirem entre as duas sementes.
 */
async function financeiroDaEmpresa(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
): Promise<{ titulos: number; lancamentos: number }> {
  const jaTem = await cliente.query('SELECT 1 FROM financial_titles LIMIT 1')
  if (jaTem.rowCount) return { titulos: 0, lancamentos: 0 }

  const modo = await umId(
    cliente,
    `INSERT INTO payment_modes (tenant_id, code, name, term_days) VALUES ($1, 'PIX', 'PIX', 0)
     ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [ctx.empresaId],
  )
  await cliente.query(
    `INSERT INTO payment_modes (tenant_id, code, name, term_days) VALUES ($1, 'BOL', 'Boleto', 1)
     ON CONFLICT (tenant_id, code) DO NOTHING`,
    [ctx.empresaId],
  )
  // O pseudo-modo do legado: existe, está ativo, e não quita. Sem ele a tela de
  // baixa não tem como mostrar que o filtro `usableInSettlement` faz alguma
  // coisa.
  await cliente.query(
    `INSERT INTO payment_modes (tenant_id, code, name, usable_in_settlement)
     VALUES ($1, 'INT', 'Acerto interno', false)
     ON CONFLICT (tenant_id, code) DO NOTHING`,
    [ctx.empresaId],
  )

  const banco = await umId(
    cliente,
    `INSERT INTO banks (code, name) VALUES ($1, 'Banco do Desenvolvimento')
     ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [`DEV${ctx.code}`.slice(0, 8)],
  )
  const agencia = await umId(
    cliente,
    `INSERT INTO bank_branches (bank_id, number, name) VALUES ($1, '0001', 'Agência Centro')
     ON CONFLICT (bank_id, number) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [banco],
  )
  const conta = await umId(
    cliente,
    `INSERT INTO bank_accounts (tenant_id, branch_id, number, digit, name, opening_balance_cents)
     VALUES ($1, $2, '12345', '6', 'Conta Movimento', 500000)
     ON CONFLICT (tenant_id, branch_id, number) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [ctx.empresaId, agencia],
  )
  const caixa = await umId(
    cliente,
    `INSERT INTO cash_registers (tenant_id, code, name, opening_balance_cents)
     VALUES ($1, 'CX01', 'Caixa da Loja', 20000)
     ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [ctx.empresaId],
  )

  const contaContabil = await contaAnaliticaDaSemente(cliente, ctx)
  const centro = await centroDeCustoDaSemente(cliente, ctx)

  // O título A RECEBER, com três parcelas: a primeira VENCIDA (é o que faz
  // `overdue` ter caso positivo) e já com baixa parcial — o estado que faz o
  // `PUT` e o `cancel` responderem 409.
  const receber = await tituloDaSemente(cliente, ctx, {
    direction: 'receivable',
    parceiro: ctx.parceiros.cliente,
    parceiroNome: 'Construtora Horizonte Ltda',
    documentNumber: `NF-${ctx.code}-1042`,
    contaContabil,
    centro,
    modo,
    emissaoDias: -45,
    parcelas: [
      { sequence: 1, vencimentoDias: -15, amountCents: 120000 },
      { sequence: 2, vencimentoDias: 15, amountCents: 120000 },
      { sequence: 3, vencimentoDias: 45, amountCents: 120000 },
    ],
  })

  const pagar = await tituloDaSemente(cliente, ctx, {
    direction: 'payable',
    parceiro: ctx.parceiros.fornecedor,
    parceiroNome: 'Fornecedor de Componentes SA',
    documentNumber: `DUP-${ctx.code}-877`,
    contaContabil,
    centro,
    modo,
    emissaoDias: -20,
    parcelas: [
      { sequence: 1, vencimentoDias: -5, amountCents: 78000 },
      { sequence: 2, vencimentoDias: 25, amountCents: 78000 },
    ],
  })

  // A baixa PARCIAL da primeira parcela do CR, com o movimento que ela produz —
  // escritos aqui do mesmo jeito que o módulo os escreve, e não pelo módulo,
  // porque a semente roda com a identidade do DONO e fora do request.
  const primeira = await umId(
    cliente,
    `SELECT id FROM financial_installments WHERE title_id = $1 AND sequence = 1`,
    [receber],
  )
  await cliente.query(`UPDATE financial_installments SET settled_cents = 40000 WHERE id = $1`, [
    primeira,
  ])
  const baixa = await umId(
    cliente,
    `INSERT INTO financial_settlements
       (tenant_id, installment_id, settled_on, amount_cents, payment_mode_id, notes)
     VALUES ($1, $2, CURRENT_DATE - 10, 40000, $3, 'Entrada negociada no balcão')
     RETURNING id`,
    [ctx.empresaId, primeira, modo],
  )
  await cliente.query(
    `INSERT INTO cash_movements
       (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
        chart_account_id, cost_center_id, description, source_type, source_id, employee_id)
     VALUES ($1, $2, 'in', 40000, CURRENT_DATE - 10, $3, $4,
             'Recebimento parcial NF 1042', 'settlement', $5, $6)`,
    // `chart_account_id` do MOVIMENTO aponta `catalog_lookups` (kind
    // `PLANO_CONTA`), e não `chart_of_accounts` — a dívida que a `0065` declara.
    // Passar a conta do TÍTULO aqui recusa na chave estrangeira.
    [ctx.empresaId, conta, await planoDeContasDoLookup(cliente), centro, baixa, ctx.colaboradorId],
  )

  // Um movimento MANUAL no caixa, e ele não é enfeite: sem uma linha `manual` o
  // extrato não tem como mostrar que `sourceType` distingue origem, e a tela de
  // conciliação abre sem nada a conciliar.
  await cliente.query(
    `INSERT INTO cash_movements
       (tenant_id, cash_register_id, direction, amount_cents, occurred_on,
        chart_account_id, cost_center_id, description, source_type, employee_id)
     VALUES ($1, $2, 'out', 15000, CURRENT_DATE - 3, $3, $4,
             'Compra de material de limpeza', 'manual', $5)`,
    [ctx.empresaId, caixa, await planoDeContasDoLookup(cliente), centro, ctx.colaboradorId],
  )

  return { titulos: [receber, pagar].length, lancamentos: 2 }
}

type ParcelaDaSemente = { sequence: number; vencimentoDias: number; amountCents: number }

async function tituloDaSemente(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
  dados: {
    direction: 'payable' | 'receivable'
    parceiro: string
    parceiroNome: string
    documentNumber: string
    contaContabil: string | null
    centro: string | null
    modo: string
    emissaoDias: number
    parcelas: readonly ParcelaDaSemente[]
  },
): Promise<string> {
  const sequencia =
    dados.direction === 'payable'
      ? 'financial_payable_number_seq'
      : 'financial_receivable_number_seq'
  const total = dados.parcelas.reduce((soma, p) => soma + p.amountCents, 0)

  const id = await umId(
    cliente,
    `INSERT INTO financial_titles
       (tenant_id, direction, number, document_number, partner_id, partner_name,
        chart_account_id, cost_center_id, issued_at, competence_month, total_cents)
     VALUES ($1, $2, nextval('${sequencia}'), $3, $4, $5, $6, $7,
             CURRENT_DATE + $8::int, date_trunc('month', CURRENT_DATE)::date, $9)
     RETURNING id`,
    [
      ctx.empresaId,
      dados.direction,
      dados.documentNumber,
      dados.parceiro,
      dados.parceiroNome,
      dados.contaContabil,
      dados.centro,
      dados.emissaoDias,
      total,
    ],
  )

  for (const parcela of dados.parcelas) {
    await cliente.query(
      `INSERT INTO financial_installments
         (tenant_id, title_id, sequence, due_date, amount_cents, payment_mode_id, document_number)
       VALUES ($1, $2, $3, CURRENT_DATE + $4::int, $5, $6, $7)`,
      [
        ctx.empresaId,
        id,
        parcela.sequence,
        parcela.vencimentoDias,
        parcela.amountCents,
        dados.modo,
        `${dados.documentNumber}/${parcela.sequence}`,
      ],
    )
  }
  return id
}

/**
 * A conta ANALÍTICA da empresa, criada se ainda não houver.
 *
 * Analítica e não sintética: sintética é agrupador, e lançar nela é o erro
 * clássico do plano de contas — o handler do título recusa com 400, e uma
 * semente que só tivesse sintética faria toda criação pela tela falhar.
 */
async function contaAnaliticaDaSemente(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
): Promise<string> {
  const existente = await cliente.query<{ id: string }>(
    `SELECT id FROM chart_of_accounts WHERE kind = 'analytical' ORDER BY code LIMIT 1`,
  )
  const achado = existente.rows[0]?.id
  if (achado !== undefined) return achado

  const pai = await umId(
    cliente,
    `INSERT INTO chart_of_accounts (tenant_id, code, name, kind, nature)
     VALUES ($1, '3', 'Resultado', 'synthetic', 'credit') RETURNING id`,
    [ctx.empresaId],
  )
  return umId(
    cliente,
    `INSERT INTO chart_of_accounts (tenant_id, parent_id, code, name, nature, in_dre)
     VALUES ($1, $2, '3.1', 'Venda de mercadoria', 'credit', true) RETURNING id`,
    [ctx.empresaId, pai],
  )
}

async function centroDeCustoDaSemente(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
): Promise<string> {
  const existente = await cliente.query<{ id: string }>(
    'SELECT id FROM cost_centers ORDER BY name LIMIT 1',
  )
  const achado = existente.rows[0]?.id
  if (achado !== undefined) return achado
  return umId(cliente, `INSERT INTO cost_centers (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
    ctx.empresaId,
    `Loja ${ctx.code}`,
  ])
}

/**
 * A conta contábil que o MOVIMENTO aceita — `catalog_lookups`, kind
 * `PLANO_CONTA`.
 *
 * Não é a mesma de `financial_titles.chart_account_id`, que aponta
 * `chart_of_accounts`. As duas colunas têm o mesmo nome e alvos diferentes, e é
 * a dívida que a `0065` declara por escrito: ela roda ANTES da `0070`, num banco
 * onde `chart_of_accounts` ainda não existe, e migração não referencia o futuro.
 *
 * `null` quando o lookup não foi semeado — a coluna é nulável, e um movimento
 * sem classificação é estado legítimo.
 */
async function planoDeContasDoLookup(cliente: PoolClient): Promise<string | null> {
  const { rows } = await cliente.query<{ id: string }>(
    `SELECT id FROM catalog_lookups WHERE kind = 'PLANO_CONTA' ORDER BY code LIMIT 1`,
  )
  return rows[0]?.id ?? null
}

/** Um `INSERT ... RETURNING id` que não aceita voltar vazio. */
async function umId(
  cliente: PoolClient,
  sql: string,
  valores: readonly unknown[],
): Promise<string> {
  const { rows } = await cliente.query<{ id: string }>(sql, [...valores])
  const id = rows[0]?.id
  if (id === undefined) throw new Error(`a semente não devolveu id: ${sql.slice(0, 60)}`)
  return id
}

// ─────────────────────────────────────────────────────────────────────────────
// Orçamento
// ─────────────────────────────────────────────────────────────────────────────

type Ambiente = { code: string; name: string; sort: number }

type ItemSemeado = {
  linha: number
  ambiente: string | null
  variante: VarianteDaEmpresa
  quantidadeMilesimos: number
  descontoDoItem: number
  fornecedorId: string | null
  grupo: string
  tipoDePeca: string
}

type OrcamentoSemeado = {
  id: string
  pasta: string
  ambientes: Ambiente[]
  itens: ItemSemeado[]
  modo: ModoDeDesconto
  descontoGeral: number
  totalCents: number
}

/**
 * Os documentos que a tela de orçamento precisa ver: um com dois ambientes e
 * desconto por item, um no modo geral com o desconto no TETO, um que vira pedido
 * e um cancelado. O vencido também está aqui de propósito — `expires_at` no
 * passado com `status = 'active'` é o estado que a tela pinta diferente e que
 * nenhum teste de unidade cobre.
 */
async function orcamentosDaEmpresa(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
): Promise<OrcamentoSemeado[]> {
  const pendente = variante(ctx, 'LUM-001', 'Preto Fosco')
  const spot = variante(ctx, 'LUM-002', 'Preto Fosco')
  const arandela = variante(ctx, 'LUM-003', 'Dourado Escovado')

  if (ctx.perfil === 'enxuto') {
    const sala: Ambiente = { code: randomUUID(), name: 'Sala de Estar', sort: 0 }
    return [
      await orcamento(cliente, ctx, {
        pasta: 'DEV-VIAHF-ORC-1',
        projeto: 'Loja Via HF — Fachada',
        clienteId: ctx.parceiros.cliente,
        clienteNome: 'Construtora Horizonte Ltda',
        profissionalId: null,
        emissaoDias: -3,
        validadeDias: 6,
        status: 'active',
        modo: 'product',
        descontoGeral: 0,
        ambientes: [sala],
        itens: [
          item(1, sala.code, spot, 6000, 0, null, 'Iluminação', 'Spot'),
          item(2, sala.code, pendente, 2000, 0, null, 'Iluminação', 'Pendente'),
        ],
      }),
    ]
  }

  const sala: Ambiente = { code: randomUUID(), name: 'Sala de Estar', sort: 0 }
  const cozinha: Ambiente = { code: randomUUID(), name: 'Cozinha', sort: 1 }
  const suite: Ambiente = { code: randomUUID(), name: 'Suíte', sort: 0 }
  const hall: Ambiente = { code: randomUUID(), name: 'Hall', sort: 0 }

  return [
    // Dois ambientes, desconto POR ITEM (5% numa linha só) e validade dentro da
    // semana — é este que alimenta "orçamentos vencendo" no resumo e o evento de
    // orçamento na agenda.
    await orcamento(cliente, ctx, {
      pasta: 'DEV-ORC-1',
      projeto: 'Residência Aguiar — Cobertura',
      clienteId: ctx.parceiros.cliente,
      clienteNome: 'Construtora Horizonte Ltda',
      profissionalId: ctx.parceiros.profissional,
      emissaoDias: -2,
      validadeDias: 3,
      status: 'active',
      modo: 'product',
      descontoGeral: 0,
      ambientes: [sala, cozinha],
      itens: [
        item(1, sala.code, pendente, 4000, 0, null, 'Iluminação', 'Pendente'),
        item(2, sala.code, arandela, 2000, 5 * UM_PORCENTO, null, 'Iluminação', 'Arandela'),
        item(3, cozinha.code, spot, 8000, 0, ctx.parceiros.fornecedor, 'Iluminação', 'Spot'),
      ],
    }),
    // Modo GERAL com o desconto exatamente no teto do legado (10%). Vencido: a
    // emissão é de dez dias atrás e a validade expirou há cinco.
    await orcamento(cliente, ctx, {
      pasta: 'DEV-ORC-2',
      projeto: 'Apartamento Mendes — Reforma',
      clienteId: ctx.parceiros.clienteSecundario,
      clienteNome: 'Marina Aguiar',
      profissionalId: null,
      emissaoDias: -10,
      validadeDias: -5,
      status: 'active',
      modo: 'general',
      descontoGeral: 10 * UM_PORCENTO,
      ambientes: [cozinha],
      itens: [
        item(1, cozinha.code, spot, 12000, 0, null, 'Iluminação', 'Spot'),
        item(2, cozinha.code, pendente, 1000, 0, null, 'Iluminação', 'Pendente'),
      ],
    }),
    // O que VIRA PEDIDO — ver `pedidosDaEmpresa`. Fica intacto depois da
    // conversão, e é isso que o par (orçamento vivo + pedido apontando para ele)
    // prova na tela.
    await orcamento(cliente, ctx, {
      pasta: 'DEV-ORC-3',
      projeto: 'Edifício Aurora — Áreas comuns',
      clienteId: ctx.parceiros.cliente,
      clienteNome: 'Construtora Horizonte Ltda',
      profissionalId: ctx.parceiros.profissional,
      emissaoDias: -20,
      validadeDias: -15,
      status: 'active',
      modo: 'product',
      descontoGeral: 0,
      ambientes: [suite],
      itens: [
        item(1, suite.code, arandela, 6000, 0, ctx.parceiros.fornecedor, 'Iluminação', 'Arandela'),
        item(2, suite.code, spot, 10000, 3 * UM_PORCENTO, null, 'Iluminação', 'Spot'),
      ],
    }),
    // Cancelado: a listagem tem de saber filtrar, e a conversão tem de recusar.
    await orcamento(cliente, ctx, {
      pasta: 'DEV-ORC-4',
      projeto: 'Casa Litoral — Desistiu',
      clienteId: ctx.parceiros.clienteSecundario,
      clienteNome: 'Marina Aguiar',
      profissionalId: null,
      emissaoDias: -30,
      validadeDias: -25,
      status: 'cancelled',
      modo: 'product',
      descontoGeral: 0,
      ambientes: [hall],
      itens: [item(1, hall.code, pendente, 1000, 0, null, 'Iluminação', 'Pendente')],
    }),
  ]
}

type PedidoDeOrcamento = {
  pasta: string
  projeto: string
  clienteId: string
  clienteNome: string
  profissionalId: string | null
  emissaoDias: number
  validadeDias: number
  status: 'active' | 'cancelled'
  modo: ModoDeDesconto
  descontoGeral: number
  ambientes: Ambiente[]
  itens: ItemSemeado[]
}

async function orcamento(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
  pedido: PedidoDeOrcamento,
): Promise<OrcamentoSemeado> {
  const totais = totaisDo(pedido)

  const achado = await cliente.query<{ id: string }>(
    'SELECT id FROM quotes WHERE folder_number = $1',
    [pedido.pasta],
  )
  const existente = achado.rows[0]?.id
  if (existente) {
    // Ambientes vêm do banco: os `code` que já estão gravados são os que o
    // pedido convertido precisa copiar, e não os sorteados nesta rodada.
    const { rows } = await cliente.query<{ code: string; name: string; sort_order: number }>(
      'SELECT code, name, sort_order FROM quote_environments WHERE quote_id = $1 ORDER BY sort_order',
      [existente],
    )
    return {
      id: existente,
      pasta: pedido.pasta,
      ambientes: rows.map((r) => ({ code: r.code, name: r.name, sort: r.sort_order })),
      itens: pedido.itens,
      modo: pedido.modo,
      descontoGeral: pedido.descontoGeral,
      totalCents: totais.totalCents,
    }
  }

  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO quotes (tenant_id, series, issued_at, expires_at,
                         customer_id, customer_name, project_name, folder_number,
                         salesperson_id, professional_id, status,
                         discount_mode, discount_percent, total_cents)
     VALUES ($1, 'A', CURRENT_DATE + $2::int, CURRENT_DATE + $3::int,
             $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      ctx.empresaId,
      pedido.emissaoDias,
      pedido.validadeDias,
      pedido.clienteId,
      pedido.clienteNome,
      pedido.projeto,
      pedido.pasta,
      ctx.colaboradorId,
      pedido.profissionalId,
      pedido.status,
      pedido.modo,
      pedido.descontoGeral,
      totais.totalCents,
    ],
  )
  const id = rows[0]?.id as string

  // Ambiente antes de item, como na gravação real: o item aponta para o
  // ambiente do MESMO documento e a ordem inversa quebra a FK composta.
  for (const ambiente of pedido.ambientes) {
    await cliente.query(
      `INSERT INTO quote_environments (tenant_id, quote_id, code, name, sort_order)
       VALUES ($1, $2, $3, $4, $5)`,
      [ctx.empresaId, id, ambiente.code, ambiente.name, ambiente.sort],
    )
  }
  for (const [i, linha] of pedido.itens.entries()) {
    await cliente.query(
      `INSERT INTO quote_items (tenant_id, quote_id, line_number, environment_code, variant_id,
                                description, finish, size, quantity, unit,
                                unit_price_cents, discount_percent,
                                supplier_id, supplier_name, product_group, piece_type, total_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'un',$10,$11,$12,$13,$14,$15,$16)`,
      [
        ctx.empresaId,
        id,
        linha.linha,
        linha.ambiente,
        linha.variante.id,
        linha.variante.descricao,
        linha.variante.acabamento,
        linha.variante.tamanho,
        linha.quantidadeMilesimos / 1000,
        precoDe(linha.variante),
        linha.descontoDoItem,
        linha.fornecedorId,
        linha.fornecedorId === null ? null : 'Iluminatti Distribuidora',
        linha.grupo,
        linha.tipoDePeca,
        Number(totais.itensCents[i] ?? 0n),
      ],
    )
  }

  return {
    id,
    pasta: pedido.pasta,
    ambientes: pedido.ambientes,
    itens: pedido.itens,
    modo: pedido.modo,
    descontoGeral: pedido.descontoGeral,
    totalCents: totais.totalCents,
  }
}

/** A conta do documento, na MESMA função que o handler usa. */
function totaisDo(pedido: PedidoDeOrcamento): { itensCents: bigint[]; totalCents: number } {
  const paraCalculo: ItemParaCalculo[] = pedido.itens.map((linha) => ({
    quantidadeMilesimos: BigInt(linha.quantidadeMilesimos),
    precoUnitarioCents: BigInt(precoDe(linha.variante)),
    descontoDoItem: BigInt(linha.descontoDoItem),
  }))
  const totais = calcularTotais(paraCalculo, pedido.modo, BigInt(pedido.descontoGeral))
  return { itensCents: totais.itensCents, totalCents: Number(totais.totalCents) }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pedido de venda
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Dois pedidos e uma diferença que é o ponto: o primeiro NASCE de um orçamento
 * (cópia fiel, com `quote_id` apontando para trás e o total congelado), o
 * segundo é lançado direto, com `quote_id` nulo.
 *
 * A emissão do convertido é HOJE, como no handler — o pedido é outro documento e
 * datá-lo com a emissão do orçamento faria um pedido nascer vencido. A do direto
 * cai no MÊS ANTERIOR de propósito: o resumo do dashboard compara mês corrente
 * com mês passado, e dois pedidos no mesmo mês deixariam a comparação em zero.
 */
async function pedidosDaEmpresa(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
  orcamentos: OrcamentoSemeado[],
): Promise<string[]> {
  const feitos: string[] = []

  const convertido = orcamentos.find((o) => o.pasta === 'DEV-ORC-3')
  if (convertido !== undefined) {
    feitos.push(await pedidoConvertido(cliente, convertido))
  }

  const spot = variante(ctx, 'LUM-002', 'Dourado Escovado')
  const ambiente: Ambiente = { code: randomUUID(), name: 'Corredor', sort: 0 }
  const direto: PedidoDeOrcamento = {
    pasta: ctx.perfil === 'completo' ? 'DEV-PED-2' : 'DEV-VIAHF-PED-1',
    projeto: ctx.perfil === 'completo' ? 'Clínica Bertoni — Recepção' : 'Via HF — Estoque loja',
    clienteId: ctx.parceiros.cliente,
    clienteNome: 'Construtora Horizonte Ltda',
    profissionalId: null,
    emissaoDias: 0,
    validadeDias: 0,
    status: 'active',
    modo: 'product',
    descontoGeral: 0,
    ambientes: [ambiente],
    itens: [item(1, ambiente.code, spot, 14000, 0, ctx.parceiros.fornecedor, 'Iluminação', 'Spot')],
  }
  // Mês anterior no perfil completo; mês corrente no enxuto, para as duas
  // empresas terem faturamento no mês e a comparação não ficar vazia em nenhuma.
  const emissao =
    ctx.perfil === 'completo'
      ? "(date_trunc('month', CURRENT_DATE) - interval '15 days')::date"
      : 'CURRENT_DATE - 1'
  feitos.push(await pedidoDireto(cliente, ctx, direto, emissao))

  return feitos
}

/**
 * A empresa não entra por parâmetro aqui: cada coluna vem do `SELECT` sobre o
 * próprio orçamento, `tenant_id` inclusive. Repetir a empresa por fora abriria a
 * chance de o pedido nascer com uma e as linhas com outra — e o `WITH CHECK` da
 * política só reprovaria metade disso.
 */
async function pedidoConvertido(cliente: PoolClient, orcamento: OrcamentoSemeado): Promise<string> {
  const achado = await cliente.query<{ id: string }>('SELECT id FROM orders WHERE quote_id = $1', [
    orcamento.id,
  ])
  const existente = achado.rows[0]?.id
  if (existente) return existente

  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO orders (tenant_id, quote_id, series, issued_at,
                         customer_id, customer_name, project_name, folder_number,
                         salesperson_id, professional_id,
                         discount_mode, discount_percent, total_cents)
     SELECT q.tenant_id, q.id, q.series, CURRENT_DATE,
            q.customer_id, q.customer_name, q.project_name, q.folder_number,
            q.salesperson_id, q.professional_id,
            q.discount_mode, q.discount_percent, q.total_cents
       FROM quotes q WHERE q.id = $1
     RETURNING id`,
    [orcamento.id],
  )
  const id = rows[0]?.id as string

  // Cópia fiel: ambiente com o MESMO `code` e item com a MESMA linha e o MESMO
  // preço. Nada é recalculado a partir do catálogo de hoje — é o que significa
  // "preço congelado no momento da conversão".
  await cliente.query(
    `INSERT INTO order_environments (tenant_id, order_id, code, name, sort_order)
     SELECT tenant_id, $2, code, name, sort_order FROM quote_environments WHERE quote_id = $1`,
    [orcamento.id, id],
  )
  await cliente.query(
    `INSERT INTO order_items (tenant_id, order_id, line_number, environment_code, variant_id,
                              description, finish, size, quantity, unit,
                              unit_price_cents, discount_percent,
                              supplier_id, supplier_name, supplier_code, supplier_description,
                              product_group, piece_type, total_cents)
     SELECT tenant_id, $2, line_number, environment_code, variant_id,
            description, finish, size, quantity, unit,
            unit_price_cents, discount_percent,
            supplier_id, supplier_name, supplier_code, supplier_description,
            product_group, piece_type, total_cents
       FROM quote_items WHERE quote_id = $1`,
    [orcamento.id, id],
  )
  return id
}

async function pedidoDireto(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
  pedido: PedidoDeOrcamento,
  emissaoSql: string,
): Promise<string> {
  const achado = await cliente.query<{ id: string }>(
    'SELECT id FROM orders WHERE folder_number = $1',
    [pedido.pasta],
  )
  const existente = achado.rows[0]?.id
  if (existente) return existente

  const totais = totaisDo(pedido)
  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO orders (tenant_id, series, issued_at,
                         customer_id, customer_name, project_name, folder_number,
                         salesperson_id, discount_mode, discount_percent, total_cents)
     VALUES ($1, 'A', ${emissaoSql}, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      ctx.empresaId,
      pedido.clienteId,
      pedido.clienteNome,
      pedido.projeto,
      pedido.pasta,
      ctx.colaboradorId,
      pedido.modo,
      pedido.descontoGeral,
      totais.totalCents,
    ],
  )
  const id = rows[0]?.id as string

  for (const ambiente of pedido.ambientes) {
    await cliente.query(
      `INSERT INTO order_environments (tenant_id, order_id, code, name, sort_order)
       VALUES ($1, $2, $3, $4, $5)`,
      [ctx.empresaId, id, ambiente.code, ambiente.name, ambiente.sort],
    )
  }
  for (const [i, linha] of pedido.itens.entries()) {
    await cliente.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, environment_code, variant_id,
                                description, finish, size, quantity, unit,
                                unit_price_cents, discount_percent,
                                supplier_id, supplier_name, product_group, piece_type, total_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'un',$10,$11,$12,$13,$14,$15,$16)`,
      [
        ctx.empresaId,
        id,
        linha.linha,
        linha.ambiente,
        linha.variante.id,
        linha.variante.descricao,
        linha.variante.acabamento,
        linha.variante.tamanho,
        linha.quantidadeMilesimos / 1000,
        precoDe(linha.variante),
        linha.descontoDoItem,
        linha.fornecedorId,
        linha.fornecedorId === null ? null : 'Iluminatti Distribuidora',
        linha.grupo,
        linha.tipoDePeca,
        Number(totais.itensCents[i] ?? 0n),
      ],
    )
  }
  return id
}

// ─────────────────────────────────────────────────────────────────────────────
// CRM
// ─────────────────────────────────────────────────────────────────────────────

type CrmSemeado = { oportunidades: Array<{ id: string; nome: string }> }

/**
 * Um funil com os cinco estágios do desenho (dois deles terminais) e quatro
 * oportunidades que cobrem os estados que a tela pinta diferente: aberta,
 * GANHA com orçamento ligado, PERDIDA com motivo, e uma sem parceiro — o
 * contato solto, que é como o negócio entra antes de virar cadastro.
 *
 * O funil é de MENTIRA, e isso é declarado: a lista real de funis e estágios da
 * Vertz é decisão do user que ainda não chegou (issue #96 do front). Trocar
 * estes nomes pelos verdadeiros é edição de uma constante, não de código.
 */
async function crmDaEmpresa(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
  orcamentos: OrcamentoSemeado[],
): Promise<CrmSemeado> {
  const nomeDoFunil = ctx.perfil === 'completo' ? 'Vendas Vertz' : 'Vendas Via HF'
  const funilId = await umaVez(
    cliente,
    ['SELECT id FROM crm_pipelines WHERE name = $1', [nomeDoFunil]],
    [
      `INSERT INTO crm_pipelines (tenant_id, name, sort, is_default) VALUES ($1, $2, 0, true)
       RETURNING id`,
      [ctx.empresaId, nomeDoFunil],
    ],
  )

  // `probability` usa a MESMA escala de quatro casas do desconto: 250000 = 25%.
  const degraus: Array<[nome: string, sort: number, prob: number, won: boolean, lost: boolean]> = [
    ['Contato', 0, 10 * UM_PORCENTO, false, false],
    ['Proposta', 1, 40 * UM_PORCENTO, false, false],
    ['Negociação', 2, 70 * UM_PORCENTO, false, false],
    ['Ganho', 3, 100 * UM_PORCENTO, true, false],
    ['Perdido', 4, 0, false, true],
  ]
  const estagios = new Map<string, string>()
  for (const [nome, sort, prob, won, lost] of degraus) {
    if (ctx.perfil === 'enxuto' && (nome === 'Negociação' || nome === 'Perdido')) continue
    const id = await umaVez(
      cliente,
      ['SELECT id FROM crm_stages WHERE pipeline_id = $1 AND name = $2', [funilId, nome]],
      [
        `INSERT INTO crm_stages (tenant_id, pipeline_id, name, sort, probability, is_won, is_lost,
                                 rot_days)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        // `rot_days` só na Negociação: apodrecimento é regra de UM estágio, e
        // pôr em todos faria a tela acender alerta em tudo.
        [ctx.empresaId, funilId, nome, sort, prob, won, lost, nome === 'Negociação' ? 7 : null],
      ],
    )
    estagios.set(nome, id)
  }

  const motivos = new Map<string, string>()
  for (const nome of ['Preço acima do orçamento do cliente', 'Cliente adiou a obra']) {
    motivos.set(
      nome,
      await umaVez(
        cliente,
        ['SELECT id FROM crm_lost_reasons WHERE name = $1', [nome]],
        [
          'INSERT INTO crm_lost_reasons (tenant_id, name) VALUES ($1, $2) RETURNING id',
          [ctx.empresaId, nome],
        ],
      ),
    )
  }

  if (ctx.perfil === 'enxuto') {
    const id = await oportunidade(cliente, ctx, {
      nome: 'Fachada da loja — Via HF',
      funilId,
      estagioId: obrigatorio(estagios.get('Contato')),
      parceiroId: ctx.parceiros.cliente,
      contato: null,
      valorCents: 1_800_000,
      fechamentoDias: 30,
      origem: 'Indicação',
    })
    return { oportunidades: [{ id, nome: 'Fachada da loja — Via HF' }] }
  }

  const ganho = orcamentos.find((o) => o.pasta === 'DEV-ORC-3')
  const abertas: Array<{ id: string; nome: string }> = []

  abertas.push({
    nome: 'Retrofit Edifício Aurora',
    id: await oportunidade(cliente, ctx, {
      nome: 'Retrofit Edifício Aurora',
      funilId,
      estagioId: obrigatorio(estagios.get('Proposta')),
      parceiroId: ctx.parceiros.cliente,
      contato: null,
      valorCents: 4_500_000,
      fechamentoDias: 20,
      origem: 'Indicação de arquiteto',
    }),
  })
  abertas.push({
    nome: 'Cobertura Aguiar',
    id: await oportunidade(cliente, ctx, {
      nome: 'Cobertura Aguiar',
      funilId,
      estagioId: obrigatorio(estagios.get('Ganho')),
      parceiroId: ctx.parceiros.cliente,
      contato: null,
      valorCents: 2_900_000,
      fechamentoDias: -1,
      origem: 'Site',
      fechada: true,
      quoteId: ganho?.id ?? null,
    }),
  })
  abertas.push({
    nome: 'Loja Centro — Iluminação',
    id: await oportunidade(cliente, ctx, {
      nome: 'Loja Centro — Iluminação',
      funilId,
      estagioId: obrigatorio(estagios.get('Perdido')),
      parceiroId: ctx.parceiros.clienteSecundario,
      contato: null,
      valorCents: 1_200_000,
      fechamentoDias: -3,
      origem: 'Feira',
      fechada: true,
      motivoId: motivos.get('Preço acima do orçamento do cliente') ?? null,
    }),
  })
  // Sem parceiro: contato solto, que é como o negócio entra antes de virar
  // cadastro. Exercita a tela que hoje assume `partnerId` sempre presente.
  abertas.push({
    nome: 'Showroom — contato da feira',
    id: await oportunidade(cliente, ctx, {
      nome: 'Showroom — contato da feira',
      funilId,
      estagioId: obrigatorio(estagios.get('Contato')),
      parceiroId: null,
      contato: {
        nome: 'Paulo Rezende',
        email: 'paulo.rezende@exemplo.dev',
        telefone: '+55 11 98888-1200',
      },
      valorCents: null,
      fechamentoDias: 45,
      origem: 'Feira',
    }),
  })

  return { oportunidades: abertas }
}

type PedidoDeOportunidade = {
  nome: string
  funilId: string
  estagioId: string
  parceiroId: string | null
  contato: { nome: string; email: string; telefone: string } | null
  valorCents: number | null
  fechamentoDias: number
  origem: string
  fechada?: boolean
  motivoId?: string | null
  quoteId?: string | null
}

async function oportunidade(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
  pedido: PedidoDeOportunidade,
): Promise<string> {
  return umaVez(
    cliente,
    ['SELECT id FROM crm_opportunities WHERE name = $1', [pedido.nome]],
    [
      `INSERT INTO crm_opportunities
         (tenant_id, name, pipeline_id, stage_id, sort_order, partner_id,
          contact_name, contact_email, contact_phone, owner_employee_id,
          expected_value_cents, expected_close_date, source,
          lost_reason_id, quote_id, closed_at)
       VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8,$9,$10, CURRENT_DATE + $11::int, $12, $13, $14, $15)
       RETURNING id`,
      [
        ctx.empresaId,
        pedido.nome,
        pedido.funilId,
        pedido.estagioId,
        pedido.parceiroId,
        pedido.contato?.nome ?? null,
        pedido.contato?.email ?? null,
        pedido.contato?.telefone ?? null,
        ctx.colaboradorId,
        pedido.valorCents,
        pedido.fechamentoDias,
        pedido.origem,
        pedido.motivoId ?? null,
        pedido.quoteId ?? null,
        pedido.fechada === true ? new Date() : null,
      ],
    ],
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Planner
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Um projeto com fases e barras — o gantt sai de TRÊS degraus (projeto → fase →
 * item), e uma semeadura com um degrau só não mostraria o aninhamento que a tela
 * desenha. As barras atravessam o hoje de propósito: fase concluída no passado,
 * item em andamento agora e entrega no futuro.
 */
async function planoDaEmpresa(cliente: PoolClient, ctx: ContextoDaEmpresa): Promise<number> {
  const completo = ctx.perfil === 'completo'
  const nome = completo ? 'Residência Aguiar — Cobertura' : 'Loja Via HF — Fachada'

  const projetoId = await umaVez(
    cliente,
    ['SELECT id FROM projects WHERE name = $1', [nome]],
    [
      'INSERT INTO projects (tenant_id, name, status) VALUES ($1, $2, $3) RETURNING id',
      [ctx.empresaId, nome, completo ? 'active' : 'proposed'],
    ],
  )

  const fases: Array<{
    nome: string
    inicio: number
    fim: number
    sort: number
    itens: Array<[label: string, kind: string, inicio: number, fim: number, progresso: number]>
  }> = completo
    ? [
        {
          nome: 'Projeto e aprovação',
          inicio: -20,
          fim: -5,
          sort: 0,
          itens: [
            ['Levantamento em obra', 'task', -20, -18, 100],
            ['Aprovação do cliente', 'task', -12, -5, 100],
          ],
        },
        {
          nome: 'Fabricação e entrega',
          inicio: -4,
          fim: 25,
          sort: 1,
          itens: [
            ['Pedido ao fornecedor', 'order', -4, 2, 60],
            ['Entrega e instalação', 'delivery', 18, 25, 0],
          ],
        },
      ]
    : [
        {
          nome: 'Medição e proposta',
          inicio: -6,
          fim: 10,
          sort: 0,
          itens: [
            ['Medição da fachada', 'task', -6, -4, 100],
            ['Entrega do material', 'delivery', 8, 10, 0],
          ],
        },
      ]

  let itens = 0
  for (const fase of fases) {
    const faseId = await umaVez(
      cliente,
      ['SELECT id FROM plan_phases WHERE project_id = $1 AND name = $2', [projetoId, fase.nome]],
      [
        `INSERT INTO plan_phases (tenant_id, project_id, name, starts_on, ends_on, sort)
         VALUES ($1, $2, $3, CURRENT_DATE + $4::int, CURRENT_DATE + $5::int, $6) RETURNING id`,
        [ctx.empresaId, projetoId, fase.nome, fase.inicio, fase.fim, fase.sort],
      ],
    )
    for (const [i, [label, kind, inicio, fim, progresso]] of fase.itens.entries()) {
      await umaVez(
        cliente,
        ['SELECT id FROM plan_items WHERE phase_id = $1 AND label = $2', [faseId, label]],
        [
          `INSERT INTO plan_items (tenant_id, phase_id, label, kind, starts_on, ends_on,
                                   progress_percent, sort)
           VALUES ($1,$2,$3,$4, CURRENT_DATE + $5::int, CURRENT_DATE + $6::int, $7, $8)
           RETURNING id`,
          [ctx.empresaId, faseId, label, kind, inicio, fim, progresso, i],
        ],
      )
      itens += 1
    }
  }
  return itens
}

// ─────────────────────────────────────────────────────────────────────────────
// Tarefas e A fazer
// ─────────────────────────────────────────────────────────────────────────────

/**
 * O quadro precisa das QUATRO colunas ocupadas — coluna vazia é o estado em que
 * a tela não distingue "ninguém pôs nada aqui" de "o filtro está errado". Uma
 * tarefa vence amanhã e outra venceu anteontem: atraso é o que a lista pinta.
 */
async function tarefasDaEmpresa(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
): Promise<{ tarefas: number; aFazer: number }> {
  const completo = ctx.perfil === 'completo'
  const quadro: Array<[titulo: string, status: string, prioridade: string, prazo: number | null]> =
    completo
      ? [
          ['Medir a sala da cobertura Aguiar', 'todo', 'high', 1],
          ['Cotar arandelas com a Iluminatti', 'doing', 'medium', -2],
          ['Revisar a proposta do Edifício Aurora', 'review', 'high', 3],
          ['Fechar o pedido da Clínica Bertoni', 'done', 'low', null],
          ['Atualizar fotos do showroom', 'todo', 'low', 14],
        ]
      : [
          ['Conferir a fachada da loja', 'todo', 'medium', 2],
          ['Pedir amostra de trilho', 'doing', 'low', 5],
        ]

  for (const [titulo, status, prioridade, prazo] of quadro) {
    await umaVez(
      cliente,
      ['SELECT id FROM tasks WHERE title = $1', [titulo]],
      [
        `INSERT INTO tasks (tenant_id, title, description, status, priority, due_on)
         VALUES ($1, $2, $3, $4, $5, ${prazo === null ? 'NULL' : 'CURRENT_DATE + $6::int'})
         RETURNING id`,
        prazo === null
          ? [ctx.empresaId, titulo, null, status, prioridade]
          : [ctx.empresaId, titulo, null, status, prioridade, prazo],
      ],
    )
  }

  const aFazer: Array<[titulo: string, feito: boolean]> = completo
    ? [
        ['Ligar para a Marina sobre a reforma', false],
        ['Separar catálogo 2026 para a Horizonte', false],
        ['Confirmar entrega do trilho eletrificado', true],
      ]
    : [
        ['Conferir estoque do spot dourado', false],
        ['Mandar orçamento da fachada', true],
      ]

  for (const [titulo, feito] of aFazer) {
    await umaVez(
      cliente,
      ['SELECT id FROM todos WHERE title = $1', [titulo]],
      [
        'INSERT INTO todos (tenant_id, title, done) VALUES ($1, $2, $3) RETURNING id',
        [ctx.empresaId, titulo, feito],
      ],
    )
  }

  return { tarefas: quadro.length, aFazer: aFazer.length }
}

// ─────────────────────────────────────────────────────────────────────────────
// Atividades
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Uma atividade em CADA um dos quatro alvos do contrato, e cada alvo é um
 * registro REAL.
 *
 * Isso não é capricho: desde a #23 o handler confere a existência do alvo pela
 * política da empresa, `purchaseOrder` inclusive — que aponta para `orders`,
 * porque pedido de COMPRA ainda não existe no schema e o desencontro de nome
 * está declarado lá. Semear com uuid inventado daria uma lista que a tela mostra
 * mas que a própria API recusaria recriar, e a primeira pessoa a tentar
 * reproduzir o dado pela tela concluiria que a API está quebrada.
 *
 * A agenda do dashboard busca contexto por `LEFT JOIN` só para `partner` e
 * `quote`: as outras duas aparecem SEM contexto, e é assim que o front precisa
 * vê-las antes de decidir o que mostrar no lugar.
 *
 * A `meeting` com prazo é a que alimenta a agenda — a outra fonte, além do
 * orçamento vencendo.
 */
async function atividadesDaEmpresa(
  cliente: PoolClient,
  ctx: ContextoDaEmpresa,
  orcamentos: OrcamentoSemeado[],
  pedidos: string[],
  crm: CrmSemeado,
): Promise<number> {
  const orcamento = orcamentos[0]
  const oportunidade = crm.oportunidades[0]

  type Alvo = [
    tipo: string,
    alvoId: string | undefined,
    kind: string,
    titulo: string,
    prazo: number | null,
    concluida: boolean,
  ]

  const alvos: Alvo[] =
    ctx.perfil === 'completo'
      ? [
          [
            'partner',
            ctx.parceiros.cliente,
            'call',
            'Ligar sobre a medição da cobertura',
            1,
            false,
          ],
          ['quote', orcamento?.id, 'meeting', 'Apresentar o orçamento na obra', 2, false],
          ['opportunity', oportunidade?.id, 'task', 'Montar proposta de retrofit', 5, false],
          ['purchaseOrder', pedidos[1], 'email', 'Cobrar prazo do pedido em aberto', 4, false],
          ['partner', ctx.parceiros.profissional, 'email', 'Enviar catálogo 2026', -1, true],
        ]
      : [
          ['partner', ctx.parceiros.cliente, 'meeting', 'Visita técnica na loja', 3, false],
          ['quote', orcamento?.id, 'call', 'Confirmar recebimento do orçamento', 1, false],
        ]

  let gravadas = 0
  for (const [tipo, alvoId, kind, titulo, prazo, concluida] of alvos) {
    if (alvoId === undefined) continue
    await umaVez(
      cliente,
      ['SELECT id FROM activities WHERE title = $1', [titulo]],
      [
        `INSERT INTO activities (tenant_id, entity_type, entity_id, kind, title, due_date,
                                 assignee_employee_id, done_at)
         VALUES ($1,$2,$3,$4,$5, ${prazo === null ? 'NULL' : 'CURRENT_DATE + $7::int'}, $6,
                 ${concluida ? 'now()' : 'NULL'})
         RETURNING id`,
        prazo === null
          ? [ctx.empresaId, tipo, alvoId, kind, titulo, ctx.colaboradorId]
          : [ctx.empresaId, tipo, alvoId, kind, titulo, ctx.colaboradorId, prazo],
      ],
    )
    gravadas += 1
  }
  return gravadas
}

// ─────────────────────────────────────────────────────────────────────────────
// Estoque
// ─────────────────────────────────────────────────────────────────────────────

/**
 * O kardex, com as duas bordas que ele tem.
 *
 * **1. Variante SEM PREÇO.** A linha de `product_tenant` nasce do movimento, não
 * da precificação — decisão do user de 2026-08-18. A semeadura repete o mesmo
 * passo a passo do handler (`INSERT ... ON CONFLICT DO NOTHING`, depois
 * `UPDATE ... RETURNING`), porque o `balance_after` gravado tem de ser o saldo
 * que o UPDATE devolveu, e não uma soma recalculada aqui. Saldo e kardex
 * divergindo é exatamente o modo de falha que o ADR-009 fecha.
 *
 * **2. Saldo abaixo do mínimo.** A saída derruba o estoque de uma variante para
 * baixo do `min_stock`, que é o que acende "itens em estoque crítico" no resumo
 * do dashboard. Sem isso o KPI nasce zerado e ninguém sabe se conta certo.
 */
/**
 * O `PRINCIPAL` da empresa, criado se ainda não houver (`0030`).
 *
 * A semente atravessa os dois estados: a migração criou o depósito das empresas
 * que já existiam, e as que ela mesma cria nascem sem nenhum. É a mesma regra do
 * handler (`src/modules/estoque/deposito.ts`), em SQL cru porque este arquivo
 * inteiro é cru — o Drizzle entrou como camada de CONSULTA dos módulos, e
 * semente não é módulo.
 *
 * `ON CONFLICT` sem alvo: o código repetido e o índice parcial de `is_default`
 * são duas travas diferentes, e nomear uma deixaria a outra estourar.
 */
async function depositoPadraoDaSemente(cliente: PoolClient, empresa: string): Promise<string> {
  const ler = async () =>
    (
      await cliente.query<{ id: string }>(
        'SELECT id FROM stock_locations WHERE is_default AND active LIMIT 1',
      )
    ).rows[0]?.id
  const achado = await ler()
  if (achado !== undefined) return achado

  await cliente.query(
    `INSERT INTO stock_locations (tenant_id, code, name, is_default)
     VALUES ($1, 'PRINCIPAL', 'Depósito Principal', true) ON CONFLICT DO NOTHING`,
    [empresa],
  )
  return obrigatorio(await ler())
}

async function estoqueDaEmpresa(cliente: PoolClient, ctx: ContextoDaEmpresa): Promise<number> {
  const movimentos: Array<[variante: VarianteDaEmpresa, delta: number, motivo: string]> =
    ctx.perfil === 'completo'
      ? [
          [variante(ctx, 'LUM-001', 'Preto Fosco'), 6, 'Entrada da nota fiscal 4471'],
          [variante(ctx, 'LUM-001', 'Preto Fosco'), -16, 'Saída para a obra Residência Aguiar'],
          [
            variante(ctx, 'LUM-004', 'Preto Fosco'),
            5,
            'Recebimento de amostra — variante ainda sem preço nesta empresa',
          ],
        ]
      : [[variante(ctx, 'LUM-002', 'Dourado Escovado'), 3, 'Transferência entre lojas']]

  for (const [alvo, delta, motivo] of movimentos) {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM stock_movements WHERE variant_id = $1 AND reason = $2',
      [alvo.id, motivo],
    )
    if (rowCount) continue

    // A ordem é a do handler, e desde a `0030` ela tem cinco passos: a linha por
    // empresa primeiro (nasce com preço nulo quando ainda não existe), o
    // DEPÓSITO padrão, o saldo DAQUELE depósito — que é o `balance_after` do
    // kardex —, o total da empresa e só então o movimento.
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id) VALUES ($1, $2)
       ON CONFLICT (tenant_id, variant_id) DO NOTHING`,
      [ctx.empresaId, alvo.id],
    )
    const local = await depositoPadraoDaSemente(cliente, ctx.empresaId)
    const { rows } = await cliente.query<{ qty: string }>(
      `INSERT INTO stock_balances (tenant_id, location_id, variant_id, qty)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, location_id, variant_id)
         DO UPDATE SET qty = stock_balances.qty + $4, updated_at = now()
       RETURNING qty`,
      [ctx.empresaId, local, alvo.id, delta],
    )
    await cliente.query(
      `UPDATE product_tenant SET stock_qty = stock_qty + $2, updated_at = now()
        WHERE variant_id = $1`,
      [alvo.id, delta],
    )
    await cliente.query(
      `INSERT INTO stock_movements (tenant_id, variant_id, location_id, delta, balance_after,
                                    reason, employee_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [ctx.empresaId, alvo.id, local, delta, rows[0]?.qty, motivo, ctx.colaboradorId],
    )
  }
  // O tamanho do CENÁRIO, não o número de linhas inseridas nesta rodada: na
  // segunda execução nada é inserido, e um contador de inserções faria o resumo
  // dizer "0 movimentos" sobre um banco que tem três.
  return movimentos.length
}

// ─────────────────────────────────────────────────────────────────────────────
// Apoio
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Procura antes de inserir, e devolve o id nos dois caminhos.
 *
 * `ON CONFLICT` exigiria um índice único para cada chave natural que a semeadura
 * usa — e criar índice no schema para servir a um script de desenvolvimento é
 * deixar o dado de mentira mandar na modelagem.
 */
async function umaVez(
  cliente: PoolClient,
  sonda: [sql: string, valores: unknown[]],
  insercao: [sql: string, valores: unknown[]],
): Promise<string> {
  const achado = await cliente.query<{ id: string }>(sonda[0], sonda[1])
  const existente = achado.rows[0]?.id
  if (existente !== undefined) return existente
  const { rows } = await cliente.query<{ id: string }>(insercao[0], insercao[1])
  return obrigatorio(rows[0]?.id)
}

function item(
  linha: number,
  ambiente: string | null,
  alvo: VarianteDaEmpresa,
  quantidadeMilesimos: number,
  descontoDoItem: number,
  fornecedorId: string | null,
  grupo: string,
  tipoDePeca: string,
): ItemSemeado {
  return {
    linha,
    ambiente,
    variante: alvo,
    quantidadeMilesimos,
    descontoDoItem,
    fornecedorId,
    grupo,
    tipoDePeca,
  }
}

function variante(
  ctx: ContextoDaEmpresa,
  produtoCode: string,
  acabamento: string,
): VarianteDaEmpresa {
  const achada = ctx.variantes.find(
    (v) => v.produtoCode === produtoCode && v.acabamento === acabamento,
  )
  if (achada === undefined) {
    throw new Error(`semeadura: variante ${produtoCode}/${acabamento} não existe no catálogo`)
  }
  return achada
}

/**
 * O preço da variante NESTA empresa. Item de documento sem preço não existe — a
 * variante sem preço é caso do kardex, e chegar aqui com ela é defeito da
 * montagem do cenário, não dado válido.
 */
function precoDe(alvo: VarianteDaEmpresa): number {
  if (alvo.precoCents === null) {
    throw new Error(`semeadura: ${alvo.produtoCode}/${alvo.acabamento} não tem preço nesta empresa`)
  }
  return alvo.precoCents
}

function obrigatorio(valor: string | undefined): string {
  if (valor === undefined) throw new Error('semeadura não devolveu id')
  return valor
}
