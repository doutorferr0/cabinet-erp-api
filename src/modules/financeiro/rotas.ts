/**
 * As OITO operações do financeiro — títulos, parcelas e as duas quitações.
 *
 * | pedido | resposta | quem decide |
 * | --- | --- | --- |
 * | sem sessão / sem empresa | 401 / 409 (lista: vazia) | a borda |
 * | papel sem `financeiro:editar`/`:quitar` | **403** | a borda, por família |
 * | corpo malformado | **400** com `fields[]` | `conferirCorpoDoTitulo` |
 * | quitação a MENOR sem alçada | **403** | `baixa.ts` |
 * | parcela quitada / valor acima / período fechado | **409** com URN | `baixa.ts`, `fechamento.ts` |
 *
 * ## A ordem 404 → 400 → 409, e ela não é estética
 *
 * Corpo inválido para um título que não existe NESTA empresa sai 404: a resposta
 * não pode revelar que o corpo teria sido aceito se o id fosse de outra empresa.
 * É o mesmo desenho de `pagamento/rotas.ts`, e o RLS é quem faz o `SELECT` voltar
 * vazio.
 *
 * ## A baixa e o movimento são UMA escrita
 *
 * O handler não grava `cash_movements` — `baixar()` grava, dentro da mesma
 * transação do request. O `ROLLBACK` da borda desfaz baixa, amortização e
 * extrato juntos, e não há caminho em que um dos três fique sozinho.
 *
 * ## `audit_log` também não é escrito aqui
 *
 * A borda o emite no `onSend`, dentro da mesma transação, a partir de `ENTIDADES`
 * (`src/core/auditoria/entidades.ts`). Os três caminhos com trecho fixo depois do
 * parâmetro (`/cancel`, `/settlements`, `/reconcile`) têm linha PRÓPRIA lá —
 * herdar do pai em silêncio é indistinguível de esquecer, e foi assim que uma
 * conversão passou verde gravando na tabela errada.
 */

import type { FastifyRequest, RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import type { Poder } from '../../core/auth/permissoes.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
  TIPO,
} from '../../core/http/problema.ts'
import type { PedidoDeLista } from '../../core/listagem/consulta.ts'
import { conferirDestino } from '../tesouraria/destino.ts'
import { conferirCentroDeCusto } from '../tesouraria/movimento.ts'
import {
  BaixaRecusada,
  baixar,
  baixarEmLote,
  type ItemDoLote,
  type QuitacaoAMenor,
} from './baixa.ts'
import {
  baixaPorId,
  baixasDasParcelas,
  baixasDoLote,
  type FiltroDeParcela,
  type FiltroDeTitulo,
  type LinhaDaBaixa,
  type LinhaDaParcela,
  type LinhaDoTitulo,
  listarParcelas,
  listarTitulos,
  parcelasDeTitulos,
  parcelasDoTitulo,
  recorteDasParcelas,
  recorteDosTitulos,
  tituloPorId,
  tituloTemBaixa,
} from './consulta.ts'
import { criarTituloComParcelas, type ParcelaPedida } from './titulos.ts'

/** O corpo de `FinancialTitleWriteRequest`. */
type CorpoDoTitulo = {
  direction?: string | null
  partnerId?: string | null
  documentNumber?: string | null
  documentTypeId?: string | null
  chartAccountId?: string | null
  costCenterId?: string | null
  paymentTermId?: string | null
  issuedAt?: string | null
  competenceMonth?: string | null
  notes?: string | null
  installments?: Array<{
    sequence?: number | null
    dueDate?: string | null
    amountCents?: number | null
    paymentModeId?: string | null
    documentNumber?: string | null
  }> | null
}

/** O corpo de `SettlementWriteRequest`. */
type CorpoDaBaixa = {
  settledOn?: string | null
  amountCents?: number | null
  interestCents?: number | null
  fineCents?: number | null
  discountCents?: number | null
  paymentModeId?: string | null
  bankAccountId?: string | null
  cashRegisterId?: string | null
  notes?: string | null
}

/** O corpo de `SettlementBatchRequest`. */
type CorpoDoLote = {
  settledOn?: string | null
  paymentModeId?: string | null
  bankAccountId?: string | null
  cashRegisterId?: string | null
  notes?: string | null
  items?: Array<{
    installmentId?: string | null
    amountCents?: number | null
    interestCents?: number | null
    fineCents?: number | null
    discountCents?: number | null
  }> | null
}

export function rotasDeFinanceiro(): Record<string, RouteHandlerMethod> {
  return {
    ListFinancialTitles: async (req, reply) => {
      // O recorte vem ANTES de olhar a conexão: `sortBy` fora da whitelist é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recorteDosTitulos(req.query as PedidoDeLista, req.query as FiltroDeTitulo)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarTitulos(req.db, recorte)
      // A LISTA não traz as baixas de cada parcela — só o título com as suas
      // parcelas. O extrato do título é o DETALHE (`GET /{id}`), e trazê-lo na
      // lista faria a página de 100 títulos ler as baixas de todas elas para
      // mostrar uma grade que não as usa.
      const parcelas = await parcelasDeTitulos(
        req.db,
        linhas.map((l) => l.id),
      )
      return reply.send({
        rows: linhas.map((linha) =>
          tituloParaDto(
            linha,
            (parcelas.get(linha.id) ?? []).map((p) => parcelaParaDto(p)),
          ),
        ),
        total,
      })
    },

    GetFinancialTitle: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const { id } = req.params as { id: string }
      const titulo = await tituloPorId(cliente, id)
      if (titulo === undefined) throw naoEncontrado('Título não encontrado.')
      return reply.send(await tituloInteiro(cliente, titulo))
    },

    CreateFinancialTitle: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const dados = await conferirCorpoDoTitulo(cliente, req.body as CorpoDoTitulo)

      const criado = await criarTituloComParcelas(cliente, empresa, {
        ...dados,
        partnerName: await nomeDoParceiro(cliente, dados.partnerId),
        origem: { tipo: 'manual' },
      })
      const titulo = await tituloPorId(cliente, criado.id)
      if (titulo === undefined) throw new Error('título recém-criado não foi encontrado')
      return reply.code(201).send(await tituloInteiro(cliente, titulo))
    },

    UpdateFinancialTitle: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }

      const antes = await tituloPorId(cliente, id)
      if (antes === undefined) throw naoEncontrado('Título não encontrado.')
      if (antes.status === 'cancelled') {
        throw conflito(
          'Título cancelado é estado final: o caminho de voltar atrás é lançar outro.',
          TIPO.transicaoInvalida,
        )
      }
      // **A recusa vem ANTES da validação do corpo**, e é a única inversão desta
      // ordem no arquivo: reescrever parcela já quitada moveria dinheiro
      // conciliado, e mandar o operador corrigir campos de um documento que ele
      // não pode salvar de jeito nenhum é pior que dizer logo por quê.
      if (await tituloTemBaixa(cliente, id)) {
        throw conflito(
          'Este título já tem baixa. Dinheiro que andou não se reescreve — estorne.',
          TIPO.tituloComBaixa,
        )
      }
      const dados = await conferirCorpoDoTitulo(cliente, req.body as CorpoDoTitulo)

      // **A DIREÇÃO não muda, e a recusa evita um 500 de verdade.** O número sai
      // de uma sequência POR LADO (`financial_payable_number_seq` /
      // `financial_receivable_number_seq`) e `uq_financial_titles_number` é
      // `(direction, number)` — global, sem `tenant_id`. Virar a direção
      // manteria o número do livro antigo e colidiria com o título que já o tem
      // no livro novo: violação de índice único, 500, e nenhuma frase que o
      // operador possa usar.
      //
      // Renumerar no `PUT` seria pior: o documento que a contabilidade já
      // registrou mudaria de identidade em silêncio. O caminho de trocar o lado
      // é cancelar e lançar outro, que é o mesmo que o contrato diz para todo
      // resto de estado final.
      if (dados.direction !== antes.direction) {
        throw camposInvalidos([
          {
            path: 'direction',
            message:
              'a direção do título não muda: o número é do livro dela. Cancele e lance outro.',
          },
        ])
      }

      await cliente.query(
        `UPDATE financial_titles
            SET direction = $2, partner_id = $3, partner_name = $4, document_number = $5,
                document_type_id = $6, chart_account_id = $7, cost_center_id = $8,
                payment_term_id = $9, issued_at = $10::date, competence_month = $11::date,
                total_cents = $12, notes = $13, updated_at = now()
          WHERE id = $1`,
        [
          id,
          dados.direction,
          dados.partnerId,
          await nomeDoParceiro(cliente, dados.partnerId),
          dados.documentNumber,
          dados.documentTypeId,
          dados.chartAccountId,
          dados.costCenterId,
          dados.paymentTermId,
          dados.issuedAt,
          dados.competenceMonth,
          dados.parcelas.reduce((soma, p) => soma + p.amountCents, 0),
          dados.notes,
        ],
      )
      // `PUT` substitui o título INTEIRO, parcelas junto: apagar e regravar, e
      // não casar linha a linha — casamento parcial ressuscitaria a parcela que
      // o operador apagou na tela. O `DELETE` é seguro justamente porque o
      // título não tem baixa: nenhuma `financial_settlements` aponta para cá.
      await cliente.query('DELETE FROM financial_installments WHERE title_id = $1', [id])
      await gravarParcelas(cliente, empresa, id, dados.parcelas)

      const depois = await tituloPorId(cliente, id)
      if (depois === undefined) throw new Error('título recém-atualizado não foi encontrado')
      return reply.send(await tituloInteiro(cliente, depois))
    },

    CancelFinancialTitle: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const { id } = req.params as { id: string }

      const titulo = await tituloPorId(cliente, id)
      if (titulo === undefined) throw naoEncontrado('Título não encontrado.')
      if (titulo.status === 'cancelled') {
        // Repetir o gesto não é erro do operador, mas responder 200 faria a tela
        // concluir que houve um segundo cancelamento.
        throw conflito('Este título já está cancelado.', TIPO.transicaoInvalida)
      }
      if (await tituloTemBaixa(cliente, id)) {
        throw conflito(
          'Este título já tem baixa. Dinheiro que andou não se cancela — estorne.',
          TIPO.tituloComBaixa,
        )
      }
      await cliente.query(
        `UPDATE financial_titles SET status = 'cancelled', updated_at = now() WHERE id = $1`,
        [id],
      )
      // **O verbo derivado MENTE aqui**: o método é POST, e o padrão de
      // `registro.ts` traduziria isso para `create` — o rastro diria que este
      // título nasceu agora. É o mesmo caso de `POST /api/quotes/{id}/cancel`, e
      // a correção é a mesma: o handler declara o verbo quando o sabe melhor.
      //
      // `linhaId` vai junto de propósito. `auditar` SUBSTITUI o rastro derivado
      // em vez de somar a ele, então declarar só a ação apagaria o id da linha —
      // e um `audit_log` que diz "alguém cancelou" sem dizer o quê é pior que o
      // derivado errado.
      auditar(req, { acao: 'cancel', linhaId: id })
      const depois = await tituloPorId(cliente, id)
      if (depois === undefined) throw new Error('título recém-cancelado não foi encontrado')
      return reply.send(await tituloInteiro(cliente, depois))
    },

    ListFinancialInstallments: async (req, reply) => {
      const recorte = recorteDasParcelas(req.query as PedidoDeLista, req.query as FiltroDeParcela)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarParcelas(req.db, recorte)
      const baixas = await baixasDasParcelas(
        req.db,
        linhas.map((l) => l.id),
      )
      return reply.send({
        rows: linhas.map((linha) => parcelaParaDto(linha, baixas.get(linha.id) ?? [])),
        total,
      })
    },

    SettleInstallment: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDaBaixa

      const destino = conferirDestino(corpo, 'bankAccountId', 'cashRegisterId')
      const registrada = await comRecusaTraduzida(() =>
        baixar(
          cliente,
          empresa,
          {
            installmentId: id,
            amountCents: corpo.amountCents ?? 0,
            paymentModeId: corpo.paymentModeId ?? '',
            destino,
            settledOn: corpo.settledOn ?? undefined,
            interestCents: corpo.interestCents ?? 0,
            fineCents: corpo.fineCents ?? 0,
            discountCents: corpo.discountCents ?? 0,
            notes: corpo.notes ?? null,
            employeeId: req.session.employeeId,
          },
          req.poder as Poder | null,
        ),
      )
      // A exceção CONCEDIDA vira rastro, ao lado do rastro da escrita. Declarar
      // só o override faria a linha `create` da baixa desaparecer — `auditar`
      // SUBSTITUI o derivado —, e a baixa excepcional ficaria com menos rastro
      // que a comum, que é o contrário do que se quer.
      auditarQuitacaoAMenor(req, registrada.id, registrada.excecao)

      const baixa = await baixaPorId(cliente, registrada.id)
      if (baixa === undefined) throw new Error('baixa recém-criada não foi encontrada')
      return reply.code(201).send(baixaParaDto(baixa))
    },

    SettleBatch: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDoLote

      const destino = conferirDestino(corpo, 'bankAccountId', 'cashRegisterId')
      const itens = conferirItensDoLote(corpo.items)
      const lote = await comRecusaTraduzida(() =>
        baixarEmLote(
          cliente,
          empresa,
          {
            itens,
            paymentModeId: corpo.paymentModeId ?? '',
            destino,
            settledOn: corpo.settledOn ?? undefined,
            notes: corpo.notes ?? null,
            employeeId: req.session.employeeId,
          },
          req.poder as Poder | null,
        ),
      )
      const baixas = await baixasDoLote(cliente, lote.batchId)
      // As exceções do LOTE, uma linha por parcela abatida a menor — e todas com
      // o `batchId`, que é o que permite reconstituir o ato inteiro depois.
      for (const registrada of lote.baixas) {
        if (registrada.excecao === null) continue
        auditar(req, {
          acao: 'override',
          linhaId: registrada.id,
          detalhe: {
            permission: registrada.excecao.permissao,
            field: registrada.excecao.campo,
            requested: registrada.excecao.pedido,
            limit: registrada.excecao.limite,
            batchId: lote.batchId,
          },
        })
      }
      // UMA linha de rastro para N baixas, e o identificador é o `batchId` — que
      // é justamente o que amarra as N. `linhaId: null` DECLARA que não há uma
      // linha só, e isso é diferente de esquecer: o derivado tentaria tirar o
      // `id` da resposta, e a resposta do lote não tem `id`, tem `batchId`.
      auditar(req, {
        linhaId: null,
        detalhe: { batchId: lote.batchId, parcelas: baixas.length },
      })
      return reply.code(201).send({
        batchId: lote.batchId,
        totalPaidCents: lote.totalCents,
        settlements: baixas.map(baixaParaDto),
      })
    },
  }
}

/**
 * O rastro da baixa e, quando houve, o da EXCEÇÃO.
 *
 * Sem exceção o handler não declara nada e o rastro derivado do caminho serve —
 * é o que faz toda baixa nascer auditada sem ninguém lembrar. Com exceção saem
 * DUAS linhas: a escrita (com o mesmo `linhaId`) e o override dizendo por que
 * ela foi permitida. Esse "por quê" é o que nenhum padrão derivado sabe: o saldo
 * da parcela não é coluna do rastro, e nenhum `NEW`/`OLD` de trigger o conteria.
 */
function auditarQuitacaoAMenor(
  req: FastifyRequest,
  baixaId: string,
  excecao: QuitacaoAMenor | null,
): void {
  if (excecao === null) return
  auditar(req, { linhaId: baixaId })
  auditar(req, {
    acao: 'override',
    linhaId: baixaId,
    detalhe: {
      permission: excecao.permissao,
      field: excecao.campo,
      requested: excecao.pedido,
      limit: excecao.limite,
    },
  })
}

// --- a tradução da recusa em status HTTP ---------------------------------------

/**
 * `BaixaRecusada` carrega o MOTIVO, e é aqui que ele vira status e URN.
 *
 * A separação existe porque `baixa.ts` é domínio e não conhece HTTP — e porque o
 * mesmo motivo sai com status diferente conforme quem pergunta: parcela
 * inexistente é 404 no caminho por id e seria 409 dentro de um lote se o
 * contrato assim pedisse. Hoje as duas são 404, e a decisão fica visível numa
 * função só em vez de espalhada por dois handlers.
 */
async function comRecusaTraduzida<T>(acao: () => Promise<T>): Promise<T> {
  try {
    return await acao()
  } catch (erro) {
    if (!(erro instanceof BaixaRecusada)) throw erro
    switch (erro.motivo) {
      case 'parcela-inexistente':
        throw naoEncontrado(erro.message)
      case 'parcela-ja-quitada':
        throw conflito(erro.message, TIPO.parcelaJaQuitada)
      case 'valor-acima-do-saldo':
        throw conflito(erro.message, TIPO.valorAcimaDoSaldo)
      case 'titulo-cancelado':
        throw conflito(erro.message, TIPO.transicaoInvalida)
      case 'modo-nao-quita':
        throw camposInvalidos([{ path: 'paymentModeId', message: erro.message }])
    }
  }
}

// --- validação do corpo -------------------------------------------------------

type DadosConferidos = {
  direction: 'payable' | 'receivable'
  partnerId: string
  documentNumber: string | null
  documentTypeId: string | null
  chartAccountId: string | null
  costCenterId: string | null
  paymentTermId: string | null
  issuedAt: string
  competenceMonth: string | null
  notes: string | null
  parcelas: ParcelaPedida[]
}

/**
 * As quatro recusas de corpo que o contrato nomeia, todas em `fields[]` juntas.
 *
 * Uma por requisição faria o operador corrigir a parcela 1, reenviar e descobrir
 * a 4 — o mesmo laço que o `fields[]` existe para evitar.
 *
 * **O PAPEL da parte é conferido contra o `direction`**, e é a recusa que só o
 * servidor pode fazer: `payable` é conta a PAGAR e a contraparte tem de ser
 * fornecedor; `receivable` é a receber, e cliente. Sem isso, o financeiro
 * acumula contas a pagar para clientes — que passa despercebido até o relatório
 * de fornecedores não fechar.
 */
async function conferirCorpoDoTitulo(
  cliente: PoolClient,
  corpo: CorpoDoTitulo,
): Promise<DadosConferidos> {
  const problemas: ErroDeCampo[] = []

  const direction =
    corpo.direction === 'payable' || corpo.direction === 'receivable' ? corpo.direction : null
  if (direction === null) {
    problemas.push({ path: 'direction', message: 'informe `payable` ou `receivable`' })
  }

  const partnerId = corpo.partnerId ?? null
  if (partnerId === null) problemas.push({ path: 'partnerId', message: 'informe a contraparte' })

  const issuedAt = corpo.issuedAt ?? null
  if (issuedAt === null) problemas.push({ path: 'issuedAt', message: 'informe a data de emissão' })

  // Competência é MÊS, e o `ck_financial_titles_competencia` já recusa dia
  // diferente de 1 — a conferência aqui é para o erro sair 400 com o campo, e
  // não 500 com uma violação de CHECK que a tela não sabe ler.
  const competenceMonth = corpo.competenceMonth ?? null
  if (competenceMonth !== null && !competenceMonth.endsWith('-01')) {
    problemas.push({
      path: 'competenceMonth',
      message: 'a competência é um MÊS: use o dia 1 (`YYYY-MM-01`)',
    })
  }

  const parcelas = conferirParcelas(corpo.installments ?? [], problemas)

  if (problemas.length > 0) throw camposInvalidos(problemas)

  const conferido = {
    direction: direction as 'payable' | 'receivable',
    partnerId: partnerId as string,
    documentNumber: corpo.documentNumber ?? null,
    documentTypeId: corpo.documentTypeId ?? null,
    chartAccountId: corpo.chartAccountId ?? null,
    costCenterId: corpo.costCenterId ?? null,
    paymentTermId: corpo.paymentTermId ?? null,
    issuedAt: issuedAt as string,
    competenceMonth,
    notes: corpo.notes ?? null,
    parcelas,
  }

  // As referências, depois da forma: consultar o banco para um corpo que já é
  // inválido gasta ida ao banco por erro de digitação.
  await conferirPapelDaParte(cliente, conferido.direction, conferido.partnerId)
  await conferirContaContabilDoTitulo(cliente, conferido.chartAccountId)
  await conferirCentroDeCusto(cliente, conferido.costCenterId)
  return conferido
}

/**
 * `chart_account_id` do TÍTULO aponta `chart_of_accounts` (`0070`, por empresa e
 * em árvore) — e não `catalog_lookups`, que é para onde o do MOVIMENTO aponta.
 *
 * As duas pontas divergem porque nasceram em migrações diferentes: a `0065` é
 * anterior à `0070` e não podia referenciar uma tabela que ainda não existia
 * (migração não referencia o futuro). A dívida está declarada na `0065` e o
 * conserto é migração posterior que repointa a coluna do movimento — até lá, o
 * módulo confere cada uma contra a tabela que ela de fato referencia.
 */
async function conferirContaContabilDoTitulo(
  cliente: PoolClient,
  chartAccountId: string | null,
): Promise<void> {
  if (chartAccountId === null) return
  const { rows } = await cliente.query<{ kind: string; active: boolean }>(
    'SELECT kind, active FROM chart_of_accounts WHERE id = $1',
    [chartAccountId],
  )
  const linha = rows[0]
  if (linha === undefined) {
    throw camposInvalidos([{ path: 'chartAccountId', message: 'conta contábil não encontrada' }])
  }
  // Conta SINTÉTICA é agrupador: lançar nela é o erro clássico do plano de
  // contas, e o total do grupo passa a contar o dobro (o lançamento e o filho
  // que não existe).
  if (linha.kind !== 'analytical') {
    throw camposInvalidos([
      { path: 'chartAccountId', message: 'só conta analítica recebe lançamento' },
    ])
  }
  if (!linha.active) {
    throw camposInvalidos([{ path: 'chartAccountId', message: 'esta conta está inativa' }])
  }
}

function conferirParcelas(
  brutas: NonNullable<CorpoDoTitulo['installments']>,
  problemas: ErroDeCampo[],
): ParcelaPedida[] {
  if (brutas.length === 0) {
    problemas.push({ path: 'installments', message: 'o título tem ao menos uma parcela' })
    return []
  }
  const parcelas: ParcelaPedida[] = []
  const sequencias = new Set<number>()
  brutas.forEach((bruta, i) => {
    const valor = bruta.amountCents ?? 0
    if (!Number.isInteger(valor) || valor <= 0) {
      problemas.push({
        path: `installments.${i}.amountCents`,
        message: 'a parcela é inteiro positivo, em centavos',
      })
    }
    if (!bruta.dueDate) {
      problemas.push({ path: `installments.${i}.dueDate`, message: 'informe o vencimento' })
    }
    const sequence = bruta.sequence ?? 0
    // **`sequence` fora de 1..N é 400, e o N é o tamanho da lista mandada.** O
    // ordinal é como o operador chama a parcela ("a 3ª de 6"), e um documento
    // com as parcelas 1, 2 e 7 não é o mesmo documento visto de outra ordem — é
    // um documento com um buraco que ninguém sabe explicar.
    if (!Number.isInteger(sequence) || sequence < 1 || sequence > brutas.length) {
      problemas.push({
        path: `installments.${i}.sequence`,
        message: `o ordinal vai de 1 a ${brutas.length}`,
      })
    } else if (sequencias.has(sequence)) {
      problemas.push({
        path: `installments.${i}.sequence`,
        message: `o ordinal ${sequence} aparece mais de uma vez`,
      })
    }
    sequencias.add(sequence)
    parcelas.push({
      sequence,
      dueDate: bruta.dueDate ?? '',
      amountCents: valor,
      paymentModeId: bruta.paymentModeId ?? null,
      documentNumber: bruta.documentNumber ?? null,
    })
  })
  return parcelas
}

/** `payable` pede fornecedor; `receivable` pede cliente. */
async function conferirPapelDaParte(
  cliente: PoolClient,
  direction: 'payable' | 'receivable',
  partnerId: string,
): Promise<void> {
  const { rows } = await cliente.query<{ is_customer: boolean; is_supplier: boolean }>(
    'SELECT is_customer, is_supplier FROM partners WHERE id = $1',
    [partnerId],
  )
  const parceiro = rows[0]
  if (parceiro === undefined) {
    throw camposInvalidos([{ path: 'partnerId', message: 'parceiro não encontrado' }])
  }
  const papel = direction === 'payable' ? parceiro.is_supplier : parceiro.is_customer
  if (!papel) {
    throw camposInvalidos([
      {
        path: 'partnerId',
        message:
          direction === 'payable'
            ? 'conta a PAGAR pede um parceiro que seja fornecedor'
            : 'conta a RECEBER pede um parceiro que seja cliente',
      },
    ])
  }
}

function conferirItensDoLote(brutos: CorpoDoLote['items']): ItemDoLote[] {
  const lista = brutos ?? []
  if (lista.length === 0) {
    throw camposInvalidos([{ path: 'items', message: 'o lote não tem parcela nenhuma' }])
  }
  const problemas: ErroDeCampo[] = []
  const itens: ItemDoLote[] = []
  lista.forEach((bruto, i) => {
    if (!bruto.installmentId) {
      problemas.push({ path: `items.${i}.installmentId`, message: 'informe a parcela' })
    }
    const valor = bruto.amountCents ?? null
    if (valor !== null && (!Number.isInteger(valor) || valor <= 0)) {
      problemas.push({
        path: `items.${i}.amountCents`,
        message: 'o valor é inteiro positivo em centavos, ou ausente para o saldo integral',
      })
    }
    itens.push({
      installmentId: bruto.installmentId ?? '',
      amountCents: valor,
      interestCents: bruto.interestCents ?? 0,
      fineCents: bruto.fineCents ?? 0,
      discountCents: bruto.discountCents ?? 0,
    })
  })
  if (problemas.length > 0) throw camposInvalidos(problemas)
  return itens
}

// --- escrita ------------------------------------------------------------------

async function gravarParcelas(
  cliente: PoolClient,
  empresa: string,
  tituloId: string,
  parcelas: readonly ParcelaPedida[],
): Promise<void> {
  for (const parcela of parcelas) {
    await cliente.query(
      `INSERT INTO financial_installments
         (tenant_id, title_id, sequence, due_date, amount_cents, payment_mode_id, document_number)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7)`,
      [
        empresa,
        tituloId,
        parcela.sequence,
        parcela.dueDate,
        parcela.amountCents,
        parcela.paymentModeId,
        parcela.documentNumber,
      ],
    )
  }
}

async function nomeDoParceiro(cliente: PoolClient, partnerId: string): Promise<string> {
  const { rows } = await cliente.query<{ nome: string }>(
    'SELECT coalesce(trade_name, legal_name) AS nome FROM partners WHERE id = $1',
    [partnerId],
  )
  const nome = rows[0]?.nome
  if (nome === undefined) {
    throw camposInvalidos([{ path: 'partnerId', message: 'parceiro não encontrado' }])
  }
  return nome
}

// --- DTOs ---------------------------------------------------------------------

/** O título com as parcelas E as baixas de cada uma — o extrato do documento. */
async function tituloInteiro(cliente: PoolClient, titulo: LinhaDoTitulo): Promise<unknown> {
  const parcelas = await parcelasDoTitulo(cliente, titulo.id)
  const baixas = await baixasDasParcelas(
    cliente,
    parcelas.map((p) => p.id),
  )
  return tituloParaDto(
    titulo,
    parcelas.map((p) => parcelaParaDto(p, baixas.get(p.id) ?? [])),
  )
}

function tituloParaDto(linha: LinhaDoTitulo, installments: unknown[]): unknown {
  return {
    id: linha.id,
    direction: linha.direction,
    // `bigint` chega do `pg` como string, e é assim que ele sai: número de
    // documento se lê e se digita, não se soma.
    number: String(linha.number),
    documentNumber: linha.document_number,
    partnerId: linha.partner_id,
    partnerName: linha.partner_name,
    documentTypeId: linha.document_type_id,
    chartAccountId: linha.chart_account_id,
    costCenterId: linha.cost_center_id,
    paymentTermId: linha.payment_term_id,
    sourceType: linha.source_type,
    sourceId: linha.source_id,
    issuedAt: linha.issued_at,
    competenceMonth: linha.competence_month,
    totalCents: Number(linha.total_cents),
    settledCents: Number(linha.settled_cents),
    openCents: Number(linha.aberto),
    status: linha.status,
    notes: linha.notes,
    installments,
  }
}

/**
 * `baixas` AUSENTE omite `settlements`, e não o manda vazio.
 *
 * A diferença importa na LISTAGEM: um `[]` diria à tela "esta parcela não tem
 * baixa", e a lista não leu baixa nenhuma — ela não as busca de propósito, para
 * a página de 100 títulos não pagar a leitura de um extrato que a grade não
 * mostra. Ausente, o campo diz a verdade: "não veio nesta resposta". Quem quer o
 * extrato pede o DETALHE, que é onde o contrato promete as baixas.
 */
function parcelaParaDto(linha: LinhaDaParcela, baixas?: readonly LinhaDaBaixa[]): unknown {
  return {
    id: linha.id,
    titleId: linha.title_id,
    direction: linha.direction,
    titleNumber: String(linha.title_number),
    partnerId: linha.partner_id,
    partnerName: linha.partner_name,
    sequence: linha.sequence,
    dueDate: linha.due_date,
    amountCents: Number(linha.amount_cents),
    settledCents: Number(linha.settled_cents),
    openCents: Number(linha.aberto),
    status: linha.status,
    overdue: linha.overdue,
    paymentModeId: linha.payment_mode_id,
    documentNumber: linha.document_number,
    ...(baixas === undefined ? {} : { settlements: baixas.map(baixaParaDto) }),
  }
}

function baixaParaDto(linha: LinhaDaBaixa): unknown {
  return {
    id: linha.id,
    installmentId: linha.installment_id,
    settledOn: linha.settled_on,
    amountCents: Number(linha.amount_cents),
    interestCents: Number(linha.interest_cents),
    fineCents: Number(linha.fine_cents),
    discountCents: Number(linha.discount_cents),
    paidCents: Number(linha.paid_cents),
    paymentModeId: linha.payment_mode_id,
    bankAccountId: linha.bank_account_id,
    cashRegisterId: linha.cash_register_id,
    batchId: linha.batch_id,
    notes: linha.notes,
    createdAt: linha.created_at,
  }
}

function exigirCliente(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}
