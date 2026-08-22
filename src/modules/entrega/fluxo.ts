/**
 * LIBERAR → SEPARAR → ENTREGAR → FECHAR: o ciclo físico do pedido de venda.
 *
 * É o bloco operacional que o legado Softlux tem inteiro
 * (`comparativo-softlux/04-movimentacao-estoque.md`) e que o Cabinet não tinha.
 * As quatro operações vivem aqui, e NÃO há rota para nenhuma delas — o contrato
 * do `cabinet-erp-web` não declara uma linha sobre separação ou entrega (medido
 * na `main`, 65 caminhos / 95 operações, 2026-08-22), e rota que não está no
 * contrato não existe neste repo.
 *
 * **O que isso significa na prática, e por que o módulo entra assim mesmo:** o
 * bloqueio do contrato impede a ROTA, não a REGRA. Migração, invariante e
 * bateria não dependem dele, e é onde mora o risco de vazar peça entre empresas
 * ou baixar estoque duas vezes. A forma HTTP — nomes de campo, URNs de erro,
 * shape do corpo — é o que espera a FASE A, e está listada na **api#120**.
 *
 * ## As quatro invariantes, e quem as garante
 *
 *   1. **Ordem da escada.** Não se separa o que não foi liberado, não se entrega
 *      o que não foi separado, não se libera mais do que foi vendido. Garante o
 *      CHECK `ck_order_items_fisico_monotono` da `0037` — no BANCO, para toda
 *      escrita, inclusive a que não passa por aqui. `recusaDoAto` (`estados.ts`)
 *      dá a frase em PT-BR ANTES, para que o operador saiba qual degrau travou.
 *
 *   2. **O cache reconcilia com o log.** `order_items.quantity_*` é derivado de
 *      `order_fulfillments`, como `stock_balances` é do kardex. Os dois nascem
 *      na MESMA transação, sempre — nunca há um sem o outro, porque um sem o
 *      outro é a divergência que só aparece meses depois, quando ninguém mais
 *      sabe qual dos dois está certo.
 *
 *   3. **A separação baixa estoque, e é UMA transação com a escrita do fato.** O
 *      kardex ganha um movimento com `source_type = 'sale'` e `source_id` = o
 *      pedido — a origem tipada que a `0035` criou exatamente para isto. Baixar
 *      em conexão à parte deixaria movimento fantasma no ROLLBACK; baixar depois
 *      do COMMIT perderia a baixa na queda. É a mesma decisão do `audit_log`.
 *
 *   4. **A reserva anda com a escada.** Liberar RESERVA
 *      (`stock_balances.quantity_allocated` +), separar CONSOME (allocated −, qty
 *      −). O disponível que a próxima venda vê já desconta o que esta prometeu.
 *      A `0035` criou a coluna declarando, no próprio cabeçalho, que ela "só
 *      ganha sentido com a separação de venda". Ganhou aqui.
 *
 * ## O depósito sai da LIBERAÇÃO, não da separação
 *
 * Reservar num galpão e baixar de outro deixaria `quantity_allocated` preso no
 * primeiro para sempre — e o sintoma seria disponível menor que o real, num
 * depósito, sem nada errado à vista. Então a liberação resolve o depósito uma
 * vez, grava em `order_fulfillments.location_id`, e a separação LÊ o da última
 * liberação daquela linha. Passar `locationId` na separação é possível e é a
 * exceção: só o operador que sabe que a peça mudou de galpão deveria usá-lo, e é
 * ele quem paga o acerto da reserva.
 *
 * **Limite declarado:** liberar a mesma linha de DOIS depósitos e separar de um
 * terceiro não é impedido, e nesse caso a reserva sai do último liberado. O caso
 * existe (peça que chega dividida), e o desenho que o resolve — uma reserva por
 * linha de liberação, a `Allocation` do Saleor que a `0035` deixou de fora — é o
 * que a nota `divergido:` daquela migração inventaria. Não entra sem tela que o
 * peça: agregado que ninguém consulta é dívida com juros.
 */

import { and, desc, eq, isNotNull, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'
import { depositoPadrao } from '../estoque/deposito.ts'
import { lerDeposito } from '../estoque/depositos.ts'
import { lancarMovimento } from '../estoque/lancamento.ts'
import { reservarEstoque } from '../estoque/reserva.ts'
import {
  type AtoFisico,
  COLUNA_DO_ATO,
  type ProgressoDaLinha,
  recusaDoAto,
  situacaoDaLinha,
} from './estados.ts'

/** Quem está operando. `employeeId` é o da SESSÃO — nunca do corpo: quem separou
 *  a peça não é afirmação que o cliente faça sobre si mesmo. */
export type Ator = { empresa: string; employeeId: string | null }

/** A linha do pedido sobre a qual o ato acontece. */
export type AlvoDoAto = { orderId: string; lineNumber: number }

export type FatoGravado = {
  id: string
  kind: AtoFisico
  quantity: number
  location_id: string | null
  delivery_id: string | null
  stock_movement_id: string | null
  occurred_at: string
}

/**
 * A liberação: a peça passa a poder ser separada, e o saldo a reserva.
 *
 * **É aqui que o "gate com permissão" do legado vai morar**, e ele NÃO está
 * implementado — de propósito, não por esquecimento. `venda:liberar-entrega`
 * seria uma permissão sem caminho que a exija, e `permissoes.ts` fecha por
 * escrito que isso é fantasia de catálogo (`tests/permissoes.test.ts` reprova
 * quem acrescentar uma). Ela nasce junto da rota, como `depositos:gerenciar`
 * nasceu junto de `/api/stock-locations`. Até lá o gate real é o CHECK monótono,
 * que não depende de papel nenhum: quem pular a liberação não separa.
 */
export async function liberarItem(
  banco: BancoTipado,
  ator: Ator,
  alvo: AlvoDoAto,
  quantidade: number,
  opcoes: { locationId?: string | null; notes?: string | null } = {},
): Promise<FatoGravado> {
  const item = await travarItem(banco, alvo)
  conferir('release', quantidade, item)

  // Só peça reserva. Linha de serviço não tem variante, e resolver depósito para
  // ela apontaria a instalação de uma cozinha para uma prateleira.
  const local =
    item.variant_id === null ? null : await ondeSeparar(banco, ator.empresa, opcoes.locationId)

  if (item.variant_id !== null && local !== null) {
    await reservarEstoque(banco, {
      empresa: ator.empresa,
      variantId: item.variant_id,
      locationId: local,
      delta: quantidade,
    })
  }

  return await gravarFato(banco, ator, alvo, 'release', quantidade, {
    locationId: local,
    notes: opcoes.notes ?? null,
  })
}

/**
 * A separação: a peça sai da prateleira. É o ato que BAIXA estoque.
 *
 * O movimento do kardex nasce com `source_type = 'sale'` e `source_id` = o
 * pedido, e por isso o estorno não precisa mais caçar `reason` — que é texto
 * livre digitado por gente, e casar texto livre para desfazer efeito físico é
 * como o estorno erra a linha (`0035`).
 *
 * **A baixa NÃO recusa saldo negativo**, ao contrário do lançamento de tela.
 * Peça vendida sai antes de a nota de entrada ser lançada: é a rotina da loja, e
 * recusar aqui pararia a entrega por causa da papelada do fornecedor. Ver o
 * cabeçalho de `reserva.ts`, onde a assimetria está declarada.
 */
export async function separarItem(
  banco: BancoTipado,
  ator: Ator,
  alvo: AlvoDoAto,
  quantidade: number,
  opcoes: { locationId?: string | null; notes?: string | null } = {},
): Promise<FatoGravado> {
  const item = await travarItem(banco, alvo)
  conferir('pick', quantidade, item)

  let local: string | null = null
  let movimento: string | null = null

  if (item.variant_id !== null) {
    // O depósito da LIBERAÇÃO, não um resolvido de novo — ver o cabeçalho. O
    // `locationId` explícito ganha dele: é o operador dizendo que a peça mudou
    // de galpão, e ele é quem sabe.
    local =
      opcoes.locationId !== undefined && opcoes.locationId !== null
        ? await ondeSeparar(banco, ator.empresa, opcoes.locationId)
        : ((await depositoDaLiberacao(banco, alvo)) ??
          (await ondeSeparar(banco, ator.empresa, null)))

    // A reserva morre junto com a baixa: a peça deixa de estar prometida porque
    // deixou de estar lá. Duas escritas, uma transação — separar e continuar
    // reservado contaria a mesma peça duas vezes para a próxima venda.
    await reservarEstoque(banco, {
      empresa: ator.empresa,
      variantId: item.variant_id,
      locationId: local,
      delta: -quantidade,
    })

    // A sequência das cinco escritas do kardex mora em `lancamento.ts` e é uma
    // só — a separação é o TERCEIRO caminho até `stock_movements` (tela,
    // recebimento de compra, e agora ela), e a ordem das travas em três cópias
    // seria o deadlock que aparece só sob concorrência.
    //
    // `permitirNegativo` é o que a separação tem de próprio: peça vendida sai
    // antes de a nota do fornecedor entrar, e recusar aqui pararia a expedição
    // pela papelada de terceiro. As outras duas origens seguem recusando.
    const gravado = await lancarMovimento(banco, {
      empresa: ator.empresa,
      varianteId: item.variant_id,
      localId: local,
      delta: -quantidade,
      motivo: `Separação do pedido ${item.order_number}, item ${alvo.lineNumber}`,
      funcionarioId: ator.employeeId,
      origem: { tipo: 'sale', documento: alvo.orderId },
      permitirNegativo: true,
    })
    movimento = gravado.id
  }

  return await gravarFato(banco, ator, alvo, 'pick', quantidade, {
    locationId: local,
    stockMovementId: movimento,
    notes: opcoes.notes ?? null,
  })
}

/**
 * A entrega: a peça sai com o romaneio, e SEMPRE com um — o CHECK do par
 * (`ck_order_fulfillments_entrega_tem_romaneio`) recusa entrega sem documento.
 *
 * Não mexe em estoque: a peça já saiu do galpão na separação. Baixar de novo
 * aqui é o defeito clássico do módulo de expedição — o saldo cai duas vezes e a
 * conferência do mês não fecha.
 */
export async function entregarItem(
  banco: BancoTipado,
  ator: Ator,
  alvo: AlvoDoAto,
  quantidade: number,
  entregaId: string,
  opcoes: { notes?: string | null } = {},
): Promise<FatoGravado> {
  const item = await travarItem(banco, alvo)
  conferir('deliver', quantidade, item)

  const entrega = await lerEntrega(banco, entregaId)
  if (entrega === undefined) throw naoEncontrado('Entrega não encontrada.')
  if (entrega.order_id !== alvo.orderId) {
    throw conflito('A entrega é de outro pedido de venda.')
  }
  // Romaneio fechado é documento assinado: acrescentar item a ele reescreveria o
  // que o cliente conferiu. Cancelado, idem — pelo motivo oposto.
  if (entrega.status !== 'open') {
    throw conflito('Só é possível lançar itens em entrega ABERTA.')
  }

  return await gravarFato(banco, ator, alvo, 'deliver', quantidade, {
    deliveryId: entregaId,
    notes: opcoes.notes ?? null,
  })
}

export type EntregaGravada = {
  id: string
  /** `bigint` no banco, `number` no schema gerado — a mesma escolha de
   *  `orders.number`, e quem publica converte para string na borda: número de
   *  documento se lê e se digita, não se soma. */
  number: number
  order_id: string
  status: string
  scheduled_for: string | null
  delivered_at: string | null
  carrier_id: string | null
  carrier_name: string | null
  received_by: string | null
  closed_at: string | null
}

/**
 * Abre o romaneio. Nasce `open` e vazio — os itens entram por `entregarItem`.
 *
 * O nome da transportadora vai CONGELADO ao lado do id, como o do cliente no
 * pedido: renomear a empresa de frete não pode reescrever romaneio assinado.
 */
export async function abrirEntrega(
  banco: BancoTipado,
  ator: Ator,
  dados: {
    orderId: string
    scheduledFor?: string | null
    carrierId?: string | null
    carrierName?: string | null
    notes?: string | null
  },
): Promise<EntregaGravada> {
  const pedido = await lerPedido(banco, dados.orderId)
  if (pedido === undefined) throw naoEncontrado('Pedido de venda não encontrado.')
  if (pedido.status !== 'active') {
    throw conflito('Pedido cancelado não recebe entrega.')
  }

  const gravada = await banco
    .insert(esquema.deliveries)
    .values({
      tenant_id: ator.empresa,
      order_id: dados.orderId,
      scheduled_for: dados.scheduledFor ?? null,
      carrier_id: dados.carrierId ?? null,
      carrier_name: dados.carrierName ?? null,
      notes: dados.notes ?? null,
    })
    .returning(COLUNAS_DA_ENTREGA)

  const linha = gravada[0]
  if (linha === undefined) throw new Error('INSERT da entrega não devolveu linha')
  return linha
}

/**
 * O FECHAMENTO — e ele é o que faz o romaneio valer alguma coisa.
 *
 * Fechar exige QUANDO e para QUEM: seis meses depois, quando o cliente diz que
 * não recebeu, é essa linha que responde. A exigência é CHECK no banco
 * (`ck_deliveries_fechamento_completo`), não regra deste arquivo — as duas
 * existem, e é o banco que manda.
 *
 * **Romaneio vazio não fecha.** Fechar entrega sem um item é assinar papel em
 * branco: some da fila de abertos, não conta nada e ninguém percebe até alguém
 * procurar a peça. Quem não saiu se CANCELA.
 */
export async function fecharEntrega(
  banco: BancoTipado,
  _ator: Ator,
  entregaId: string,
  dados: {
    deliveredAt: string
    receivedBy: string
    receivedDocument?: string | null
    signatureRef?: string | null
  },
): Promise<EntregaGravada> {
  const entrega = await lerEntrega(banco, entregaId)
  if (entrega === undefined) throw naoEncontrado('Entrega não encontrada.')
  if (entrega.status !== 'open') throw conflito('Esta entrega já foi fechada ou cancelada.')

  if (!dados.receivedBy.trim()) {
    throw conflito('Informe quem recebeu a entrega para fechá-la.')
  }
  if ((await contarItensDaEntrega(banco, entregaId)) === 0) {
    throw conflito('Entrega sem itens não pode ser fechada.')
  }

  const gravada = await banco
    .update(esquema.deliveries)
    .set({
      status: 'closed',
      delivered_at: dados.deliveredAt,
      received_by: dados.receivedBy.trim(),
      received_document: dados.receivedDocument ?? null,
      // Só a REFERÊNCIA. A imagem em si não entra no banco — decisão declarada
      // no cabeçalho da `0037`.
      signature_ref: dados.signatureRef ?? null,
      closed_at: sql`now()`,
      updated_at: sql`now()`,
    })
    .where(eq(esquema.deliveries.id, entregaId))
    .returning(COLUNAS_DA_ENTREGA)

  const linha = gravada[0]
  if (linha === undefined) throw new Error('UPDATE da entrega não devolveu linha')
  return linha
}

/**
 * Cancela o romaneio que não saiu.
 *
 * **Não desfaz os fatos de entrega já lançados nele**, e isso é decisão: o log é
 * append-only por GRANT, e apagar o que foi entregue para cancelar o papel é
 * exatamente o que a append-only existe para impedir. Romaneio com item
 * entregue se corrige por estorno — o ato que a fase seguinte nomeia —, não por
 * cancelamento.
 */
export async function cancelarEntrega(
  banco: BancoTipado,
  _ator: Ator,
  entregaId: string,
): Promise<EntregaGravada> {
  const entrega = await lerEntrega(banco, entregaId)
  if (entrega === undefined) throw naoEncontrado('Entrega não encontrada.')
  if (entrega.status === 'closed') {
    throw conflito('Entrega fechada não se cancela — o cliente já assinou.')
  }
  if (entrega.status === 'cancelled') return entrega

  if ((await contarItensDaEntrega(banco, entregaId)) > 0) {
    throw conflito('Entrega com item lançado não se cancela — estorne os itens antes.')
  }

  const gravada = await banco
    .update(esquema.deliveries)
    .set({ status: 'cancelled', updated_at: sql`now()` })
    .where(eq(esquema.deliveries.id, entregaId))
    .returning(COLUNAS_DA_ENTREGA)

  const linha = gravada[0]
  if (linha === undefined) throw new Error('UPDATE da entrega não devolveu linha')
  return linha
}

// ------------------------------------------------------------- internos ---

const COLUNAS_DA_ENTREGA = {
  id: esquema.deliveries.id,
  number: esquema.deliveries.number,
  order_id: esquema.deliveries.order_id,
  status: esquema.deliveries.status,
  scheduled_for: esquema.deliveries.scheduled_for,
  delivered_at: esquema.deliveries.delivered_at,
  carrier_id: esquema.deliveries.carrier_id,
  carrier_name: esquema.deliveries.carrier_name,
  received_by: esquema.deliveries.received_by,
  closed_at: esquema.deliveries.closed_at,
}

type ItemTravado = ProgressoDaLinha & { variant_id: string | null; order_number: string }

/**
 * A linha do pedido, TRAVADA até o fim da transação.
 *
 * `FOR UPDATE` e não uma leitura simples: sem ele, duas separações simultâneas
 * da mesma linha leem o mesmo `quantity_picked`, as duas passam pela conferência
 * de teto e as duas gravam — e o CHECK monótono barra a segunda com um erro do
 * Postgres em inglês, no melhor caso. A trava faz a segunda ESPERAR e reler,
 * recusando com a frase certa. É a mesma razão do `RETURNING` do kardex: conferir
 * e gravar sem trava no meio é corrida de dois passos.
 *
 * Recorte por empresa não aparece no `WHERE`: quem recorta é a política sobre a
 * empresa que a borda declarou na transação. O `WHERE` daqui é sobre o DOCUMENTO.
 */
async function travarItem(banco: BancoTipado, alvo: AlvoDoAto): Promise<ItemTravado> {
  const linhas = await banco
    .select({
      quantity: esquema.order_items.quantity,
      quantity_released: esquema.order_items.quantity_released,
      quantity_picked: esquema.order_items.quantity_picked,
      quantity_delivered: esquema.order_items.quantity_delivered,
      variant_id: esquema.order_items.variant_id,
      order_number: esquema.orders.number,
      order_status: esquema.orders.status,
    })
    .from(esquema.order_items)
    .innerJoin(esquema.orders, eq(esquema.orders.id, esquema.order_items.order_id))
    .where(
      and(
        eq(esquema.order_items.order_id, alvo.orderId),
        eq(esquema.order_items.line_number, alvo.lineNumber),
      ),
    )
    .for('update', { of: esquema.order_items })
    .limit(1)

  const linha = linhas[0]
  if (linha === undefined) throw naoEncontrado('Item do pedido de venda não encontrado.')
  // Documento cancelado não anda. O CHECK não sabe disso — ele olha uma linha só
  // —, então esta é regra de módulo, e ela é a única da escada que é.
  if (linha.order_status !== 'active') {
    throw conflito('Pedido cancelado não movimenta separação nem entrega.')
  }

  return {
    quantity: Number(linha.quantity),
    quantity_released: Number(linha.quantity_released),
    quantity_picked: Number(linha.quantity_picked),
    quantity_delivered: Number(linha.quantity_delivered),
    variant_id: linha.variant_id,
    order_number: String(linha.order_number),
  }
}

function conferir(ato: AtoFisico, quantidade: number, item: ProgressoDaLinha): void {
  const recusa = recusaDoAto(ato, quantidade, item)
  if (recusa !== null) throw conflito(recusa)
}

/**
 * O fato no log E o incremento do cache, nesta ordem e na mesma transação.
 *
 * Os dois juntos ou nenhum: `order_items.quantity_*` é derivado do log, e um sem
 * o outro é a divergência que a reconciliação existe para achar — só que ela a
 * acharia meses depois, quando ninguém mais sabe qual dos dois está certo.
 */
async function gravarFato(
  banco: BancoTipado,
  ator: Ator,
  alvo: AlvoDoAto,
  ato: AtoFisico,
  quantidade: number,
  extras: {
    locationId?: string | null
    deliveryId?: string | null
    stockMovementId?: string | null
    notes?: string | null
  },
): Promise<FatoGravado> {
  const gravado = await banco
    .insert(esquema.order_fulfillments)
    .values({
      tenant_id: ator.empresa,
      order_id: alvo.orderId,
      line_number: alvo.lineNumber,
      kind: ato,
      quantity: String(quantidade),
      delivery_id: extras.deliveryId ?? null,
      location_id: extras.locationId ?? null,
      stock_movement_id: extras.stockMovementId ?? null,
      employee_id: ator.employeeId,
      notes: extras.notes ?? null,
    })
    .returning({
      id: esquema.order_fulfillments.id,
      kind: esquema.order_fulfillments.kind,
      quantity: esquema.order_fulfillments.quantity,
      location_id: esquema.order_fulfillments.location_id,
      delivery_id: esquema.order_fulfillments.delivery_id,
      stock_movement_id: esquema.order_fulfillments.stock_movement_id,
      occurred_at: esquema.order_fulfillments.occurred_at,
    })

  const linha = gravado[0]
  if (linha === undefined) throw new Error('INSERT do fato de cumprimento não devolveu linha')

  // O nome da coluna sai de `COLUNA_DO_ATO`, num lugar só: montá-lo aqui é por
  // onde `pick` passaria a somar em `quantity_released`, e o CHECK monótono
  // aceitaria calado — somar no degrau de CIMA nunca viola a ordem.
  const coluna = COLUNA_DO_ATO[ato]
  await banco
    .update(esquema.order_items)
    .set({ [coluna]: sql`${esquema.order_items[coluna]} + ${String(quantidade)}::numeric` })
    .where(
      and(
        eq(esquema.order_items.order_id, alvo.orderId),
        eq(esquema.order_items.line_number, alvo.lineNumber),
      ),
    )

  return { ...linha, kind: ato, quantity: Number(linha.quantity) }
}

/** O depósito pedido (404 se não é da empresa, 409 se inativo), ou o padrão. */
async function ondeSeparar(
  banco: BancoTipado,
  empresa: string,
  pedido: string | null | undefined,
): Promise<string> {
  if (pedido === null || pedido === undefined) return await depositoPadrao(banco, empresa)

  const deposito = await lerDeposito(banco, pedido)
  if (deposito === undefined) throw naoEncontrado('Depósito não encontrado.')
  if (!deposito.active) throw conflito('Depósito inativo não recebe movimento.')
  return deposito.id
}

/** O depósito da ÚLTIMA liberação daquela linha — ver o cabeçalho. */
async function depositoDaLiberacao(
  banco: BancoTipado,
  alvo: AlvoDoAto,
): Promise<string | undefined> {
  const linhas = await banco
    .select({ location_id: esquema.order_fulfillments.location_id })
    .from(esquema.order_fulfillments)
    .where(
      and(
        eq(esquema.order_fulfillments.order_id, alvo.orderId),
        eq(esquema.order_fulfillments.line_number, alvo.lineNumber),
        eq(esquema.order_fulfillments.kind, 'release'),
        isNotNull(esquema.order_fulfillments.location_id),
      ),
    )
    .orderBy(desc(esquema.order_fulfillments.occurred_at))
    .limit(1)

  return linhas[0]?.location_id ?? undefined
}

async function lerEntrega(banco: BancoTipado, id: string): Promise<EntregaGravada | undefined> {
  const linhas = await banco
    .select(COLUNAS_DA_ENTREGA)
    .from(esquema.deliveries)
    .where(eq(esquema.deliveries.id, id))
    .limit(1)
  return linhas[0]
}

async function lerPedido(
  banco: BancoTipado,
  id: string,
): Promise<{ id: string; status: string } | undefined> {
  const linhas = await banco
    .select({ id: esquema.orders.id, status: esquema.orders.status })
    .from(esquema.orders)
    .where(eq(esquema.orders.id, id))
    .limit(1)
  return linhas[0]
}

async function contarItensDaEntrega(banco: BancoTipado, entregaId: string): Promise<number> {
  const linhas = await banco
    .select({ total: sql<string>`count(*)` })
    .from(esquema.order_fulfillments)
    .where(eq(esquema.order_fulfillments.delivery_id, entregaId))
  return Number(linhas[0]?.total ?? 0)
}

export { situacaoDaLinha }
