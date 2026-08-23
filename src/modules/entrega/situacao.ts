/**
 * "Situação do Pedido de Venda" — a consulta nº 17 do volume 02 do legado.
 *
 * É a tela que a loja abre quando o cliente liga perguntando onde está a
 * cozinha: item a item, quanto foi liberado, separado e entregue, com a data
 * prometida e o percentual. E a FILA DE SEPARAÇÃO, que é a mesma pergunta virada
 * do avesso — o que já pode sair da prateleira e ainda não saiu.
 *
 * **Tudo aqui é LEITURA e nada é rota.** O contrato do `cabinet-erp-web` não
 * declara nenhuma das duas consultas (medido na `main`, 2026-08-22), então elas
 * existem como função de domínio, exercitadas pela bateria. Quando a FASE A
 * publicar os caminhos, o handler compõe estas funções — não as reescreve.
 *
 * **A data prometida do item HERDA a do ambiente**, e é aqui que a herança mora,
 * não numa coluna. Um item sem data própria não tem "data nula": ele tem a data
 * da cozinha inteira, e gravar a herança nas duas colunas faria mudar a data do
 * ambiente deixar os itens antigos apontando para o dia velho — o defeito
 * clássico de desnormalizar uma regra em vez de um valor.
 *
 * **O percentual é do ENTREGUE, e não do separado.** Quem pergunta "quanto falta"
 * quer saber o que chegou na casa dele; o separado é informação do galpão. Os
 * dois viajam, mas é o entregue que vira a barra.
 */

import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { type EstadoFisico, situacaoDaLinha } from './estados.ts'

export type SituacaoDeItem = {
  lineNumber: number
  description: string
  environmentCode: string | null
  environmentName: string | null
  quantity: number
  quantityReleased: number
  quantityPicked: number
  quantityDelivered: number
  estado: EstadoFisico
  parcial: boolean
  aLiberar: number
  aSeparar: number
  aEntregar: number
  percentualEntregue: number
  /** A do item, ou — quando ele não tem — a do AMBIENTE. Ver o cabeçalho. */
  scheduledDeliveryAt: string | null
  /** `true` quando a data acima veio do ambiente, e não da linha. */
  dataHerdada: boolean
}

export type SituacaoDoPedido = {
  orderId: string
  orderNumber: string
  status: string
  itens: SituacaoDeItem[]
  /** O degrau do pedido é o MENOS avançado dos itens: um item pendente segura o
   *  documento inteiro, porque é ele que o cliente ainda está esperando. */
  estado: EstadoFisico
  percentualEntregue: number
}

/** A situação de UM pedido, item a item. `undefined` = pedido que a empresa
 *  declarada não tem — quem recorta é a política, não este `WHERE`. */
export async function situacaoDoPedido(
  banco: BancoTipado,
  orderId: string,
): Promise<SituacaoDoPedido | undefined> {
  const cabecalhos = await banco
    .select({
      id: esquema.orders.id,
      number: esquema.orders.number,
      status: esquema.orders.status,
    })
    .from(esquema.orders)
    .where(eq(esquema.orders.id, orderId))
    .limit(1)

  const cabecalho = cabecalhos[0]
  if (cabecalho === undefined) return undefined

  const linhas = await banco
    .select({
      line_number: esquema.order_items.line_number,
      description: esquema.order_items.description,
      environment_code: esquema.order_items.environment_code,
      environment_name: esquema.order_environments.name,
      environment_date: esquema.order_environments.scheduled_delivery_at,
      quantity: esquema.order_items.quantity,
      quantity_released: esquema.order_items.quantity_released,
      quantity_picked: esquema.order_items.quantity_picked,
      quantity_delivered: esquema.order_items.quantity_delivered,
      scheduled_delivery_at: esquema.order_items.scheduled_delivery_at,
    })
    .from(esquema.order_items)
    // LEFT: item fora de ambiente é o que o contrato permite, e ele não pode
    // sumir da situação por não ter cozinha.
    .leftJoin(
      esquema.order_environments,
      and(
        eq(esquema.order_environments.order_id, esquema.order_items.order_id),
        eq(esquema.order_environments.code, esquema.order_items.environment_code),
      ),
    )
    .where(eq(esquema.order_items.order_id, orderId))
    .orderBy(asc(esquema.order_items.line_number))

  const itens = linhas.map((linha): SituacaoDeItem => {
    const progresso = {
      quantity: Number(linha.quantity),
      quantity_released: Number(linha.quantity_released),
      quantity_picked: Number(linha.quantity_picked),
      quantity_delivered: Number(linha.quantity_delivered),
    }
    const situacao = situacaoDaLinha(progresso)
    const herdada = linha.scheduled_delivery_at === null && linha.environment_date !== null

    return {
      lineNumber: linha.line_number,
      description: linha.description,
      environmentCode: linha.environment_code,
      environmentName: linha.environment_name,
      quantity: progresso.quantity,
      quantityReleased: progresso.quantity_released,
      quantityPicked: progresso.quantity_picked,
      quantityDelivered: progresso.quantity_delivered,
      estado: situacao.estado,
      parcial: situacao.parcial,
      aLiberar: situacao.aLiberar,
      aSeparar: situacao.aSeparar,
      aEntregar: situacao.aEntregar,
      percentualEntregue: situacao.percentualEntregue,
      scheduledDeliveryAt: linha.scheduled_delivery_at ?? linha.environment_date ?? null,
      dataHerdada: herdada,
    }
  })

  return {
    orderId: cabecalho.id,
    orderNumber: String(cabecalho.number),
    status: cabecalho.status,
    itens,
    estado: menosAvancado(itens.map((item) => item.estado)),
    percentualEntregue: percentualDoPedido(itens),
  }
}

export type ItemDaFila = {
  orderId: string
  orderNumber: string
  customerName: string
  lineNumber: number
  description: string
  environmentName: string | null
  /** Quanto ainda pode ser separado nesta linha — liberado menos separado. */
  aSeparar: number
  scheduledDeliveryAt: string | null
}

/**
 * A FILA DE SEPARAÇÃO: o que está liberado e ainda não foi separado.
 *
 * O recorte é `quantity_released > quantity_picked` e o pedido ATIVO, e ele mora
 * no `WHERE` e não em memória: a fila de uma loja com dois anos de pedidos é uma
 * varredura de todas as linhas já vendidas se a conta subir para a aplicação.
 *
 * A ordem é a data prometida primeiro (o que atrasa aparece em cima) e o número
 * do pedido como desempate — `NULLS LAST` porque item sem data combinada não
 * fura a fila de quem tem uma.
 */
export async function filaDeSeparacao(banco: BancoTipado, limite = 100): Promise<ItemDaFila[]> {
  const linhas = await banco
    .select({
      order_id: esquema.order_items.order_id,
      order_number: esquema.orders.number,
      customer_name: esquema.orders.customer_name,
      line_number: esquema.order_items.line_number,
      description: esquema.order_items.description,
      environment_name: esquema.order_environments.name,
      a_separar: sql<string>`${esquema.order_items.quantity_released} - ${esquema.order_items.quantity_picked}`,
      quando: sql<
        string | null
      >`coalesce(${esquema.order_items.scheduled_delivery_at}, ${esquema.order_environments.scheduled_delivery_at})`,
    })
    .from(esquema.order_items)
    .innerJoin(esquema.orders, eq(esquema.orders.id, esquema.order_items.order_id))
    .leftJoin(
      esquema.order_environments,
      and(
        eq(esquema.order_environments.order_id, esquema.order_items.order_id),
        eq(esquema.order_environments.code, esquema.order_items.environment_code),
      ),
    )
    .where(
      and(
        eq(esquema.orders.status, 'active'),
        gt(esquema.order_items.quantity_released, esquema.order_items.quantity_picked),
      ),
    )
    .orderBy(
      sql`coalesce(${esquema.order_items.scheduled_delivery_at}, ${esquema.order_environments.scheduled_delivery_at}) asc nulls last`,
      asc(esquema.orders.number),
      asc(esquema.order_items.line_number),
    )
    .limit(limite)

  return linhas.map((linha) => ({
    orderId: linha.order_id,
    orderNumber: String(linha.order_number),
    customerName: linha.customer_name,
    lineNumber: linha.line_number,
    description: linha.description,
    environmentName: linha.environment_name,
    aSeparar: Number(linha.a_separar),
    scheduledDeliveryAt: linha.quando,
  }))
}

/**
 * Os contadores do painel: quantos pedidos ativos estão em cada degrau.
 *
 * O `incomingOrders` do `DashboardSummaryDto` já existe no contrato e hoje conta
 * pedido por data; estes são os números que a FASE C liga à tela. Ficam aqui, e
 * não em `src/modules/dashboard/`, porque quem sabe derivar degrau de três
 * quantidades é este módulo — o painel COMPÕE, como toda listagem compõe
 * `src/core/listagem/`.
 */
export type ContadoresFisicos = {
  aLiberar: number
  aSeparar: number
  aEntregar: number
  concluidos: number
}

export async function contadoresFisicos(banco: BancoTipado): Promise<ContadoresFisicos> {
  // Um pedido conta no degrau MENOS avançado em que ainda tem linha pendente, e
  // por isso os quatro são exclusivos: somá-los devolve o total de ativos, e um
  // painel cujos números somam mais que o total é um painel que ninguém confia.
  const linhas = await banco
    .select({
      a_liberar: sql<string>`count(*) filter (where ${esquema.orders.id} in (
        select oi.order_id from order_items oi
         where oi.order_id = ${esquema.orders.id} and oi.quantity_released < oi.quantity))`,
      a_separar: sql<string>`count(*) filter (where ${esquema.orders.id} in (
        select oi.order_id from order_items oi
         where oi.order_id = ${esquema.orders.id} and oi.quantity_released >= oi.quantity
           and oi.quantity_picked < oi.quantity))`,
      a_entregar: sql<string>`count(*) filter (where ${esquema.orders.id} in (
        select oi.order_id from order_items oi
         where oi.order_id = ${esquema.orders.id} and oi.quantity_picked >= oi.quantity
           and oi.quantity_delivered < oi.quantity))`,
      concluidos: sql<string>`count(*) filter (where not exists (
        select 1 from order_items oi
         where oi.order_id = ${esquema.orders.id} and oi.quantity_delivered < oi.quantity))`,
    })
    .from(esquema.orders)
    .where(eq(esquema.orders.status, 'active'))

  const linha = linhas[0]
  return {
    aLiberar: Number(linha?.a_liberar ?? 0),
    aSeparar: Number(linha?.a_separar ?? 0),
    aEntregar: Number(linha?.a_entregar ?? 0),
    concluidos: Number(linha?.concluidos ?? 0),
  }
}

/** O degrau do documento é o do item MENOS avançado. Pedido sem item é
 *  `pending`: documento vazio não está entregue, está por começar. */
function menosAvancado(estados: EstadoFisico[]): EstadoFisico {
  if (estados.length === 0) return 'pending'
  const escada: EstadoFisico[] = ['pending', 'released', 'picked', 'delivered']
  return estados.reduce((menor, atual) =>
    escada.indexOf(atual) < escada.indexOf(menor) ? atual : menor,
  )
}

/** Média PONDERADA pela quantidade, e não das porcentagens: a linha de 100 peças
 *  e a de 1 não pesam igual no que o cliente ainda espera. */
function percentualDoPedido(itens: SituacaoDeItem[]): number {
  const total = itens.reduce((soma, item) => soma + item.quantity, 0)
  if (total === 0) return 0
  const entregue = itens.reduce((soma, item) => soma + item.quantityDelivered, 0)
  return Math.round((entregue / total) * 1000) / 10
}
