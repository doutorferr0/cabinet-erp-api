/**
 * `/api/crm/opportunities` — lead e negócio no MESMO registro.
 *
 * Converter é mudar de estágio, não cadastrar de novo. É a decisão inversa da de
 * Vendas (orçamento e pedido são agregados separados) e o motivo é o mesmo
 * critério: lá as invariantes divergem — proposta não reserva estoque, pedido
 * reserva —, aqui não divergem em nada.
 *
 * ## O que o SERVIDOR decide, e a escrita não manda
 *
 * `order` (posição na coluna), `stageChangedAt`, `closedAt` e os `*Name`
 * resolvidos. O contrato tira os três primeiros do corpo de propósito: deixar o
 * cliente escrevê-los permitiria um cartão dizer que está parado há um mês desde
 * ontem — e o apodrecimento do quadro passaria a mentir.
 *
 * ## As três recusas do movimento
 *
 * | pedido | resposta |
 * |---|---|
 * | estágio de OUTRO funil | **400** — mover de funil é `PUT`, e reseta a posição |
 * | `precedeId` que não está no estágio de destino | **400** |
 * | estágio `isLost` sem `lostReasonId` | **400** — perda sem motivo não vira análise |
 *
 * A primeira é garantida DUAS vezes: aqui, com 400 e o campo apontado, e no banco,
 * pela FK composta `(tenant_id, pipeline_id, stage_id)` da migração `0019`. Não é
 * fronteira em duplicata — é a diferença entre recusar com uma mensagem que a tela
 * sabe mostrar e recusar com violação de integridade que vira 500.
 *
 * ## Posição na coluna: inteiros renumerados, e por quê
 *
 * Mover um cartão renumera a coluna de destino inteira, dentro da transação. A
 * alternativa (gaps, ou fracionário entre vizinhos) evita o `UPDATE` de N linhas,
 * mas empata quando o gap acaba — e empate no quadro é cartão que troca de lugar
 * sozinho a cada leitura. Coluna de kanban tem dezenas de cartões, não milhares:
 * o custo é irrelevante e a ordem é sempre total.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  TIPO,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'
import { validadePadrao } from '../orcamento/calculo.ts'

/**
 * A whitelist do contrato: "`sortBy` aceita `name`, `partnerName`, `stageName`,
 * `expectedValueCents`, `expectedCloseDate` e `stageChangedAt`".
 *
 * `stageSort` NÃO está nela e mesmo assim é a ordem PADRÃO — `stage.sort` e depois
 * `order`, que é a ordem do quadro. Ela não é ordenável a pedido porque não é
 * coluna de grade; é o arranjo do kanban.
 */
export const CAMPOS: MapaDeCampos = {
  name: { coluna: 'o.name', variante: 'text' },
  partnerName: { coluna: 'parceiro.legal_name', variante: 'text' },
  stageName: { coluna: 's.name', variante: 'text' },
  expectedValueCents: { coluna: 'o.expected_value_cents', variante: 'number' },
  expectedCloseDate: { coluna: 'o.expected_close_date', variante: 'date' },
  stageChangedAt: { coluna: 'o.stage_changed_at', variante: 'date' },
}

/**
 * O que `/api/crm/opportunities` publica em `filters`: **`CAMPOS` MENOS
 * `expectedValueCents`**.
 *
 * A subtração é do CONTRATO, que a escreve na descrição do parâmetro e diz o
 * porquê: dinheiro trafega em centavos e o filtro não tem variante que converta
 * na borda, então `1000` procuraria R$ 10,00 enquanto quem digitou procurava mil
 * reais — resultado errado sem sintoma nenhum, que é o pior modo de falhar.
 *
 * **Ordenar por valor continua permitido**, e isso não é incoerência: ordenação
 * não interpreta o número que o operador digita, porque ele não digita número
 * nenhum — clica no cabeçalho.
 *
 * Escrito por SUBTRAÇÃO e não como lista à parte de propósito: lista nova
 * copiada à mão sairia de sincronia com `CAMPOS` na primeira coluna
 * acrescentada, e o campo novo ficaria filtrável sem ninguém decidir isso. Assim,
 * campo novo entra nos dois e quem quiser tirá-lo do filtro tem de vir aqui e
 * escrever o nome — que é exatamente o peso que a decisão merece.
 */
const FILTRAVEIS: MapaDeCampos = Object.fromEntries(
  Object.entries(CAMPOS).filter(([nome]) => nome !== 'expectedValueCents'),
)

const BUSCA_EM = ['o.name', 'parceiro.legal_name', 'o.contact_name'] as const

const COLUNAS = `o.id, o.name, o.pipeline_id, f.name AS pipeline_name,
       o.stage_id, s.name AS stage_name, s.is_won, s.is_lost, o.sort_order,
       o.partner_id, parceiro.legal_name AS partner_name,
       o.contact_name, o.contact_email, o.contact_phone,
       o.owner_employee_id, pessoa.name AS owner_name,
       o.expected_value_cents, o.expected_close_date::text AS expected_close_date,
       o.source, o.stage_changed_at, o.lost_reason_id, motivo.name AS lost_reason_name,
       o.quote_id, o.closed_at`

const DE = `FROM crm_opportunities o
       JOIN crm_pipelines f ON f.id = o.pipeline_id
       JOIN crm_stages s ON s.id = o.stage_id
       LEFT JOIN partners parceiro ON parceiro.id = o.partner_id
       LEFT JOIN employees pessoa ON pessoa.id = o.owner_employee_id
       LEFT JOIN crm_lost_reasons motivo ON motivo.id = o.lost_reason_id`

type Linha = {
  id: string
  name: string
  pipeline_id: string
  pipeline_name: string
  stage_id: string
  stage_name: string
  is_won: boolean
  is_lost: boolean
  sort_order: number
  partner_id: string | null
  partner_name: string | null
  contact_name: string | null
  contact_email: string | null
  contact_phone: string | null
  owner_employee_id: string | null
  owner_name: string | null
  expected_value_cents: string | null
  expected_close_date: string | null
  source: string | null
  stage_changed_at: Date
  lost_reason_id: string | null
  lost_reason_name: string | null
  quote_id: string | null
  closed_at: Date | null
}

type CorpoDeEscrita = {
  name?: string
  pipelineId?: string | null
  stageId?: string | null
  partnerId?: string | null
  contactName?: string | null
  contactEmail?: string | null
  contactPhone?: string | null
  ownerEmployeeId?: string | null
  expectedValueCents?: number | null
  expectedCloseDate?: string | null
  source?: string | null
  lostReasonId?: string | null
  quoteId?: string | null
}

type CorpoDeMovimento = {
  stageId?: string
  precedeId?: string | null
  lostReasonId?: string | null
}

type Estagio = { id: string; pipeline_id: string; is_won: boolean; is_lost: boolean }

export function rotasDeOportunidades(): Record<string, RouteHandlerMethod> {
  return {
    ListCrmOpportunities: async (req, reply) => {
      const consulta = req.query as PedidoDeLista & {
        pipelineId?: string
        stageId?: string
        ownerEmployeeId?: string
        open?: boolean
      }

      const recorte = recortar(consulta, {
        campos: CAMPOS,
        filtraveis: FILTRAVEIS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'name',
        // Filtros combináveis, todos opcionais — e todos com valor LIGADO, nunca
        // interpolado: o nome da coluna sai daqui, o valor vem do cliente.
        fixas: (p) => {
          const condicoes: string[] = []
          if (consulta.pipelineId)
            condicoes.push(`o.pipeline_id = ${p.proximo(consulta.pipelineId)}`)
          if (consulta.stageId) condicoes.push(`o.stage_id = ${p.proximo(consulta.stageId)}`)
          if (consulta.ownerEmployeeId) {
            condicoes.push(`o.owner_employee_id = ${p.proximo(consulta.ownerEmployeeId)}`)
          }
          // `open` é o cartão que ainda está em jogo: nem ganho, nem perdido. A
          // pergunta é sobre o ESTÁGIO, não sobre `closed_at` — este é
          // consequência, e um cartão movido de volta para uma coluna aberta
          // volta a estar aberto.
          if (consulta.open === true) condicoes.push('NOT s.is_won AND NOT s.is_lost')
          if (consulta.open === false) condicoes.push('(s.is_won OR s.is_lost)')
          return condicoes
        },
      })
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      // A ordem do QUADRO é o padrão, e ela tem duas colunas: `stage.sort` e
      // depois a posição dentro da coluna. Só entra quando o cliente não pediu
      // ordenação própria — senão `sortBy=name` viria agrupado por estágio, o que
      // não é o que a grade mostra.
      const ordem = consulta.sortBy ? recorte.ordem : 's.sort ASC, o.sort_order ASC, o.name ASC'

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<Linha & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS}
           ${DE}
          WHERE ${recorte.onde}
          ORDER BY ${ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )
      return reply.send({ rows: rows.map(paraDto), total: Number(rows[0]?.total ?? 0) })
    },

    GetCrmOpportunity: async (req, reply) => {
      const { id } = req.params as { id: string }
      if (req.db === undefined) throw naoEncontrado('Oportunidade não encontrada.')
      return reply.send(paraDto(await porId(req.db, id)))
    },

    CreateCrmOpportunity: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeEscrita
      const erros: ErroDeCampo[] = []

      const nome = (corpo.name ?? '').trim()
      if (nome === '') erros.push({ path: 'name', message: 'O negócio precisa de um título.' })

      // Ausente ou `null` = o funil `isDefault` da empresa, e depois o primeiro
      // estágio dele. É o que faz "criar lead" ser um clique: a tela de captura
      // não conhece funil nenhum.
      const funil = corpo.pipelineId ?? (await funilPadrao(cliente))
      if (funil === null) {
        erros.push({
          path: 'pipelineId',
          message: 'Nenhum funil padrão definido — escolha o funil da oportunidade.',
        })
      }
      const estagio =
        funil === null ? null : await estagioDoFunil(cliente, funil, corpo.stageId ?? null, erros)

      await conferirVinculos(cliente, corpo, erros)
      if (erros.length > 0) throw camposInvalidos(erros)

      const alvo = estagio as Estagio
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO crm_opportunities (tenant_id, name, pipeline_id, stage_id, sort_order,
                                        partner_id, contact_name, contact_email, contact_phone,
                                        owner_employee_id, expected_value_cents,
                                        expected_close_date, source, lost_reason_id, quote_id,
                                        closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [
          empresa,
          nome,
          funil,
          alvo.id,
          await proximaPosicao(cliente, alvo.id),
          corpo.partnerId ?? null,
          corpo.contactName ?? null,
          corpo.contactEmail ?? null,
          corpo.contactPhone ?? null,
          corpo.ownerEmployeeId ?? null,
          corpo.expectedValueCents ?? null,
          corpo.expectedCloseDate ?? null,
          corpo.source ?? null,
          corpo.lostReasonId ?? null,
          corpo.quoteId ?? null,
          // Nascer direto num estágio de fecho é caso real (lead que chega
          // perdido). O carimbo é do servidor desde o primeiro instante.
          alvo.is_won || alvo.is_lost ? new Date() : null,
        ],
      )
      return reply.code(201).send(paraDto(await porId(cliente, rows[0]?.id as string)))
    },

    UpdateCrmOpportunity: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeEscrita
      const atual = await porId(cliente, id)
      const erros: ErroDeCampo[] = []

      const nome = (corpo.name ?? '').trim()
      if (nome === '') erros.push({ path: 'name', message: 'O negócio precisa de um título.' })

      // PUT substitui o registro inteiro, então funil e estágio omitidos voltam
      // ao padrão — mas o padrão aqui é o que o registro JÁ tem, não o funil
      // `isDefault`: mudar de funil por omissão faria uma edição de título mover
      // o cartão de quadro.
      const funil = corpo.pipelineId ?? atual.pipeline_id
      const estagio = await estagioDoFunil(cliente, funil, corpo.stageId ?? null, erros, atual)
      await conferirVinculos(cliente, corpo, erros)
      if (erros.length > 0) throw camposInvalidos(erros)

      const alvo = estagio as Estagio
      const mudouDeEstagio = alvo.id !== atual.stage_id
      const fechado = alvo.is_won || alvo.is_lost

      await cliente.query(
        `UPDATE crm_opportunities
            SET name = $2, pipeline_id = $3, stage_id = $4, sort_order = $5,
                partner_id = $6, contact_name = $7, contact_email = $8, contact_phone = $9,
                owner_employee_id = $10, expected_value_cents = $11, expected_close_date = $12,
                source = $13, lost_reason_id = $14, quote_id = $15,
                stage_changed_at = $16, closed_at = $17, updated_at = now()
          WHERE id = $1`,
        [
          id,
          nome,
          funil,
          alvo.id,
          // Trocar o estágio por aqui manda o cartão para o FIM da coluna nova —
          // o contrato é explícito. Posicionar é o `PATCH .../stage`.
          mudouDeEstagio ? await proximaPosicao(cliente, alvo.id) : atual.sort_order,
          corpo.partnerId ?? null,
          corpo.contactName ?? null,
          corpo.contactEmail ?? null,
          corpo.contactPhone ?? null,
          corpo.ownerEmployeeId ?? null,
          corpo.expectedValueCents ?? null,
          corpo.expectedCloseDate ?? null,
          corpo.source ?? null,
          corpo.lostReasonId ?? null,
          corpo.quoteId ?? null,
          mudouDeEstagio ? new Date() : atual.stage_changed_at,
          // Limpo quando o cartão volta a um estágio aberto: reabrir é estado
          // legítimo, e manter a data faria o relatório contar a perda de novo.
          fechado ? (atual.closed_at ?? new Date()) : null,
        ],
      )
      return reply.send(paraDto(await porId(cliente, id)))
    },

    MoveCrmOpportunityStage: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeMovimento
      const atual = await porId(cliente, id)

      const destino = await estagioPorId(cliente, corpo.stageId as string)
      if (destino === undefined) {
        throw camposInvalidos([{ path: 'stageId', message: 'Estágio não encontrado.' }])
      }
      // A regra que o user pediu, e que o contrato já dizia: mover de ESTÁGIO só
      // aceita estágio do próprio funil. Mudar de funil é `PUT`, porque reseta a
      // posição — e um cartão que trocasse de quadro por aqui manteria a posição
      // de uma coluna que não existe do outro lado.
      if (destino.pipeline_id !== atual.pipeline_id) {
        throw camposInvalidos([
          {
            path: 'stageId',
            message: 'Este estágio é de outro funil. Para trocar de funil, use o PUT.',
          },
        ])
      }

      // Perda sem motivo não vira análise nenhuma — é a razão de o catálogo
      // existir. O contrato manda 400, e o motivo tem de ser da empresa.
      let motivo = atual.lost_reason_id
      if (destino.is_lost) {
        const informado = corpo.lostReasonId ?? null
        if (informado === null) {
          throw camposInvalidos([{ path: 'lostReasonId', message: 'Escolha o motivo da perda.' }])
        }
        const { rowCount } = await cliente.query('SELECT 1 FROM crm_lost_reasons WHERE id = $1', [
          informado,
        ])
        if (rowCount === 0) {
          throw camposInvalidos([
            { path: 'lostReasonId', message: 'Motivo de perda não encontrado nesta empresa.' },
          ])
        }
        motivo = informado
      }

      const posicao = await abrirEspaco(cliente, destino.id, corpo.precedeId ?? null, id)
      const mudouDeEstagio = destino.id !== atual.stage_id

      await cliente.query(
        `UPDATE crm_opportunities
            SET stage_id = $2, sort_order = $3, lost_reason_id = $4,
                stage_changed_at = $5, closed_at = $6, updated_at = now()
          WHERE id = $1`,
        [
          id,
          destino.id,
          posicao,
          motivo,
          // Reordenar DENTRO da mesma coluna não é mudança de estágio: manter o
          // carimbo é o que faz o apodrecimento medir "parado desde", e não
          // "mexido pela última vez".
          mudouDeEstagio ? new Date() : atual.stage_changed_at,
          destino.is_won || destino.is_lost ? (atual.closed_at ?? new Date()) : null,
        ],
      )
      await renumerar(cliente, destino.id)
      if (mudouDeEstagio) await renumerar(cliente, atual.stage_id)
      // `move`, e o destino junto: pelo padrão do `PATCH` isto seria um `update`
      // qualquer, e o log não distinguiria "mudou o título" de "declarou o
      // negócio perdido". O motivo da perda entra porque é o dado que a análise
      // usa — e some do registro atual assim que o cartão volta para o funil.
      auditar(req, {
        acao: 'move',
        detalhe: { stageId: destino.id, lostReasonId: motivo },
      })
      return reply.send(paraDto(await porId(cliente, id)))
    },

    CreateQuoteFromOpportunity: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }
      const oportunidade = await porId(cliente, id)

      // Caminho próprio, e não `POST /api/quotes` seguido de `PUT` na
      // oportunidade: com RLS e transação por request, falha entre as duas
      // deixaria um orçamento órfão — criado, sem vínculo, invisível para quem
      // pediu a conversão. Aqui as duas escritas caem na MESMA transação.
      if (oportunidade.quote_id !== null) {
        throw conflito('Esta oportunidade já tem orçamento.', TIPO.generico)
      }
      // O orçamento exige cliente, e a oportunidade pode ser um lead sem
      // cadastro. 400 e não 409: falta um dado do registro, e o operador resolve
      // cadastrando o parceiro e apontando-o na oportunidade.
      if (oportunidade.partner_id === null) {
        throw camposInvalidos([
          {
            path: 'partnerId',
            message: 'Converta o lead em cliente antes de gerar o orçamento.',
          },
        ])
      }

      const emissao = new Date().toISOString().slice(0, 10)
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO quotes (tenant_id, issued_at, expires_at, customer_id, customer_name,
                             project_name, salesperson_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [
          empresa,
          emissao,
          // A mesma validade de 5 dias do resto do módulo de orçamento
          // (`par_val_orc`): converter não inventa outra regra de negócio.
          validadePadrao(emissao),
          oportunidade.partner_id,
          // Congelado na emissão, como todo orçamento.
          oportunidade.partner_name ?? oportunidade.name,
          // O título do negócio vira a descrição da obra: é o que o operador
          // escreveu para se referir a este trabalho.
          oportunidade.name,
          oportunidade.owner_employee_id,
        ],
      )
      const orcamento = rows[0]?.id as string

      // O vínculo, na mesma transação. É o ponto do caminho próprio.
      await cliente.query(
        'UPDATE crm_opportunities SET quote_id = $2, updated_at = now() WHERE id = $1',
        [id, orcamento],
      )
      // Duas escritas, dois rastros. O padrão do caminho já aponta para
      // `quotes`, mas a oportunidade também mudou — e é por ela que alguém vai
      // procurar quando perguntar de onde saiu este orçamento.
      auditar(req, { acao: 'convert', linhaId: orcamento, detalhe: { opportunityId: id } })
      auditar(req, {
        tabela: 'crm_opportunities',
        linhaId: id,
        acao: 'update',
        detalhe: { quoteId: orcamento },
      })

      // O documento nasce SEM item: o contrato do orçamento não tem como
      // adivinhar a grade, e a oportunidade não guarda linha nenhuma — ela tem
      // valor PREVISTO, que é estimativa, não preço congelado.
      const { rows: documento } = await cliente.query(
        `SELECT q.id, q.number, q.series, q.issued_at::text AS issued_at,
                q.expires_at::text AS expires_at, q.customer_id, q.customer_name,
                q.project_name, q.status, q.total_cents, q.folder_number,
                q.closed_at::text AS closed_at, q.salesperson_id, pessoa.name AS salesperson_name,
                q.professional_id, prof.legal_name AS professional_name,
                q.discount_mode, q.discount_percent
           FROM quotes q
           LEFT JOIN employees pessoa ON pessoa.id = q.salesperson_id
           LEFT JOIN partners prof ON prof.id = q.professional_id
          WHERE q.id = $1`,
        [orcamento],
      )
      const cabecalho = documento[0] as Record<string, unknown>
      return reply.code(201).send({
        id: cabecalho.id,
        number: cabecalho.number,
        series: cabecalho.series,
        issuedAt: cabecalho.issued_at,
        expiresAt: cabecalho.expires_at,
        customerId: cabecalho.customer_id,
        customerName: cabecalho.customer_name,
        projectName: cabecalho.project_name,
        workId: null,
        workName: null,
        status: cabecalho.status,
        totalCents: Number(cabecalho.total_cents),
        folderNumber: cabecalho.folder_number,
        closedAt: cabecalho.closed_at,
        salespersonId: cabecalho.salesperson_id,
        salespersonName: cabecalho.salesperson_name,
        professionalId: cabecalho.professional_id,
        professionalName: cabecalho.professional_name,
        discountMode: cabecalho.discount_mode,
        discountPercent: cabecalho.discount_percent,
        specs: null,
        environments: [],
        items: [],
        // O orçamento nasce da oportunidade SEM plano de pagamento e SEM serviço,
        // e as três chaves vêm assim mesmo: `paymentInstallments` e `serviceItems`
        // são OBRIGATÓRIOS no `QuoteDetailDto`, e obrigatório ausente não é campo
        // faltando — é a resposta inteira caindo com 500 no serializador do
        // Fastify. Foi o que aconteceu aqui no `sync:contract` desta PR.
        //
        // `installmentPolicy` NÃO entra, e a ausência é o valor certo: carimbo que
        // não foi feito não se inventa com a política vigente de hoje. Ver
        // `src/modules/pagamento/documento.ts`.
        paymentTermId: null,
        paymentTermName: null,
        paymentInstallments: [],
        // Dívida herdada da web#308, dono na issue #101 — igual à de
        // `paraDtoDoDocumento` no orçamento e no pedido.
        serviceItems: [],
        // A REVISÃO nasce em 1: o orçamento da oportunidade é original, nunca
        // versão de outro. E o bloco de cancelamento nasce vazio pela mesma
        // razão do plano — documento que acabou de nascer não foi cancelado.
        revision: 1,
        revisionOfId: null,
        revisionOfNumber: null,
        cancelledAt: null,
        cancelReasonId: null,
        cancelReasonName: null,
        cancelNote: null,
      })
    },
  }
}

// --- apoio ---------------------------------------------------------------------

async function porId(cliente: PoolClient, id: string): Promise<Linha> {
  const { rows } = await cliente.query<Linha>(`SELECT ${COLUNAS} ${DE} WHERE o.id = $1`, [id])
  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Oportunidade não encontrada.')
  return linha
}

async function funilPadrao(cliente: PoolClient): Promise<string | null> {
  const { rows } = await cliente.query<{ id: string }>(
    'SELECT id FROM crm_pipelines WHERE is_default AND active',
  )
  return rows[0]?.id ?? null
}

async function estagioPorId(cliente: PoolClient, id: string): Promise<Estagio | undefined> {
  const { rows } = await cliente.query<Estagio>(
    'SELECT id, pipeline_id, is_won, is_lost FROM crm_stages WHERE id = $1',
    [id],
  )
  return rows[0]
}

/**
 * O estágio pedido, conferido contra o funil; ausente = o PRIMEIRO do funil (ou o
 * atual, numa alteração que não mexeu nele).
 *
 * Acumula em `erros` em vez de lançar: o corpo inteiro é conferido de uma vez, e
 * a tela recebe todos os campos errados juntos.
 */
async function estagioDoFunil(
  cliente: PoolClient,
  funil: string,
  pedido: string | null,
  erros: ErroDeCampo[],
  atual?: Linha,
): Promise<Estagio | null> {
  if (pedido === null && atual !== undefined && atual.pipeline_id === funil) {
    return {
      id: atual.stage_id,
      pipeline_id: atual.pipeline_id,
      is_won: atual.is_won,
      is_lost: atual.is_lost,
    }
  }
  if (pedido === null) {
    const { rows } = await cliente.query<Estagio>(
      `SELECT id, pipeline_id, is_won, is_lost FROM crm_stages
        WHERE pipeline_id = $1 ORDER BY sort, name LIMIT 1`,
      [funil],
    )
    const primeiro = rows[0]
    if (primeiro === undefined) {
      erros.push({
        path: 'stageId',
        message: 'Este funil ainda não tem estágio nenhum — crie as colunas antes.',
      })
      return null
    }
    return primeiro
  }

  const estagio = await estagioPorId(cliente, pedido)
  if (estagio === undefined) {
    erros.push({ path: 'stageId', message: 'Estágio não encontrado.' })
    return null
  }
  if (estagio.pipeline_id !== funil) {
    erros.push({ path: 'stageId', message: 'Este estágio não pertence ao funil escolhido.' })
    return null
  }
  return estagio
}

/** Parceiro, responsável e motivo têm de ser visíveis NESTA empresa. */
async function conferirVinculos(
  cliente: PoolClient,
  corpo: CorpoDeEscrita,
  erros: ErroDeCampo[],
): Promise<void> {
  if (corpo.partnerId) {
    const { rowCount } = await cliente.query('SELECT 1 FROM partner_tenant WHERE partner_id = $1', [
      corpo.partnerId,
    ])
    if (rowCount === 0) {
      erros.push({ path: 'partnerId', message: 'Parceiro não encontrado nesta empresa.' })
    }
  }
  if (corpo.ownerEmployeeId) {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM employee_company WHERE employee_id = $1',
      [corpo.ownerEmployeeId],
    )
    if (rowCount === 0) {
      erros.push({ path: 'ownerEmployeeId', message: 'Responsável não trabalha nesta empresa.' })
    }
  }
  if (corpo.lostReasonId) {
    const { rowCount } = await cliente.query('SELECT 1 FROM crm_lost_reasons WHERE id = $1', [
      corpo.lostReasonId,
    ])
    if (rowCount === 0) {
      erros.push({ path: 'lostReasonId', message: 'Motivo de perda não encontrado.' })
    }
  }
}

/** Fim da coluna: uma casa depois do último. */
async function proximaPosicao(cliente: PoolClient, estagio: string): Promise<number> {
  const { rows } = await cliente.query<{ proxima: number }>(
    `SELECT coalesce(max(sort_order), 0) + 1 AS proxima FROM crm_opportunities
      WHERE stage_id = $1`,
    [estagio],
  )
  return rows[0]?.proxima ?? 1
}

/**
 * A posição que o cartão ocupa na coluna de destino, ABRINDO espaço para ela.
 *
 * `precedeId` é referência a VIZINHO e não índice — índice é posição numa lista
 * que pode estar filtrada, vizinho é um fato sobre dois registros que o servidor
 * confere. Vizinho que não está no estágio de destino é 400: aceitar mandaria o
 * cartão para um lugar que quem arrastou não escolheu.
 *
 * O espaço é aberto empurrando quem está do vizinho para baixo. A primeira versão
 * gravava "meio ponto antes" e deixava o `renumerar` desempatar — mas `sort_order`
 * é `integer`, e o meio ponto morria no cast antes de chegar lá. Empurrar é
 * aritmética inteira do início ao fim, e o `renumerar` seguinte só fecha os
 * buracos.
 */
async function abrirEspaco(
  cliente: PoolClient,
  estagio: string,
  precede: string | null,
  proprio: string,
): Promise<number> {
  if (precede === null) return await proximaPosicao(cliente, estagio)

  if (precede === proprio) {
    throw camposInvalidos([
      { path: 'precedeId', message: 'Um cartão não pode ser posicionado antes de si mesmo.' },
    ])
  }
  const { rows } = await cliente.query<{ sort_order: number }>(
    'SELECT sort_order FROM crm_opportunities WHERE id = $1 AND stage_id = $2',
    [precede, estagio],
  )
  const vizinho = rows[0]
  if (vizinho === undefined) {
    throw camposInvalidos([
      { path: 'precedeId', message: 'Este cartão não está no estágio de destino.' },
    ])
  }

  // O próprio cartão fica de fora do empurrão: se ele já estava nesta coluna
  // acima do vizinho, empurrá-lo junto o manteria à frente e o movimento não
  // aconteceria.
  await cliente.query(
    `UPDATE crm_opportunities SET sort_order = sort_order + 1
      WHERE stage_id = $1 AND sort_order >= $2 AND id <> $3`,
    [estagio, vizinho.sort_order, proprio],
  )
  return vizinho.sort_order
}

/**
 * Renumera a coluna inteira em 1, 2, 3…
 *
 * É o passo que transforma o meio ponto de `posicaoNaColuna` em ordem total de
 * inteiros. Gap ou fracionário evitariam este `UPDATE`, mas empatam quando o
 * espaço acaba — e empate no quadro é cartão que troca de lugar sozinho a cada
 * leitura. Coluna de kanban tem dezenas de cartões, não milhares.
 */
async function renumerar(cliente: PoolClient, estagio: string): Promise<void> {
  await cliente.query(
    `UPDATE crm_opportunities alvo
        SET sort_order = ordenado.posicao
       FROM (SELECT id, row_number() OVER (ORDER BY sort_order, created_at) AS posicao
               FROM crm_opportunities WHERE stage_id = $1) ordenado
      WHERE alvo.id = ordenado.id AND alvo.sort_order <> ordenado.posicao`,
    [estagio],
  )
}

function paraDto(linha: Linha): Record<string, unknown> {
  return {
    id: linha.id,
    name: linha.name,
    pipelineId: linha.pipeline_id,
    pipelineName: linha.pipeline_name,
    stageId: linha.stage_id,
    stageName: linha.stage_name,
    order: linha.sort_order,
    partnerId: linha.partner_id,
    partnerName: linha.partner_name,
    contactName: linha.contact_name,
    contactEmail: linha.contact_email,
    contactPhone: linha.contact_phone,
    ownerEmployeeId: linha.owner_employee_id,
    ownerName: linha.owner_name,
    // `bigint` chega em string; o contrato declara inteiro. `null` continua
    // `null` — "ainda não estimado" é diferente de zero.
    expectedValueCents:
      linha.expected_value_cents === null ? null : Number(linha.expected_value_cents),
    expectedCloseDate: linha.expected_close_date,
    source: linha.source,
    // `date-time` aqui, ao contrário das datas do orçamento: o instante importa
    // para o apodrecimento contar dias a partir dele.
    stageChangedAt: linha.stage_changed_at.toISOString(),
    lostReasonId: linha.lost_reason_id,
    lostReasonName: linha.lost_reason_name,
    quoteId: linha.quote_id,
    closedAt: linha.closed_at === null ? null : linha.closed_at.toISOString(),
  }
}
