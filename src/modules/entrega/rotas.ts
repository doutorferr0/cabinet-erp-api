/**
 * As ROTAS do bloco físico da venda — a FASE A do contrato chegou.
 *
 * O módulo (`fluxo.ts`, `estados.ts`, `situacao.ts`) existe desde a `0062` e não
 * tinha porta: migração, invariante e bateria não dependem do contrato, e é
 * onde mora o risco. O que faltava era a forma HTTP, e ela agora está publicada.
 *
 * **Este arquivo COMPÕE e não reescreve.** Toda regra de escada, teto, trava e
 * reserva mora em `fluxo.ts`; toda derivação de degrau, em `estados.ts`; toda
 * leitura de situação, em `situacao.ts`. O que é destes handlers é o que só a
 * borda HTTP sabe: qual é o ator (da SESSÃO, nunca do corpo), qual DTO sai, e
 * qual URN carrega cada recusa.
 *
 * ## A tradução das recusas para URN, e por que ela mora aqui
 *
 * `fluxo.ts` recusa com `conflito(frase)` — 409 `about:blank`. A frase é a que o
 * operador lê e ela vem de `recusaDoAto`, em PT-BR, nomeando o degrau. O que
 * faltava é o discriminador de MÁQUINA: sem ele a tela vê "conflito" em cima de
 * cinco coisas com saídas diferentes (liberar mais, separar antes, abrir outro
 * romaneio, fechar, estornar) e não sabe qual oferecer.
 *
 * A tradução é aqui e não lá porque URN é vocabulário do CONTRATO, e `fluxo.ts`
 * é domínio: ele é chamado pela bateria e pelo painel sem passar por HTTP, e
 * fazê-lo importar `TIPO` acoplaria a regra ao transporte. O preço é que o
 * mapeamento é por comparação de teto — a mesma conta de `tetoDoAto`, refeita
 * antes de chamar, para saber QUAL degrau vai travar. Refazer a conta é barato;
 * o que não pode é o handler adivinhar pelo texto da frase, que é o defeito que
 * quebra na primeira revisão de redação.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import { bancoTipado } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado, TIPO, type TipoDeProblema } from '../../core/http/problema.ts'
import type { PedidoDeLista } from '../../core/listagem/consulta.ts'
import {
  entregaPorId,
  itensDoRomaneio,
  type LinhaDaEntrega,
  type LinhaDaFila,
  type LinhaDoRomaneio,
  listarEntregas,
  listarFila,
  recorteDaFila,
  recorteDeEntregas,
} from './consulta.ts'
import { type AtoFisico, type ProgressoDaLinha, situacaoDaLinha, tetoDoAto } from './estados.ts'
import {
  type Ator,
  abrirEntrega,
  cancelarEntrega,
  type EntregaGravada,
  entregarItem,
  type FatoGravado,
  fecharEntrega,
  liberarItem,
  separarItem,
} from './fluxo.ts'
import { type SituacaoDeItem, type SituacaoDoPedido, situacaoDoPedido } from './situacao.ts'

/**
 * A URN de cada degrau que pode travar.
 *
 * Três atos, três recusas, e elas NÃO são a mesma: "libere antes de separar" tem
 * a ação `liberar` na tela; "separe antes de entregar" tem `separar`; "acima do
 * vendido" não tem ação nenhuma — o operador digitou o número errado. Conflatá-las
 * num 409 genérico devolveria à tela a informação que o status já deu.
 */
const URN_DO_ATO: Record<AtoFisico, TipoDeProblema> = {
  release: TIPO.liberacaoAcimaDoVendido,
  pick: TIPO.separacaoSemLiberacao,
  deliver: TIPO.entregaSemSeparacao,
}

export function rotasDeEntrega(): Record<string, RouteHandlerMethod> {
  return {
    GetOrderFulfillment: async (req, reply) => {
      const { id } = req.params as { id: string }
      // Sem empresa ativa não há documento visível, e este caminho declara 409 —
      // é detalhe por id, não listagem. A borda já o recusou antes daqui; o
      // guarda existe porque `req.db` é `undefined` no mesmo caso e o tipo o
      // exige.
      if (req.db === undefined) throw conflito('Escolha uma empresa.', TIPO.semEmpresaAtiva)

      const situacao = await situacaoDoPedido(bancoTipado(req.db), id)
      if (situacao === undefined) throw naoEncontrado('Pedido de venda não encontrado.')
      return reply.send(paraDtoDaSituacao(situacao))
    },

    ReleaseOrderItem: async (req, reply) => {
      const fato = await lancarAto(req, 'release')
      return reply.send(fato)
    },

    PickOrderItem: async (req, reply) => {
      const fato = await lancarAto(req, 'pick')
      return reply.send(fato)
    },

    ListPickingQueue: async (req, reply) => {
      const consulta = req.query as PedidoDeLista & { orderId?: string }
      // O recorte vem ANTES de olhar a conexão: `sortBy` fora da whitelist é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recorteDaFila(consulta, consulta.orderId)

      // Sem empresa ativa a leitura de LISTA é vazia — semântica do contrato. O
      // operador recém-criado, ainda sem vínculo, não tem fila; não é erro dele.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarFila(req.db, recorte)
      return reply.send({ rows: linhas.map(paraDtoDaFila), total })
    },

    ListDeliveries: async (req, reply) => {
      const consulta = req.query as PedidoDeLista & { status?: string; orderId?: string }
      const recorte = recorteDeEntregas(consulta, consulta)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarEntregas(req.db, recorte)
      return reply.send({ rows: linhas.map(paraDtoDaEntrega), total })
    },

    GetDelivery: async (req, reply) => {
      const { id } = req.params as { id: string }
      if (req.db === undefined) throw conflito('Escolha uma empresa.', TIPO.semEmpresaAtiva)
      return reply.send(await romaneioInteiro(req.db, id))
    },

    CreateDelivery: async (req, reply) => {
      // A borda já garantiu empresa ativa: escrita sem empresa para nela, com
      // 409, antes de o handler existir.
      const cliente = req.db as PoolClient
      const corpo = req.body as {
        orderId: string
        scheduledFor?: string | null
        carrierId?: string | null
        carrierName?: string | null
        notes?: string | null
      }

      const gravada = await abrirEntrega(bancoTipado(cliente), atorDe(req), corpo)
      // O romaneio nasce VAZIO, então o detalhe sai com `items: []` — e sair com
      // a mesma forma do `GET` é o que permite a tela abrir a tela de conferência
      // direto da criação, sem uma segunda volta.
      return reply.code(201).send({ ...paraDtoDaEntrega(comoLinha(gravada, corpo)), items: [] })
    },

    AddDeliveryItem: async (req, reply) => {
      const { id } = req.params as { id: string }
      const corpo = req.body as { lineNumber: number; quantity: number; notes?: string | null }
      const cliente = req.db as PoolClient
      const banco = bancoTipado(cliente)

      // O romaneio primeiro: 404 de romaneio inexistente antes de qualquer conta
      // sobre a linha, senão o operador que errou o id do romaneio receberia uma
      // recusa sobre quantidade.
      const romaneio = await entregaPorId(cliente, id)
      if (romaneio === undefined) throw naoEncontrado('Entrega não encontrada.')
      if (romaneio.status !== 'open') {
        throw conflito('Só é possível lançar itens em entrega ABERTA.', TIPO.entregaFechada)
      }

      const alvo = { orderId: romaneio.order_id, lineNumber: corpo.lineNumber }
      await conferirTeto(cliente, alvo, 'deliver', corpo.quantity)

      const fato = await entregarItem(banco, atorDe(req), alvo, corpo.quantity, id, {
        notes: corpo.notes ?? null,
      })
      // O rastro é do ROMANEIO (o caminho é `/api/deliveries/:id/items`), mas o
      // que mudou de verdade foi a LINHA do pedido. `ENTIDADES` diz
      // `order_fulfillments`: é a tabela onde o fato entrou, e é por ela que
      // alguém procura "quem lançou esta entrega".
      return reply.send(await paraDtoDoFato(cliente, fato, alvo))
    },

    CloseDelivery: async (req, reply) => {
      const { id } = req.params as { id: string }
      const corpo = req.body as {
        deliveredAt: string
        receivedBy: string
        receivedDocument?: string | null
        signatureRef?: string | null
      }
      const cliente = req.db as PoolClient

      const antes = await entregaPorId(cliente, id)
      if (antes === undefined) throw naoEncontrado('Entrega não encontrada.')
      if (antes.status !== 'open') {
        throw conflito('Esta entrega já foi fechada ou cancelada.', TIPO.entregaFechada)
      }
      if ((await itensDoRomaneio(cliente, id)).length === 0) {
        // Romaneio vazio não fecha: some da fila de abertos, não conta nada, e
        // ninguém percebe até alguém procurar a peça.
        throw conflito('Entrega sem itens não pode ser fechada.', TIPO.entregaVazia)
      }

      await fecharEntrega(bancoTipado(cliente), atorDe(req), id, corpo)
      return reply.send(await romaneioInteiro(cliente, id))
    },

    CancelDelivery: async (req, reply) => {
      const { id } = req.params as { id: string }
      const cliente = req.db as PoolClient

      const antes = await entregaPorId(cliente, id)
      if (antes === undefined) throw naoEncontrado('Entrega não encontrada.')
      if (antes.status === 'closed') {
        throw conflito(
          'Entrega fechada não se cancela — o cliente já assinou.',
          TIPO.entregaFechada,
        )
      }

      await cancelarEntrega(bancoTipado(cliente), atorDe(req), id)
      // O verbo derivado do método seria `create` (é um POST); o rastro real é
      // `update` sobre o romaneio. O handler chama `auditar` porque o padrão
      // MENTE aqui — a mesma razão de `POST /api/quotes/{id}/cancel`.
      auditar(req, { acao: 'update', tabela: 'deliveries', linhaId: id })
      return reply.send(await romaneioInteiro(cliente, id))
    },
  }
}

// --- apoio -----------------------------------------------------------------

/**
 * Quem está operando, da SESSÃO.
 *
 * `employeeId` nunca vem do corpo: quem separou a peça não é afirmação que o
 * cliente faça sobre si mesmo. É a mesma regra que faz a sessão guardar id e
 * nunca poder.
 */
function atorDe(req: { session: { employeeId: string }; empresaAtiva: string | null }): Ator {
  return { empresa: req.empresaAtiva as string, employeeId: req.session.employeeId }
}

/**
 * O caminho comum de liberar e separar: mesma forma de corpo, mesmo alvo, mesma
 * tradução de recusa. O que muda é a função do módulo — e por isso ela é o
 * parâmetro, em vez de dois handlers com o mesmo corpo escrito duas vezes.
 */
async function lancarAto(
  req: {
    params: unknown
    body: unknown
    db?: PoolClient | undefined
    empresaAtiva: string | null
    session: { employeeId: string }
  },
  ato: Extract<AtoFisico, 'release' | 'pick'>,
): Promise<Record<string, unknown>> {
  const { id, lineNumber } = req.params as { id: string; lineNumber: number }
  const corpo = req.body as { quantity: number; locationId?: string | null; notes?: string | null }
  const cliente = req.db as PoolClient
  const alvo = { orderId: id, lineNumber }

  // O teto ANTES da chamada, para nomear o degrau. `fluxo.ts` recusa de novo
  // dentro da transação e com a trava — esta conta não substitui aquela, ela só
  // decide QUAL URN sai. Se as duas discordarem, quem manda é a de lá, porque é
  // ela que está atrás do `FOR UPDATE`.
  await conferirTeto(cliente, alvo, ato, corpo.quantity)

  const banco = bancoTipado(cliente)
  const ator = atorDe(req as Parameters<typeof atorDe>[0])
  const fato =
    ato === 'release'
      ? await liberarItem(banco, ator, alvo, corpo.quantity, corpo)
      : await separarItem(banco, ator, alvo, corpo.quantity, corpo)

  return await paraDtoDoFato(cliente, fato, alvo)
}

/**
 * Refaz a conta do teto para saber QUAL degrau trava, e recusa com a URN dele.
 *
 * É a terceira cópia da mesma regra (o CHECK da `0062`, `tetoDoAto`, e esta
 * chamada), e a duplicação é deliberada — as três respondem perguntas
 * diferentes. O CHECK garante que a incoerência nunca entra, inclusive por
 * script de carga; `tetoDoAto` sabe qual foi o excesso; esta diz à TELA o que
 * oferecer. Quem manda continua sendo o banco: se um dia discordarem, a escrita
 * falha e o pedido não passa, que é a ordem certa de errar.
 *
 * A linha é lida SEM trava aqui de propósito: travar duas vezes na mesma
 * transação não acrescenta garantia, e o `FOR UPDATE` de `fluxo.ts` acontece
 * logo depois, antes da escrita. O que esta leitura pode ter de errado é ficar
 * velha entre as duas — e nesse caso a recusa de lá é a que vale.
 */
async function conferirTeto(
  cliente: PoolClient,
  alvo: { orderId: string; lineNumber: number },
  ato: AtoFisico,
  quantidade: number,
): Promise<void> {
  const { rows } = await cliente.query<{
    quantity: string
    quantity_released: string
    quantity_picked: string
    quantity_delivered: string
  }>(
    `SELECT quantity, quantity_released, quantity_picked, quantity_delivered
       FROM order_items WHERE order_id = $1 AND line_number = $2`,
    [alvo.orderId, alvo.lineNumber],
  )
  const linha = rows[0]
  // Linha inexistente é 404 do módulo, não daqui — deixar passar mantém a
  // mensagem num lugar só.
  if (linha === undefined) return

  const progresso = numeros(linha)
  const teto = tetoDoAto(ato, progresso)
  if (quantidade > teto) {
    throw conflito(
      `Quantidade acima do disponível para este ato: pedido ${quantidade}, cabem ${teto}.`,
      URN_DO_ATO[ato],
    )
  }
}

function numeros(linha: {
  quantity: string
  quantity_released: string
  quantity_picked: string
  quantity_delivered: string
}): ProgressoDaLinha {
  return {
    quantity: Number(linha.quantity),
    quantity_released: Number(linha.quantity_released),
    quantity_picked: Number(linha.quantity_picked),
    quantity_delivered: Number(linha.quantity_delivered),
  }
}

/** O romaneio com o que foi lançado nele. 404 quando a empresa declarada não o tem. */
async function romaneioInteiro(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const romaneio = await entregaPorId(cliente, id)
  if (romaneio === undefined) throw naoEncontrado('Entrega não encontrada.')
  const itens = await itensDoRomaneio(cliente, id)
  return { ...paraDtoDaEntrega(romaneio), items: itens.map(paraDtoDoItemDoRomaneio) }
}

/**
 * O fato + o progresso RESULTANTE da linha, numa resposta só.
 *
 * A segunda leitura existe porque o número que a tela mostra tem de ser o que
 * FICOU gravado, não o que o cliente somaria: com dois operadores na mesma linha,
 * a soma do cliente diverge do banco na primeira concorrência, e o sintoma é uma
 * grade que "volta" ao recarregar.
 */
async function paraDtoDoFato(
  cliente: PoolClient,
  fato: FatoGravado,
  alvo: { orderId: string; lineNumber: number },
): Promise<Record<string, unknown>> {
  const situacao = await situacaoDoPedido(bancoTipado(cliente), alvo.orderId)
  const item = situacao?.itens.find((linha) => linha.lineNumber === alvo.lineNumber)

  return {
    id: fato.id,
    kind: fato.kind,
    quantity: Number(fato.quantity),
    locationId: fato.location_id,
    deliveryId: fato.delivery_id,
    stockMovementId: fato.stock_movement_id,
    occurredAt: fato.occurred_at,
    item: item === undefined ? undefined : paraDtoDoItem(item),
  }
}

function paraDtoDaSituacao(situacao: SituacaoDoPedido): Record<string, unknown> {
  return {
    orderId: situacao.orderId,
    orderNumber: situacao.orderNumber,
    status: situacao.status,
    physicalState: situacao.estado,
    percentDelivered: situacao.percentualEntregue,
    items: situacao.itens.map(paraDtoDoItem),
  }
}

/**
 * O item da situação em DTO. A tradução é nome a nome e não um `spread`
 * renomeando: o módulo fala PT-BR e o contrato fala inglês, e escrever a
 * correspondência por extenso é o que faz um campo novo do módulo NÃO vazar para
 * a resposta sem alguém decidir — o serializador do Fastify o apagaria em
 * silêncio, e o silêncio é o problema.
 */
function paraDtoDoItem(item: SituacaoDeItem): Record<string, unknown> {
  return {
    lineNumber: item.lineNumber,
    description: item.description,
    environmentCode: item.environmentCode,
    environmentName: item.environmentName,
    quantity: item.quantity,
    quantityReleased: item.quantityReleased,
    quantityPicked: item.quantityPicked,
    quantityDelivered: item.quantityDelivered,
    physicalState: item.estado,
    partial: item.parcial,
    pendingRelease: item.aLiberar,
    pendingPick: item.aSeparar,
    pendingDelivery: item.aEntregar,
    percentDelivered: item.percentualEntregue,
    scheduledDeliveryAt: item.scheduledDeliveryAt,
    scheduledDateInherited: item.dataHerdada,
  }
}

function paraDtoDaFila(linha: LinhaDaFila): Record<string, unknown> {
  return {
    orderId: linha.order_id,
    orderNumber: String(linha.order_number),
    customerName: linha.customer_name,
    lineNumber: linha.line_number,
    description: linha.description,
    environmentName: linha.environment_name,
    pendingPick: Number(linha.pending_pick),
    scheduledDeliveryAt: linha.scheduled_delivery_at,
  }
}

function paraDtoDaEntrega(linha: LinhaDaEntrega): Record<string, unknown> {
  return {
    id: linha.id,
    // `bigint` no banco, string no contrato — a mesma escolha de `orders.number`:
    // número de documento se lê e se digita, não se soma.
    number: String(linha.number),
    orderId: linha.order_id,
    orderNumber: linha.order_number === null ? null : String(linha.order_number),
    customerName: linha.customer_name,
    status: linha.status,
    scheduledFor: linha.scheduled_for,
    deliveredAt: linha.delivered_at,
    carrierId: linha.carrier_id,
    carrierName: linha.carrier_name,
    receivedBy: linha.received_by,
    receivedDocument: linha.received_document,
    signatureRef: linha.signature_ref,
    closedAt: linha.closed_at,
    notes: linha.notes,
  }
}

function paraDtoDoItemDoRomaneio(linha: LinhaDoRomaneio): Record<string, unknown> {
  return {
    lineNumber: linha.line_number,
    description: linha.description,
    environmentName: linha.environment_name,
    quantity: Number(linha.quantity),
    occurredAt: linha.occurred_at,
    notes: linha.notes,
  }
}

/**
 * A entrega recém-aberta na forma que o DTO espera.
 *
 * `abrirEntrega` devolve as colunas da tabela e não faz a junção com `orders` —
 * ela é escrita, não leitura. Reconsultar só para preencher `orderNumber` e
 * `customerName` seria uma volta ao banco para dado que o `201` pode dispensar:
 * quem acabou de criar sabe qual pedido pediu. Os dois saem `null`, e o `GET`
 * os traz.
 */
function comoLinha(
  gravada: EntregaGravada,
  corpo: { notes?: string | null; carrierName?: string | null },
): LinhaDaEntrega {
  return {
    id: gravada.id,
    number: String(gravada.number),
    order_id: gravada.order_id,
    order_number: null as unknown as string,
    customer_name: null as unknown as string,
    status: gravada.status,
    scheduled_for: gravada.scheduled_for,
    delivered_at: gravada.delivered_at,
    carrier_id: gravada.carrier_id,
    carrier_name: gravada.carrier_name ?? corpo.carrierName ?? null,
    received_by: gravada.received_by,
    received_document: null,
    signature_ref: null,
    closed_at: gravada.closed_at,
    notes: corpo.notes ?? null,
  }
}

/** Reexportado para a bateria, que confere a whitelist contra o contrato. */
export { CAMPOS_DA_ENTREGA, CAMPOS_DA_FILA } from './consulta.ts'

/** Usado pelo teste de derivação — a mesma função que a situação usa. */
export { situacaoDaLinha }
