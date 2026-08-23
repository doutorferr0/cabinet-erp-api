/**
 * A ABA SERVIÇOS do documento de venda — a seção que o comparativo (02-vendas)
 * apontou como faltando, e que no legado é `VendaServico` (4.450 linhas).
 *
 * **Mora no orçamento e o pedido IMPORTA**, exatamente como `calculo.ts`: os
 * quatro sub-DTOs do contrato — `QuoteServiceItemDto`, `QuoteServiceItemWriteRequest`,
 * `OrderServiceItemDto` e `OrderServiceItemWriteRequest` — são idênticos campo a
 * campo (é o mesmo objeto com quatro nomes), as tabelas `quote_service_items` e
 * `order_service_items` nasceram na mesma migração com as mesmas colunas, e a
 * herança do percentual do eletricista é a mesma regra. Uma segunda cópia
 * divergiria no dia em que a herança mudasse num lado só — e o defeito sairia
 * como pagamento diferente para o mesmo serviço, conforme o documento em que ele
 * foi digitado.
 *
 * ## As três coisas que são do SERVIDOR
 *
 * 1. **A herança de `electricianPercent`.** `null` no corpo = herda do cadastro
 *    (`services.electrician_percent`) NO MOMENTO DA GRAVAÇÃO; qualquer valor é
 *    override explícito, **`0` inclusive** ("esta linha não paga instalador"). Na
 *    leitura o campo é não-nulável, porque o servidor já resolveu — é por isso
 *    que ele é nulável de um lado e não do outro.
 *
 *    Linha AVULSA (`serviceId: null`) com percentual `null` herda de ZERO, e não
 *    é omissão: não há cadastro de onde herdar, e inventar um percentual para
 *    descrição digitada à mão seria o servidor decidir sozinho quanto alguém
 *    recebe.
 *
 * 2. **`electricianAmountCents`**, calculado, nunca recebido. Vira PAGAMENTO
 *    (`acerto_eletrecistas_servicos` no legado): recalculá-lo no cliente daria um
 *    arredondamento por cliente sobre uma linha que alguém recebe de verdade.
 *
 * 3. **`totalCents`** da linha e o total do documento, que soma as DUAS coleções
 *    — produto e serviço. Ver `totaisDoDocumento`.
 *
 * ## Onde o valor do eletricista incide, e por que não é o total do documento
 *
 * Sobre o total da LINHA, depois do desconto DELA. No modo `general` a linha vale
 * o bruto (o desconto incide uma vez, sobre a soma), então o instalador recebe
 * sobre o bruto — e é a leitura certa do legado: `VenSer_VlEletricista` é coluna
 * da linha de serviço, e o desconto do documento é negociação do vendedor com o
 * cliente. Fazer o instalador pagar por ela exigiria rateá-la linha a linha, o
 * que ninguém pediu e o legado não faz.
 */

import type { PoolClient } from 'pg'
import type { ErroDeCampo } from '../../core/http/problema.ts'
import {
  DESCONTO_TOTAL,
  dividirArredondando,
  type ItemParaCalculo,
  type ModoDeDesconto,
  milesimosDaQuantidade,
  TETO_DE_DESCONTO,
} from './calculo.ts'

/** O corpo de uma linha da aba, como o contrato a declara na ESCRITA. */
export type ServicoDoCorpo = {
  lineNumber?: number
  environmentCode?: string | null
  serviceId?: string | null
  description?: string
  quantity?: number
  unitPriceCents?: number
  discountPercent?: number
  /** `null` = herda do cadastro. Ver o cabeçalho. */
  electricianPercent?: number | null
}

/** A linha pronta para gravar: o bruto do corpo mais o que o servidor decidiu. */
export type ServicoParaGravar = {
  bruto: ServicoDoCorpo
  totalCents: bigint
  electricianPercent: number
  electricianAmountCents: bigint
}

/**
 * As duas tabelas, e o par (tabela, coluna do documento) que as separa.
 *
 * Mapa fechado, e é o que permite a mesma função servir aos dois documentos sem
 * montar nome de tabela a partir de texto que veio de fora.
 */
const TABELA = {
  quote: { linhas: 'quote_service_items', documento: 'quote_id' },
  order: { linhas: 'order_service_items', documento: 'order_id' },
} as const

export type Documento = keyof typeof TABELA

type LinhaDeServico = {
  line_number: number
  environment_code: string | null
  service_id: string | null
  description: string
  quantity: string
  unit: string | null
  unit_price_cents: string
  discount_percent: number
  electrician_percent: number
  electrician_amount_cents: string
  total_cents: string
}

/**
 * As linhas da aba conferidas, na mesma forma que `conferirItens` devolve.
 *
 * A validação é IDÊNTICA à do produto onde a regra é a mesma (linha repetida,
 * quantidade com até 3 casas, desconto no teto, ambiente que existe no
 * documento), e é de propósito: são duas abas da MESMA grade, e o operador não
 * tem por que descobrir que a regra de desconto muda quando ele troca de aba.
 */
export function conferirServicos(
  lista: readonly ServicoDoCorpo[],
  modo: ModoDeDesconto,
  ambientes: ReadonlySet<string>,
  erros: ErroDeCampo[],
): { brutos: ServicoDoCorpo[]; paraCalculo: ItemParaCalculo[] } {
  const linhasVistas = new Set<number>()
  const brutos: ServicoDoCorpo[] = []
  const paraCalculo: ItemParaCalculo[] = []

  lista.forEach((servico, i) => {
    const onde = (campo: string) => `serviceItems.${i}.${campo}`
    let valido = true

    const linha = servico.lineNumber
    if (typeof linha !== 'number' || !Number.isInteger(linha)) {
      erros.push({ path: onde('lineNumber'), message: 'Número da linha ausente.' })
      valido = false
    } else if (linhasVistas.has(linha)) {
      // A numeração da aba Serviços é PRÓPRIA — a chave da tabela é
      // `(tenant_id, documento, line_number)` e não conversa com a da grade de
      // produto —, então repetir aqui é repetir dentro desta aba.
      erros.push({ path: onde('lineNumber'), message: `A linha ${linha} aparece duas vezes.` })
      valido = false
    } else {
      linhasVistas.add(linha)
    }

    const milesimos = milesimosDaQuantidade(servico.quantity ?? Number.NaN)
    if (milesimos === null) {
      erros.push({ path: onde('quantity'), message: 'Quantidade aceita até 3 casas decimais.' })
      valido = false
    } else if (milesimos <= 0n) {
      erros.push({ path: onde('quantity'), message: 'Quantidade tem de ser maior que zero.' })
      valido = false
    }

    const preco = BigInt(servico.unitPriceCents ?? 0)
    if (preco < 0n) {
      erros.push({ path: onde('unitPriceCents'), message: 'Valor unitário não pode ser negativo.' })
      valido = false
    }

    const desconto = BigInt(servico.discountPercent ?? 0)
    if (desconto < 0n || desconto > DESCONTO_TOTAL) {
      erros.push({ path: onde('discountPercent'), message: 'Desconto vai de 0 a 100%.' })
      valido = false
    } else if (desconto > TETO_DE_DESCONTO) {
      erros.push({
        path: onde('discountPercent'),
        message: `O desconto ao cliente vai até ${Number(TETO_DE_DESCONTO) / 10_000}%.`,
      })
      valido = false
    } else if (modo === 'general' && desconto !== 0n) {
      erros.push({
        path: onde('discountPercent'),
        message: 'No modo `general` o desconto é um só, do documento — a linha vai com zero.',
      })
      valido = false
    }

    // Override fora da escala é recusa, e não aparo: `2_000_000` aparado para
    // 100% pagaria ao instalador o dobro do que quem digitou quis mandar.
    const eletricista = servico.electricianPercent
    if (
      eletricista !== undefined &&
      eletricista !== null &&
      (!Number.isInteger(eletricista) || eletricista < 0 || eletricista > Number(DESCONTO_TOTAL))
    ) {
      erros.push({
        path: onde('electricianPercent'),
        message: 'O percentual do eletricista vai de 0 a 100% (inteiro, 4 casas implícitas).',
      })
      valido = false
    }

    if (!servico.description) {
      erros.push({ path: onde('description'), message: 'Descrição é obrigatória.' })
      valido = false
    }

    const ambiente = servico.environmentCode
    if (ambiente !== undefined && ambiente !== null && !ambientes.has(ambiente)) {
      erros.push({
        path: onde('environmentCode'),
        message: 'Este ambiente não está na lista de ambientes do documento.',
      })
      valido = false
    }

    if (!valido) return
    brutos.push(servico)
    paraCalculo.push({
      quantidadeMilesimos: milesimos as bigint,
      precoUnitarioCents: preco,
      descontoDoItem: desconto,
    })
  })

  return { brutos, paraCalculo }
}

/**
 * O percentual do cadastro para cada `serviceId` citado, e o 400 de quem não
 * existe NESTA empresa.
 *
 * Uma consulta só para a aba inteira: uma por linha faria um orçamento de trinta
 * serviços custar trinta idas ao banco dentro da transação do request.
 *
 * **O serviço inativo é aceito de propósito.** Documento em edição pode carregar
 * uma linha de serviço que foi desativada depois — recusar aqui impediria de
 * corrigir o endereço do cliente num orçamento antigo, e o `active` do cadastro
 * governa o que a TELA oferece de novo, não o que o histórico já tem.
 */
export async function percentuaisDoCadastro(
  cliente: PoolClient,
  servicos: readonly ServicoDoCorpo[],
  erros: ErroDeCampo[],
): Promise<Map<string, number>> {
  const ids = [
    ...new Set(
      servicos
        .map((s) => s.serviceId)
        .filter((id): id is string => typeof id === 'string' && id !== ''),
    ),
  ]
  const achados = new Map<string, number>()
  if (ids.length === 0) return achados

  // Sem `WHERE tenant_id`: quem recorta é a política sobre a empresa que a borda
  // declarou. Serviço de outra empresa simplesmente não volta — e vira o 400
  // abaixo, ao lado do campo que o citou.
  const { rows } = await cliente.query<{ id: string; electrician_percent: number }>(
    'SELECT id, electrician_percent FROM services WHERE id = ANY($1::uuid[])',
    [ids],
  )
  for (const linha of rows) achados.set(linha.id, linha.electrician_percent)

  servicos.forEach((servico, i) => {
    const id = servico.serviceId
    if (typeof id === 'string' && id !== '' && !achados.has(id)) {
      erros.push({
        path: `serviceItems.${i}.serviceId`,
        message: 'Serviço não encontrado nesta empresa.',
      })
    }
  })
  return achados
}

/**
 * Resolve a herança e calcula o valor do instalador, linha a linha.
 *
 * Recebe os totais JÁ calculados (é o mesmo `calcularTotais` do produto, sobre a
 * lista concatenada — ver `totaisDoDocumento` no chamador), porque o valor do
 * eletricista sai do total DA LINHA e não do bruto: quem desconta 10% na
 * instalação desconta para os dois lados.
 */
export function resolverServicos(
  brutos: readonly ServicoDoCorpo[],
  totaisPorLinha: readonly bigint[],
  doCadastro: ReadonlyMap<string, number>,
): ServicoParaGravar[] {
  return brutos.map((bruto, i) => {
    const total = totaisPorLinha[i] as bigint
    const override = bruto.electricianPercent
    // `?? ` não serve aqui e a diferença é o ponto: `0` é override VÁLIDO ("esta
    // linha não paga instalador"), e `0 ?? herdado` daria zero — mas `undefined`
    // e `null` têm de cair na herança. Por isso o teste é explícito.
    const percentual =
      override === undefined || override === null
        ? (doCadastro.get(bruto.serviceId ?? '') ?? 0)
        : override
    return {
      bruto,
      totalCents: total,
      electricianPercent: percentual,
      electricianAmountCents: dividirArredondando(total * BigInt(percentual), DESCONTO_TOTAL),
    }
  })
}

/** Apaga a aba inteira — o `PUT` substitui o documento, não casa linha a linha. */
export async function apagarServicos(
  cliente: PoolClient,
  documento: Documento,
  id: string,
): Promise<void> {
  const { linhas, documento: coluna } = TABELA[documento]
  await cliente.query(`DELETE FROM ${linhas} WHERE ${coluna} = $1`, [id])
}

/**
 * Grava a aba.
 *
 * **Depois dos ambientes**, e a ordem é a FK e não estética: a linha de serviço
 * aponta para o ambiente do mesmo documento (`fk_*_service_items_environment`), e
 * gravar ao contrário faria a primeira linha com ambiente falhar.
 */
export async function gravarServicos(
  cliente: PoolClient,
  documento: Documento,
  empresa: string,
  id: string,
  servicos: readonly ServicoParaGravar[],
): Promise<void> {
  const { linhas, documento: coluna } = TABELA[documento]
  for (const servico of servicos) {
    await cliente.query(
      `INSERT INTO ${linhas} (tenant_id, ${coluna}, line_number, environment_code, service_id,
                              description, quantity, unit, unit_price_cents, discount_percent,
                              electrician_percent, electrician_amount_cents, total_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        empresa,
        id,
        servico.bruto.lineNumber,
        servico.bruto.environmentCode ?? null,
        servico.bruto.serviceId ?? null,
        servico.bruto.description,
        servico.bruto.quantity,
        // O contrato não publica `unit` na linha de serviço — a unidade que a
        // tela mostra é a do cadastro. A coluna existe desde a `0034` e fica
        // nula: gravar o que o corpo não manda seria inventar dado.
        null,
        servico.bruto.unitPriceCents ?? 0,
        servico.bruto.discountPercent ?? 0,
        servico.electricianPercent,
        // `bigint` volta para string na fronteira do driver: `pg` não serializa
        // BigInt, e mandar `Number` aqui reintroduziria o double que o cálculo
        // inteiro existe para evitar.
        servico.electricianAmountCents.toString(),
        servico.totalCents.toString(),
      ],
    )
  }
}

/** A aba, na ordem em que a grade a mostra. */
export async function servicosDe(
  cliente: PoolClient,
  documento: Documento,
  id: string,
): Promise<LinhaDeServico[]> {
  const { linhas, documento: coluna } = TABELA[documento]
  const { rows } = await cliente.query<LinhaDeServico>(
    `SELECT line_number, environment_code, service_id, description, quantity, unit,
            unit_price_cents, discount_percent, electrician_percent,
            electrician_amount_cents, total_cents
       FROM ${linhas} WHERE ${coluna} = $1 ORDER BY line_number`,
    [id],
  )
  return rows
}

/** `QuoteServiceItemDto` / `OrderServiceItemDto` — são o mesmo objeto. */
export function paraDtoDeServico(linha: LinhaDeServico): Record<string, unknown> {
  return {
    lineNumber: linha.line_number,
    environmentCode: linha.environment_code,
    serviceId: linha.service_id,
    description: linha.description,
    // `numeric` chega em string; aqui o contrato quer número.
    quantity: Number(linha.quantity),
    unitPriceCents: Number(linha.unit_price_cents),
    discountPercent: linha.discount_percent,
    electricianPercent: linha.electrician_percent,
    electricianAmountCents: Number(linha.electrician_amount_cents),
    totalCents: Number(linha.total_cents),
  }
}
