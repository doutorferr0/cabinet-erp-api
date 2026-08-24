/**
 * As 14 operações da família `compras`, que estavam no contrato desde a web#316
 * respondendo **501**.
 *
 * ## O que a borda já garantiu quando um handler daqui roda
 *
 * Sessão (401), senha trocada (403), vínculo com a empresa (403) e — nas
 * ESCRITAS — a permissão `compras:editar` (403, `urn:cabinet:erro:papel-insuficiente`).
 * Nenhum handler daqui repete nada disso: a matriz de `classificacao.ts` é a
 * autoridade, e uma segunda conferência aqui seria a mais fraca das duas ganhando
 * por rodar depois.
 *
 * O que ela NÃO garante e cada handler decide:
 *
 * · **empresa ativa** — leitura de LISTA sem empresa é `{rows:[],total:0}`
 *   (semântica do contrato, e a borda nem abre conexão nesse caminho); detalhe
 *   por id e escrita são **409** `urn:cabinet:erro:sem-empresa-ativa`, e quem
 *   responde por elas é a própria borda, antes daqui.
 * · **estado do documento** — as transições e os dois PUT.
 *
 * ## Auditoria
 *
 * Nenhuma mutação daqui grava o rastro: a borda o emite no `onSend`, dentro da
 * transação do request, e este módulo declara O QUE fez — nunca COMO o rastro é
 * escrito. (`tests/arquitetura.test.ts` cobra isso pelo TEXTO, comentário
 * incluído: a tabela não pode ser nomeada em `src/modules/`.)
 *
 * Só os quatro caminhos com trecho fixo depois do parâmetro chamam `auditar` à
 * mão, e pelo motivo de sempre — `POST /purchase-orders/{id}/cancel` derivaria
 * `create`. As linhas correspondentes já moram em
 * `src/core/auditoria/entidades.ts`.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import { conflito, naoEncontrado, semEmpresaAtiva, TIPO } from '../../core/http/problema.ts'
import {
  itensDasOrdens,
  itensDosPedidos,
  listarOrdens,
  listarPedidos,
  listarPrevisao,
  listarReposicao,
  ordemParaDto,
  ordemPorId,
  pedidoParaDto,
  pedidoPorId,
  previsaoParaDto,
  type RecorteDaOrdem,
  type RecorteDaPrevisao,
  type RecorteDaReposicao,
  type RecorteDoPedido,
  recortarOrdens,
  recortarPedidos,
  recortarPrevisao,
  recortarReposicao,
  reposicaoParaDto,
} from './consulta.ts'
import { conferirOrdem, gravarItensDaOrdem, type OrdemNoCorpo } from './ordem.ts'
import {
  conferirPedido,
  gravarItensDoPedido,
  linhasEmOrdem,
  marcarLinhas,
  type PedidoNoCorpo,
  recalcularStatusDoPedido,
} from './pedido.ts'

export function rotasDeCompras(): Record<string, RouteHandlerMethod> {
  return {
    // ======================================================================
    // PEDIDO DE COMPRA
    // ======================================================================

    ListPurchaseRequests: async (req, reply) => {
      // O recorte vem ANTES de olhar a conexão: `sortBy` fora da whitelist é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recortarPedidos(req.query as RecorteDoPedido)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarPedidos(req.db, recorte)
      const itens = await itensDosPedidos(
        req.db,
        linhas.map((l) => l.id),
      )
      return reply.send({ rows: linhas.map((l) => comItens(l, itens)), total })
    },

    /**
     * **Sem empresa ativa aqui é 409, e não 404.**
     *
     * A borda não abre conexão quando não há empresa, e o contrato desta operação
     * declara `urn:cabinet:erro:sem-empresa-ativa` — é o código que ele reserva
     * para "este recurso exige empresa". Divergimos de `GetOrder`, que responde
     * 404 no mesmo caminho, e a divergência é do CONTRATO, não de gosto: lá o 409
     * não está declarado, aqui está.
     *
     * Um 404 aqui diria "esse pedido não existe" a quem só não escolheu empresa —
     * e o operador recém-criado, que é exatamente quem cai neste caminho, ficaria
     * procurando um documento em vez de escolher a empresa.
     */
    GetPurchaseRequest: async (req, reply) => {
      if (req.db === undefined) throw semEmpresaAtiva()
      const { id } = req.params as { id: string }
      return reply.send(await pedidoInteiro(req.db, id))
    },

    CreatePurchaseRequest: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const corpo = req.body as PedidoNoCorpo
      await conferirPedido(cliente, corpo)

      // **O número sai da SEQUÊNCIA, dentro do próprio `INSERT`** — nunca de
      // `MAX(number)+1`, que é como o legado dava o mesmo número a dois
      // operadores. Um comando só: sem leitura prévia, não há janela entre ler e
      // gravar. A `0090` explica por que a sequência não está no `DEFAULT` da
      // coluna (o `db:pull` não sobrevive a um default textual).
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO purchase_requests (tenant_id, number, issued_at, order_id, notes)
         VALUES ($1, nextval('purchase_request_number_seq')::text, $2, $3, $4)
         RETURNING id`,
        [empresa, corpo.issuedAt, corpo.orderId ?? null, corpo.notes ?? null],
      )
      const id = rows[0]?.id as string
      await gravarItensDoPedido(cliente, empresa, id, corpo)
      return reply.code(201).send(await pedidoInteiro(cliente, id))
    },

    /**
     * PUT substitui o pedido INTEIRO, `items` incluído.
     *
     * **409 quando alguma linha já foi levada por uma ordem.** O contrato explica:
     * mudar a origem por baixo da ordem deixaria o par `sourceRequestId` +
     * `sourceLineNumber` apontando para uma linha que virou outra coisa — com o
     * par intacto, que é o que torna o defeito invisível.
     */
    UpdatePurchaseRequest: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }
      const corpo = req.body as PedidoNoCorpo

      // A ordem importa: existe? o estado deixa? só então o corpo. Um corpo
      // inválido para um documento que não aceita alteração nenhuma tem de sair
      // 409, não 400.
      const antes = await exigirPedido(cliente, id)
      if (antes.status === 'cancelled') {
        throw conflito('Pedido cancelado não se reescreve.', TIPO.transicaoInvalida)
      }
      if ((await linhasEmOrdem(cliente, id)) > 0) {
        throw conflito(
          'Este pedido já tem linha levada por uma ordem de compra. Para desistir dela, cancele a ORDEM.',
          TIPO.itemJaEmOrdem,
        )
      }
      await conferirPedido(cliente, corpo)

      await cliente.query(
        `UPDATE purchase_requests
            SET issued_at = $2, order_id = $3, notes = $4, updated_at = now()
          WHERE id = $1`,
        [id, corpo.issuedAt, corpo.orderId ?? null, corpo.notes ?? null],
      )
      // Apagar e regravar, e não casar linha a linha: o contrato diz que o PUT
      // substitui os itens, e casamento parcial ressuscitaria a linha que o
      // operador apagou na tela. Seguro aqui porque nenhuma delas está em ordem —
      // é o que a guarda acima acabou de garantir.
      await cliente.query('DELETE FROM purchase_request_items WHERE purchase_request_id = $1', [id])
      await gravarItensDoPedido(cliente, empresa, id, corpo)
      await recalcularStatusDoPedido(cliente, id)
      return reply.send(await pedidoInteiro(cliente, id))
    },

    /**
     * Cancela o pedido. Operação própria e não campo no PUT, pelo mesmo desenho
     * de `quotes` e `orders`: um `status` aceito no corpo do PUT deixaria uma
     * reedição distraída cancelar o documento.
     */
    CancelPurchaseRequest: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      const antes = await exigirPedido(cliente, id)
      // Cancelar duas vezes é 409, e não 200 silencioso: o segundo pedido
      // significa que quem chamou não sabia do primeiro.
      if (antes.status === 'cancelled') {
        throw conflito('Este pedido já está cancelado.', TIPO.transicaoInvalida)
      }
      if ((await linhasEmOrdem(cliente, id)) > 0) {
        throw conflito(
          'Este pedido já tem linha comprada. Cancelar o pedido não desfaz a compra — cancele a ORDEM.',
          TIPO.itemJaEmOrdem,
        )
      }

      await cliente.query(
        `UPDATE purchase_requests SET status = 'cancelled', updated_at = now() WHERE id = $1`,
        [id],
      )
      await cliente.query(
        `UPDATE purchase_request_items SET status = 'cancelled'
          WHERE purchase_request_id = $1 AND status = 'open'`,
        [id],
      )
      // `POST` derivaria `create`. Mesmo motivo do cancelamento de orçamento.
      auditar(req, { acao: 'cancel' })
      return reply.send(await pedidoInteiro(cliente, id))
    },

    // ======================================================================
    // ORDEM DE COMPRA
    // ======================================================================

    ListPurchaseOrders: async (req, reply) => {
      const recorte = recortarOrdens(req.query as RecorteDaOrdem)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarOrdens(req.db, recorte)
      const itens = await itensDasOrdens(
        req.db,
        linhas.map((l) => l.id),
      )
      return reply.send({
        rows: linhas.map((l) =>
          ordemParaDto(
            l,
            itens.filter((i) => i.purchase_order_id === l.id),
          ),
        ),
        total,
      })
    },

    /** Sem empresa ativa é 409 — mesmo motivo de `GetPurchaseRequest`. */
    GetPurchaseOrder: async (req, reply) => {
      if (req.db === undefined) throw semEmpresaAtiva()
      const { id } = req.params as { id: string }
      return reply.send(await ordemInteira(req.db, id))
    },

    CreatePurchaseOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const corpo = req.body as OrdemNoCorpo

      const conferida = await conferirOrdem(cliente, corpo, undefined)
      const { rows } = await cliente.query<{ id: string }>(
        // O número sai da sequência no mesmo comando — ver `CreatePurchaseRequest`.
        `INSERT INTO purchase_orders
           (tenant_id, number, supplier_id, buying_tenant_id, ordered_at, expected_at,
            minimum_billing_cents, carrier_id, payment_term_id,
            discount_percent, surcharge_cents, subtotal_cents, total_cents, notes)
         VALUES ($1, nextval('purchase_order_number_seq')::text,
                 $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id`,
        [
          empresa,
          corpo.supplierId,
          corpo.buyingTenantId,
          corpo.orderedAt,
          corpo.expectedAt ?? null,
          conferida.minimumBillingCents,
          corpo.carrierId ?? null,
          corpo.paymentTermId ?? null,
          corpo.discountPercent,
          corpo.surchargeCents,
          conferida.subtotalCents,
          conferida.totalCents,
          corpo.notes ?? null,
        ],
      )
      const id = rows[0]?.id as string
      await gravarItensDaOrdem(cliente, empresa, id, conferida.linhas)
      await marcarLinhas(cliente, paresDeOrigem(conferida.linhas), 'ordered')
      return reply.code(201).send(await ordemInteira(cliente, id))
    },

    /**
     * PUT substitui a ordem INTEIRA.
     *
     * **409 na ordem já ENVIADA.** Depois do `send` o fornecedor tem o documento
     * na mão; o que muda a partir dali é data, e por `POST /{id}/reschedule`.
     */
    UpdatePurchaseOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }
      const corpo = req.body as OrdemNoCorpo

      const antes = await exigirOrdem(cliente, id)
      if (antes.status === 'sent') {
        throw conflito(
          'Ordem já enviada não se reescreve. O que muda depois do envio é data, por reagendamento.',
          TIPO.ordemJaEnviada,
        )
      }
      if (antes.status === 'cancelled') {
        throw conflito('Ordem cancelada não se reescreve.', TIPO.transicaoInvalida)
      }

      // Conferir ANTES de mexer em linha nenhuma: as três recusas valem no PUT
      // igualmente, e a do faturamento mínimo é a que mais importa aqui — é
      // editando que o comprador tira a linha que sustentava o mínimo.
      const conferida = await conferirOrdem(cliente, corpo, id)

      // As linhas que a ordem LARGA voltam a ficar abertas. Sem isto, editar uma
      // ordem para tirar uma linha deixaria a necessidade presa a um documento
      // que não a leva mais.
      const antigos = await paresDaOrdem(cliente, id)
      await cliente.query('DELETE FROM purchase_order_items WHERE purchase_order_id = $1', [id])
      await cliente.query(
        `UPDATE purchase_orders
            SET supplier_id = $2, buying_tenant_id = $3, ordered_at = $4, expected_at = $5,
                carrier_id = $6, payment_term_id = $7, discount_percent = $8,
                surcharge_cents = $9, subtotal_cents = $10, total_cents = $11,
                notes = $12, updated_at = now()
          WHERE id = $1`,
        [
          id,
          corpo.supplierId,
          corpo.buyingTenantId,
          corpo.orderedAt,
          corpo.expectedAt ?? null,
          corpo.carrierId ?? null,
          corpo.paymentTermId ?? null,
          corpo.discountPercent,
          corpo.surchargeCents,
          conferida.subtotalCents,
          conferida.totalCents,
          corpo.notes ?? null,
        ],
      )
      await gravarItensDaOrdem(cliente, empresa, id, conferida.linhas)

      const novos = paresDeOrigem(conferida.linhas)
      await marcarLinhas(cliente, semAsQueFicaram(antigos, novos), 'open')
      await marcarLinhas(cliente, novos, 'ordered')
      return reply.send(await ordemInteira(cliente, id))
    },

    /**
     * ENVIA a ordem: `status` vai a `sent` e `sentAt` é gravada.
     *
     * **409 na ordem já enviada** — reenviar aqui reescreveria `sentAt` e apagaria
     * quando a ordem de fato saiu, que é a data contra a qual todo atraso é
     * medido.
     */
    SendPurchaseOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }
      const corpo = (req.body ?? {}) as { sentAt?: string | null }

      const antes = await exigirOrdem(cliente, id)
      if (antes.status === 'sent') {
        throw conflito('Esta ordem já foi enviada.', TIPO.ordemJaEnviada)
      }
      if (antes.status === 'cancelled') {
        throw conflito('Ordem cancelada não se envia.', TIPO.transicaoInvalida)
      }

      // `sentAt` ausente é hoje, e "hoje" é do BANCO: `current_date` no servidor
      // de aplicação seria o relógio de outra máquina, e a data de envio é contra
      // a qual o atraso do fornecedor é medido.
      await cliente.query(
        `UPDATE purchase_orders
            SET status = 'sent', sent_at = COALESCE($2::date, current_date), updated_at = now()
          WHERE id = $1`,
        [id, corpo.sentAt ?? null],
      )
      auditar(req, { acao: 'send' })
      return reply.send(await ordemInteira(cliente, id))
    },

    /**
     * REAGENDA: a data nova vai para `rescheduledAt` e `expectedAt` fica onde
     * está.
     *
     * **As duas datas ficam, e é o ponto inteiro desta operação.** Sobrescrever
     * `expectedAt` faria a ordem sempre parecer no prazo — o fornecedor que
     * atrasou três vezes teria, no fim, uma data cumprida.
     */
    ReschedulePurchaseOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }
      const corpo = req.body as { expectedAt: string; reason: string }

      const antes = await exigirOrdem(cliente, id)
      // Só ordem ENVIADA se reagenda: antes do envio não há promessa a quebrar —
      // o que se muda é `expectedAt`, pelo PUT.
      if (antes.status !== 'sent') {
        throw conflito(
          'Só ordem enviada se reagenda. Antes do envio, a data muda pelo PUT.',
          TIPO.transicaoInvalida,
        )
      }
      // `ck_purchase_orders_reagenda_o_prometido` exige promessa original, e a
      // violação sairia 500. Aqui a mesma regra sai 409 dizendo o que fazer —
      // ainda que, na ordem já enviada, o "o que fazer" seja estreito: ver o
      // bloco `## Para o hub` da PR desta operação.
      if (antes.expected_at === null) {
        throw conflito(
          'Esta ordem não tem data prometida; reagendar seria prometer pela primeira vez.',
          TIPO.transicaoInvalida,
        )
      }

      // Reagendar de novo SOBRESCREVE `rescheduledAt`, e isso é aceito: a ordem
      // guarda a promessa ORIGINAL e a VIGENTE. O histórico completo é do log de
      // auditoria, que grava cada chamada desta operação.
      await cliente.query(
        `UPDATE purchase_orders
            SET rescheduled_at = $2, reschedule_reason = $3, updated_at = now()
          WHERE id = $1`,
        [id, corpo.expectedAt, corpo.reason],
      )
      auditar(req, { acao: 'reschedule' })
      return reply.send(await ordemInteira(cliente, id))
    },

    /**
     * Cancela a ordem e DEVOLVE as linhas de pedido que ela levava ao estado
     * `open`.
     *
     * **A devolução é a razão de esta operação existir em vez de um `status` no
     * PUT.** A ordem cancelada que deixasse as linhas marcadas como `ordered`
     * criaria necessidade órfã: peça que o cliente espera, que nenhuma ordem vai
     * trazer, e que nenhuma tela mostra como pendente.
     *
     * **Cancelar ordem ENVIADA é permitido**, e é decisão do contrato: o
     * fornecedor cancela pedido, e um sistema que só deixasse cancelar rascunho
     * obrigaria a operação a mentir sobre o que existe.
     */
    CancelPurchaseOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      const antes = await exigirOrdem(cliente, id)
      if (antes.status === 'cancelled') {
        throw conflito('Esta ordem já está cancelada.', TIPO.transicaoInvalida)
      }

      // Ler os pares ANTES de cancelar: o gatilho
      // `tg_purchase_orders_cancelamento_libera_itens` (`0057`) carimba
      // `released_at` no mesmo comando, e depois dele a consulta por
      // `released_at IS NULL` não acha mais nada.
      const pares = await paresDaOrdem(cliente, id)
      await cliente.query(
        `UPDATE purchase_orders SET status = 'cancelled', updated_at = now() WHERE id = $1`,
        [id],
      )
      // Só volta a `open` a linha de pedido que não foi cancelada por conta
      // própria — `marcarLinhas` escreve o estado, e o recálculo do cabeçalho vem
      // junto dele.
      await marcarLinhas(cliente, pares, 'open')
      auditar(req, { acao: 'cancel' })
      return reply.send(await ordemInteira(cliente, id))
    },

    // ======================================================================
    // AS DUAS CONSULTAS
    // ======================================================================

    GetPurchaseArrivalForecast: async (req, reply) => {
      const recorte = recortarPrevisao(req.query as RecorteDaPrevisao)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarPrevisao(req.db, recorte)
      return reply.send({ rows: linhas.map(previsaoParaDto), total })
    },

    GetPurchaseStockReplenishment: async (req, reply) => {
      const pedido = req.query as RecorteDaReposicao
      const recorte = recortarReposicao(pedido)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarReposicao(req.db, recorte, pedido.locationId)
      return reply.send({ rows: linhas.map(reposicaoParaDto), total })
    },
  }
}

// ============================================================================
// apoio
// ============================================================================

/** O documento com as linhas, como toda escrita o devolve. */
async function pedidoInteiro(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const cabecalho = await exigirPedido(cliente, id)
  const itens = await itensDosPedidos(cliente, [id])
  return pedidoParaDto(cabecalho, itens)
}

async function ordemInteira(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const cabecalho = await exigirOrdem(cliente, id)
  const itens = await itensDasOrdens(cliente, [id])
  return ordemParaDto(cabecalho, itens)
}

/**
 * 404 quando o documento não existe NESTA empresa.
 *
 * "Não existe nesta empresa" e "não existe" são a mesma resposta de propósito: a
 * política já recortou a tabela antes de o handler perguntar, e distinguir os dois
 * casos contaria a quem pediu que o id existe em outro lugar.
 */
async function exigirPedido(cliente: PoolClient, id: string) {
  const linha = await pedidoPorId(cliente, id)
  if (linha === undefined) throw naoEncontrado('Pedido de compra não encontrado.')
  return linha
}

async function exigirOrdem(cliente: PoolClient, id: string) {
  const linha = await ordemPorId(cliente, id)
  if (linha === undefined) throw naoEncontrado('Ordem de compra não encontrada.')
  return linha
}

type ParDeOrigem = { requestId: string; lineNumber: number }

function paresDeOrigem(
  linhas: readonly { sourceRequestId: string; sourceLineNumber: number }[],
): ParDeOrigem[] {
  return linhas.map((l) => ({ requestId: l.sourceRequestId, lineNumber: l.sourceLineNumber }))
}

/** Os pares de origem que a ordem leva AGORA — só os que ainda reservam. */
async function paresDaOrdem(cliente: PoolClient, ordemId: string): Promise<ParDeOrigem[]> {
  const { rows } = await cliente.query<{ source_request_id: string; source_line_number: number }>(
    `SELECT source_request_id, source_line_number
       FROM purchase_order_items
      WHERE purchase_order_id = $1 AND released_at IS NULL`,
    [ordemId],
  )
  return rows.map((r) => ({ requestId: r.source_request_id, lineNumber: r.source_line_number }))
}

/**
 * Os pares que a ordem LARGOU — os antigos que não estão entre os novos.
 *
 * Devolver a `open` um par que continua na ordem seria pior que não devolver
 * nenhum: a linha ficaria aberta e comprada ao mesmo tempo, e a tela de montar
 * ordem a ofereceria de novo.
 */
function semAsQueFicaram(
  antigos: readonly ParDeOrigem[],
  novos: readonly ParDeOrigem[],
): ParDeOrigem[] {
  const ficaram = new Set(novos.map((p) => `${p.requestId}#${p.lineNumber}`))
  return antigos.filter((p) => !ficaram.has(`${p.requestId}#${p.lineNumber}`))
}

function comItens(
  cabecalho: Parameters<typeof pedidoParaDto>[0],
  todos: Awaited<ReturnType<typeof itensDosPedidos>>,
): Record<string, unknown> {
  return pedidoParaDto(
    cabecalho,
    todos.filter((i) => i.purchase_request_id === cabecalho.id),
  )
}
