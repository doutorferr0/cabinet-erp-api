/**
 * As ROTAS de participação e comissão — a FASE B do G8 (issue #118).
 *
 * O módulo existe desde a `0044` e não tinha porta. `fechamento.ts` diz por
 * escrito o que faltava: *"quem traduz para Problem Details é o handler, no dia
 * em que o contrato publicar a rota"*. A `web#337` publicou os oito caminhos e as
 * treze operações; este arquivo é o dia.
 *
 * **Este arquivo COMPÕE e não reescreve.** A aritmética da faixa mora em
 * `faixas.ts`, a apuração do período em `apuracao.ts`, o fechamento em
 * `fechamento.ts`, o congelamento do perfil em `participacao.ts`, e página/teto/
 * `sortBy` em `src/core/listagem/`. O que é destes handlers é o que só a borda
 * HTTP sabe: qual DTO sai, qual URN carrega cada recusa, e quem é o ator — da
 * SESSÃO, nunca do corpo.
 *
 * ## As três coisas que este arquivo NÃO faz, e as três estão declaradas
 *
 * 1. **Não valida percentual vindo do cliente contra o que a pessoa "pode"
 *    ganhar.** Quem decide se este operador escreve comissão é a MATRIZ
 *    (`src/core/http/classificacao.ts`), e as três linhas específicas entraram
 *    nesta mesma PR: sem elas, `/api/orders/:id/participants` herdava
 *    `pedidos:editar` e o Vendedor gravava o próprio percentual.
 * 2. **Não abate DEVOLUÇÃO da base da Reserva Técnica.** O contrato descreve o
 *    abatimento (`FrmRT.Qrydevolucao` desconta `DevolucaoProduto` por grupo) e o
 *    motor não o implementa. É dívida do MOTOR, não da porta: mexer em
 *    `apuracao.ts` sem o caso real conferido — o item do DoD que a #118 deixou
 *    aberto — trocaria um número que ninguém mediu por outro. Fica na issue.
 * 3. **Não recorta o período por data de CONCLUSÃO.** O contrato diz que o eixo é
 *    `Ven_DataConclusao`; `orders` não tem essa coluna, e `apuracao.ts` recorta
 *    por `issued_at` desde que foi escrito. Coluna nova é migração, e migração é
 *    outro passo com número reservado. Declarado aqui para não virar surpresa de
 *    fechamento de mês.
 */

import type { FastifyRequest, RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  TIPO,
} from '../../core/http/problema.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'
import { apurarPeriodo, type GanhoApurado, type Periodo } from './apuracao.ts'
import {
  CAMPOS_DO_GANHO,
  type DonoDaFaixa,
  documentoPorId,
  faixasCongeladas,
  faixasDoPerfil,
  fechamentoPorId,
  itensDoDocumento,
  type LinhaDaEntrada,
  type LinhaDaFaixaCongelada,
  type LinhaDaFaixaDoPerfil,
  type LinhaDaReserva,
  type LinhaDoFechamentoDto,
  type LinhaDoParticipante,
  listarFaixas,
  listarFechamentos,
  listarLinhas,
  listarParticipantes,
  listarReservas,
  nomesDeGruposAtivos,
  origensJaPagas,
  participacoesDoDocumento,
  pessoasJaPagasNoDocumento,
  recorteDeFaixas,
  recorteDeFechamentos,
  recorteDeLinhas,
  recorteDeParticipantes,
  recorteDeReservas,
  reservaPorId,
  TAMANHO_DO_GRUPO,
} from './consulta.ts'
import { apurarParticipante, ehOperador, type Faixa, type ItemApurado } from './faixas.ts'
import { fecharPeriodo } from './fechamento.ts'
import { porParticipante } from './participacao.ts'

const PERCENTUAL_MAXIMO = 1_000_000

/**
 * A empresa da transação, ou a recusa do contrato.
 *
 * Sem empresa ativa, ESCRITA e DETALHE POR ID são **409** — o código que o
 * contrato reserva para "este recurso exige empresa". A borda já recusou antes
 * daqui; este guarda existe porque `req.db` é `undefined` no mesmo caso e o tipo
 * o exige. Listagem não passa por aqui: lá "sem empresa" é `{rows:[],total:0}`.
 */
function transacao(req: FastifyRequest): {
  cliente: PoolClient
  empresa: string
} {
  if (req.db === undefined || req.empresaAtiva === null) {
    throw conflito('Escolha uma empresa.', TIPO.semEmpresaAtiva)
  }
  return { cliente: req.db, empresa: req.empresaAtiva }
}

// --- os DTOs ----------------------------------------------------------------

function faixaCongeladaParaDto(linha: LinhaDaFaixaCongelada) {
  return {
    productGroupId: linha.product_group_id,
    productGroupName: linha.product_group,
    operator: linha.operator,
    discountPercent: linha.discount_percent,
    percent: linha.percent,
  }
}

function participanteParaDto(linha: LinhaDoParticipante, faixas: readonly LinhaDaFaixaCongelada[]) {
  return {
    id: linha.id,
    role: linha.role,
    employeeId: linha.employee_id,
    employeeName: linha.employee_name,
    partnerId: linha.partner_id,
    partnerName: linha.partner_name,
    personName: linha.person_name,
    percent: linha.percent,
    isPrincipal: linha.is_principal,
    validFrom: linha.valid_from,
    // **A faixa cujo grupo não resolve para um id SAI da lista**, e é a única
    // perda que esta ponte impõe: `OrderParticipantTierDto` exige
    // `productGroupId` não-nulo, e um id inventado seria pior que a ausência.
    // Acontece só quando alguém RENOMEIA o grupo no catálogo depois do
    // congelamento — o cálculo continua correto, porque ele casa por NOME e o
    // nome está congelado nos dois lados. Ver o cabeçalho de `consulta.ts`.
    tiers: faixas.filter((f) => f.product_group_id !== null).map(faixaCongeladaParaDto),
  }
}

function faixaDoPerfilParaDto(linha: LinhaDaFaixaDoPerfil) {
  return {
    id: linha.id,
    productGroupId: linha.product_group_id,
    productGroupName: linha.product_group,
    operator: linha.operator,
    discountPercent: linha.discount_percent,
    percent: linha.percent,
    active: linha.active,
  }
}

function reservaParaDto(linha: LinhaDaReserva) {
  return {
    id: linha.id,
    orderId: linha.order_id,
    orderNumber: linha.order_number,
    partnerId: linha.partner_id,
    partnerName: linha.partner_name,
    kind: linha.kind,
    status: linha.status,
    productCents: Number(linha.product_cents),
    serviceCents: Number(linha.service_cents),
    totalCents: Number(linha.total_cents),
    issuedAt: linha.issued_at,
    note: linha.note,
    cancelledAt: linha.cancelled_at,
  }
}

function fechamentoParaDto(linha: LinhaDoFechamentoDto) {
  return {
    id: linha.id,
    periodStart: linha.period_start,
    periodEnd: linha.period_end,
    status: linha.status,
    closedAt: linha.closed_at,
    closedByEmployeeId: linha.closed_by,
    closedByEmployeeName: linha.closed_by_name,
    entryCount: Number(linha.entry_count),
    totalCents: Number(linha.total_cents),
  }
}

/**
 * `technical_reserve` do banco vira `technical-reserve` no contrato.
 *
 * A diferença é de vocabulário e não de conceito: o `CHECK` da `0044` fechou o
 * valor com underscore (é nome de tabela), e o contrato publica o hífen (é
 * vocabulário de API). A tradução mora aqui, num lugar só, porque um `replace`
 * espalhado pelos handlers é o tipo de coisa que passa a divergir na terceira
 * chamada.
 */
function origemParaDto(tipo: 'order' | 'technical_reserve'): 'order' | 'technical-reserve' {
  return tipo === 'order' ? 'order' : 'technical-reserve'
}

function linhaParaDto(linha: LinhaDaEntrada) {
  return {
    id: linha.id,
    employeeId: linha.employee_id,
    partnerId: linha.partner_id,
    personName: linha.person_name,
    sourceType: origemParaDto(linha.source_type),
    sourceId: linha.source_id,
    sourceNumber: linha.source_number,
    baseCents: Number(linha.base_cents),
    percent: linha.percent,
    amountCents: Number(linha.amount_cents),
  }
}

// --- a grade de PARTICIPAÇÃO ------------------------------------------------

type LinhaDaGrade = {
  id?: string | null
  role: 'attendant' | 'professional'
  employeeId?: string | null
  partnerId?: string | null
  percent?: number | null
  isPrincipal: boolean
  validFrom?: string | null
}

/** A chave que identifica a PESSOA de uma linha, em qualquer dos dois papéis. */
function pessoaDa(linha: { employeeId?: string | null; partnerId?: string | null }): string {
  return `${linha.employeeId ?? ''}:${linha.partnerId ?? ''}`
}

/**
 * As seis recusas de 400 que o contrato lista, todas com o campo apontado.
 *
 * Vêm ANTES de qualquer escrita e todas de uma vez: devolver a primeira faria a
 * tela corrigir um campo por requisição, e a grade tem N linhas.
 */
function conferirGrade(
  linhas: readonly LinhaDaGrade[],
  profissionais: ReadonlySet<string>,
  daCasa: ReadonlyMap<string, LinhaDoParticipante>,
): ErroDeCampo[] {
  const erros: ErroDeCampo[] = []
  const principalPorPapel = new Map<string, number>()
  const pessoaPorPapel = new Set<string>()

  linhas.forEach((linha, i) => {
    const onde = `participants.${i}`

    // 1. papel sem a pessoa dele, ou com as duas.
    const temColaborador = linha.employeeId !== undefined && linha.employeeId !== null
    const temParceiro = linha.partnerId !== undefined && linha.partnerId !== null
    if (linha.role === 'attendant' && (!temColaborador || temParceiro)) {
      erros.push({
        path: `${onde}.employeeId`,
        message: 'Atendente é colaborador: informe `employeeId` e não `partnerId`.',
      })
    }
    if (linha.role === 'professional' && (!temParceiro || temColaborador)) {
      erros.push({
        path: `${onde}.partnerId`,
        message: 'Profissional é parceiro: informe `partnerId` e não `employeeId`.',
      })
    }

    // 2. parceiro sem o papel `professional`.
    if (
      linha.role === 'professional' &&
      temParceiro &&
      !profissionais.has(linha.partnerId as string)
    ) {
      erros.push({
        path: `${onde}.partnerId`,
        message: 'Este parceiro não tem o papel `professional`.',
      })
    }

    // 3. dois principais no mesmo papel.
    if (linha.isPrincipal) {
      const quantos = (principalPorPapel.get(linha.role) ?? 0) + 1
      principalPorPapel.set(linha.role, quantos)
      if (quantos > 1) {
        erros.push({
          path: `${onde}.isPrincipal`,
          message: `Já há outro \`${linha.role}\` principal nesta grade.`,
        })
      }
    }

    // 4. a mesma pessoa duas vezes no mesmo papel.
    const chave = `${linha.role}:${pessoaDa(linha)}`
    if (pessoaPorPapel.has(chave)) {
      erros.push({ path: onde, message: 'Esta pessoa já está na grade neste papel.' })
    }
    pessoaPorPapel.add(chave)

    // 5. percentual fora da escala.
    if (
      linha.percent !== undefined &&
      linha.percent !== null &&
      (linha.percent < 0 || linha.percent > PERCENTUAL_MAXIMO)
    ) {
      erros.push({
        path: `${onde}.percent`,
        message: `percent vai de 0 a ${PERCENTUAL_MAXIMO} (4 casas); veio ${linha.percent}.`,
      })
    }

    // 6. `id` que não é participação DESTE pedido — e, junto, `id` que muda de
    //    pessoa. O eco existe para dizer "esta linha é a MESMA", e é ele que
    //    preserva as faixas congeladas: trocar a pessoa mantendo o id deixaria as
    //    faixas de quem saiu penduradas em quem entrou.
    if (linha.id !== undefined && linha.id !== null) {
      const atual = daCasa.get(linha.id)
      if (atual === undefined) {
        erros.push({ path: `${onde}.id`, message: 'Esta participação não é deste pedido.' })
      } else if (atual.role !== linha.role || pessoaDa(pessoaGravada(atual)) !== pessoaDa(linha)) {
        erros.push({
          path: `${onde}.id`,
          message: 'Participação existente não troca de pessoa nem de papel — mande linha nova.',
        })
      }
    }
  })

  return erros
}

/** A linha gravada na forma que `pessoaDa` lê. */
function pessoaGravada(linha: LinhaDoParticipante): {
  employeeId: string | null
  partnerId: string | null
} {
  return { employeeId: linha.employee_id, partnerId: linha.partner_id }
}

/** O principal de um papel, entre as linhas que o corpo trouxe. */
function principalDoPapel<T extends { role: string; isPrincipal: boolean }>(
  linhas: readonly T[],
  papel: string,
): T | undefined {
  return linhas.find((linha) => linha.role === papel && linha.isPrincipal)
}

async function gravarGrade(
  cliente: PoolClient,
  empresa: string,
  orderId: string,
  linhas: readonly LinhaDaGrade[],
  daCasa: ReadonlyMap<string, LinhaDoParticipante>,
): Promise<void> {
  const ecoados = new Set(
    linhas.map((linha) => linha.id).filter((id): id is string => id !== undefined && id !== null),
  )

  // Removidas primeiro: a `0044` tem índice ÚNICO parcial de principal por papel
  // (`ux_order_participants_principal`), e trocar quem é o principal sem apagar
  // antes colidiria com a linha que está de saída.
  const remover = [...daCasa.keys()].filter((id) => !ecoados.has(id))
  if (remover.length > 0) {
    // As faixas congeladas caem por `ON DELETE CASCADE` da FK composta.
    await cliente.query(`DELETE FROM order_participants WHERE id = ANY($1::uuid[])`, [remover])
  }

  // **Zerar o principal ANTES de reatribuí-lo**, e não é zelo: o índice
  // `ux_order_participants_principal` é único e PARCIAL por (documento, papel).
  // Trocar quem é o principal entre duas linhas ECOADAS colidiria no meio do
  // laço se a que ganha o posto viesse primeiro no corpo — e a ordem do corpo é
  // do cliente. Uma passada a mais compra a independência da ordem.
  await cliente.query(
    `UPDATE order_participants SET is_principal = false WHERE order_id = $1 AND is_principal`,
    [orderId],
  )

  for (const linha of linhas) {
    if (linha.id !== undefined && linha.id !== null) {
      const atual = daCasa.get(linha.id) as LinhaDoParticipante
      await cliente.query(
        `UPDATE order_participants
            SET percent = $2, is_principal = $3, valid_from = $4::date, updated_at = now()
          WHERE id = $1`,
        [
          linha.id,
          // `null` no eco é "não mexi no percentual", e não "zere": a linha já
          // tem o valor congelado, e reler o perfil aqui recopiaria o cadastro de
          // HOJE para dentro de um documento de março.
          linha.percent ?? atual.percent,
          linha.isPrincipal,
          linha.validFrom ?? null,
        ],
      )
      continue
    }

    await porParticipante(
      cliente,
      empresa,
      orderId,
      linha.role === 'attendant'
        ? { papel: 'attendant', employeeId: linha.employeeId as string }
        : { papel: 'professional', partnerId: linha.partnerId as string },
      // `exactOptionalPropertyTypes` está ligado: `percentualExplicito:
      // undefined` NÃO é o mesmo que ausente, e a diferença aqui é de dinheiro —
      // ausente é "leia o perfil", presente é "vale este número".
      linha.percent === undefined || linha.percent === null
        ? { principal: linha.isPrincipal, vigenteDe: linha.validFrom ?? null }
        : {
            percentualExplicito: linha.percent,
            principal: linha.isPrincipal,
            vigenteDe: linha.validFrom ?? null,
          },
    )
  }
}

async function gradeDoDocumento(
  cliente: PoolClient,
  pedido: PedidoDeLista,
  orderId: string,
): Promise<{ rows: unknown[]; total: number }> {
  const recorte = recorteDeParticipantes(pedido, orderId)
  const { linhas, total } = await listarParticipantes(cliente, recorte)
  const faixas = await faixasCongeladas(
    cliente,
    linhas.map((linha) => linha.id),
  )
  return {
    rows: linhas.map((linha) => participanteParaDto(linha, faixas.get(linha.id) ?? [])),
    total,
  }
}

// --- o PERFIL de faixas -----------------------------------------------------

type LinhaDoPerfil = {
  id?: string | null
  productGroupId?: string | null
  operator: string
  discountPercent: number
  percent: number
  active: boolean
}

function conferirPerfil(
  linhas: readonly LinhaDoPerfil[],
  grupos: ReadonlyMap<string, string>,
  daPessoa: ReadonlySet<string>,
): ErroDeCampo[] {
  const erros: ErroDeCampo[] = []
  const condicoes = new Set<string>()

  linhas.forEach((linha, i) => {
    const onde = `tiers.${i}`

    // 1. condição repetida — `productGroupId` nulo inclusive.
    const condicao = `${linha.productGroupId ?? ''}|${linha.operator}|${linha.discountPercent}`
    if (condicoes.has(condicao)) {
      erros.push({
        path: onde,
        message: 'Já há outra faixa com esta condição (grupo, operador e desconto).',
      })
    }
    condicoes.add(condicao)

    // 2. grupo que não é `GRUPO_PRODUTO` ATIVO. Id de outro `kind` é 400 e não
    //    404: o que está errado é o campo do corpo, não o recurso pedido.
    if (linha.productGroupId !== undefined && linha.productGroupId !== null) {
      const nome = grupos.get(linha.productGroupId)
      if (nome === undefined) {
        erros.push({
          path: `${onde}.productGroupId`,
          message: 'Este id não é um grupo de produto ativo.',
        })
      } else if (nome.length > TAMANHO_DO_GRUPO) {
        // A coluna da faixa é `varchar(60)` e o nome do lookup vai a 160. Sem
        // esta recusa, o `INSERT` daria `22001` do Postgres — 500 na tela, com a
        // mensagem falando de truncamento de string.
        erros.push({
          path: `${onde}.productGroupId`,
          message: `O nome deste grupo passa de ${TAMANHO_DO_GRUPO} caracteres e não cabe numa faixa.`,
        })
      }
    }

    // 3. escala dos dois percentuais.
    for (const campo of ['discountPercent', 'percent'] as const) {
      const valor = linha[campo]
      if (valor < 0 || valor > PERCENTUAL_MAXIMO) {
        erros.push({
          path: `${onde}.${campo}`,
          message: `${campo} vai de 0 a ${PERCENTUAL_MAXIMO} (4 casas); veio ${valor}.`,
        })
      }
    }

    // 4. `id` que não é faixa DESTA pessoa.
    if (linha.id !== undefined && linha.id !== null && !daPessoa.has(linha.id)) {
      erros.push({ path: `${onde}.id`, message: 'Esta faixa não é desta pessoa.' })
    }
  })

  return erros
}

async function gravarPerfil(
  cliente: PoolClient,
  empresa: string,
  dono: DonoDaFaixa,
  linhas: readonly LinhaDoPerfil[],
  grupos: ReadonlyMap<string, string>,
  daPessoa: ReadonlySet<string>,
): Promise<void> {
  const ecoados = new Set(
    linhas.map((linha) => linha.id).filter((id): id is string => id !== undefined && id !== null),
  )
  const remover = [...daPessoa].filter((id) => !ecoados.has(id))
  if (remover.length > 0) {
    await cliente.query(`DELETE FROM commission_tiers WHERE id = ANY($1::uuid[])`, [remover])
  }

  for (const linha of linhas) {
    const nomeDoGrupo =
      linha.productGroupId === undefined || linha.productGroupId === null
        ? null
        : (grupos.get(linha.productGroupId) as string)

    if (linha.id !== undefined && linha.id !== null) {
      await cliente.query(
        `UPDATE commission_tiers
            SET product_group = $2, operator = $3, discount_percent = $4,
                percent = $5, active = $6, updated_at = now()
          WHERE id = $1`,
        [linha.id, nomeDoGrupo, linha.operator, linha.discountPercent, linha.percent, linha.active],
      )
      continue
    }

    await cliente.query(
      `INSERT INTO commission_tiers
         (tenant_id, ${dono.coluna}, product_group, operator, discount_percent, percent, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        empresa,
        dono.id,
        nomeDoGrupo,
        linha.operator,
        linha.discountPercent,
        linha.percent,
        linha.active,
      ],
    )
  }
}

async function perfilDaPessoa(
  cliente: PoolClient,
  pedido: PedidoDeLista,
  dono: DonoDaFaixa,
): Promise<{ rows: unknown[]; total: number }> {
  const recorte = recorteDeFaixas(pedido, dono)
  const { linhas, total } = await listarFaixas(cliente, recorte)
  return { rows: linhas.map(faixaDoPerfilParaDto), total }
}

/** As duas portas do perfil são a MESMA rotina, com a coluna trocada. */
function handlersDoPerfil(coluna: 'employee_id' | 'partner_id') {
  const lista: RouteHandlerMethod = async (req, reply) => {
    const consulta = req.query as PedidoDeLista
    const { id } = req.params as { id: string }
    const dono: DonoDaFaixa = { coluna, id }
    // O recorte vem ANTES de olhar a conexão: `sortBy` fora da whitelist é 400
    // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400 numa
    // sessão e 200 vazio na outra.
    recorteDeFaixas(consulta, dono)
    if (req.db === undefined) return reply.send({ rows: [], total: 0 })

    // Não confere a pessoa, pelo motivo de `ListOrderParticipants`: perfil vazio
    // de quem não existe é a mesma resposta de quem existe e não tem faixa — que
    // é situação legítima e comum, e o contrato a descreve como "ainda não
    // configurado". Quem confere é o `PUT`.
    return reply.send(await perfilDaPessoa(req.db, consulta, dono))
  }

  const substituir: RouteHandlerMethod = async (req, reply) => {
    const { cliente, empresa } = transacao(req)
    const { id } = req.params as { id: string }
    const dono: DonoDaFaixa = { coluna, id }
    const corpo = req.body as { tiers: LinhaDoPerfil[] }

    if (!(await pessoaExiste(cliente, dono))) {
      throw naoEncontrado(
        coluna === 'employee_id' ? 'Colaborador não encontrado.' : 'Parceiro não encontrado.',
      )
    }
    if (coluna === 'partner_id' && !(await ehProfissional(cliente, id))) {
      // 400 e não 403: perfil de participação só existe para quem indica venda, e
      // o que está errado é o RECURSO pedido, não o poder de quem pede.
      throw camposInvalidos([
        { path: 'id', message: 'Este parceiro não tem o papel `professional`.' },
      ])
    }

    const grupos = await nomesDeGruposAtivos(
      cliente,
      corpo.tiers
        .map((linha) => linha.productGroupId)
        .filter((valor): valor is string => valor !== undefined && valor !== null),
    )
    const daPessoa = await faixasDoPerfil(cliente, dono)
    const erros = conferirPerfil(corpo.tiers, grupos, daPessoa)
    if (erros.length > 0) throw camposInvalidos(erros)

    await gravarPerfil(cliente, empresa, dono, corpo.tiers, grupos, daPessoa)
    return reply.send(await perfilDaPessoa(cliente, req.query as PedidoDeLista, dono))
  }

  return { lista, substituir }
}

async function pessoaExiste(cliente: PoolClient, dono: DonoDaFaixa): Promise<boolean> {
  const tabela = dono.coluna === 'employee_id' ? 'employees' : 'partners'
  const { rowCount } = await cliente.query(`SELECT 1 FROM ${tabela} WHERE id = $1`, [dono.id])
  return (rowCount ?? 0) > 0
}

async function ehProfissional(cliente: PoolClient, partnerId: string): Promise<boolean> {
  const { rowCount } = await cliente.query(
    `SELECT 1 FROM partners WHERE id = $1 AND is_professional`,
    [partnerId],
  )
  return (rowCount ?? 0) > 0
}

async function profissionaisEntre(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await cliente.query<{ id: string }>(
    `SELECT id FROM partners WHERE id = ANY($1::uuid[]) AND is_professional`,
    [[...ids]],
  )
  return new Set(rows.map((r) => r.id))
}

// --- a APURAÇÃO de um par (documento, profissional) --------------------------

function faixaDaLinha(linha: LinhaDaFaixaCongelada): Faixa | null {
  // O `CHECK` da migração já fecha o vocabulário; a guarda aqui é para o TIPO —
  // sem ela `operator` entraria como `string` no motor e o `switch` exaustivo
  // pararia de ser exaustivo. Mesma guarda de `apuracao.ts`.
  if (!ehOperador(linha.operator)) return null
  return {
    productGroup: linha.product_group,
    operador: linha.operator,
    descontoDaFaixa: linha.discount_percent,
    percentual: linha.percent,
  }
}

// --- os handlers ------------------------------------------------------------

export function rotasDeComissoes(): Record<string, RouteHandlerMethod> {
  const doColaborador = handlersDoPerfil('employee_id')
  const doParceiro = handlersDoPerfil('partner_id')

  return {
    ListOrderParticipants: async (req, reply) => {
      const consulta = req.query as PedidoDeLista
      const { id } = req.params as { id: string }
      recorteDeParticipantes(consulta, id)
      // Sem empresa ativa a leitura de LISTA é vazia — semântica do contrato. O
      // operador recém-criado, ainda sem vínculo, não tem documento; não é erro
      // dele.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      // **A LISTAGEM não confere o pai, e a ESCRITA confere.** Coleção vazia de
      // um documento que não existe não esconde nada — o RLS já garante que
      // "vazio" significa "nada seu aqui" —, enquanto GRAVAR contra um pedido
      // inexistente é erro do cliente e sai 404 no `PUT` logo abaixo. É onde o
      // 404 do contrato é alcançável, e é onde ele importa.
      return reply.send(await gradeDoDocumento(req.db, consulta, id))
    },

    ReplaceOrderParticipants: async (req, reply) => {
      const { cliente, empresa } = transacao(req)
      const { id } = req.params as { id: string }
      const corpo = req.body as { participants: LinhaDaGrade[] }

      const documento = await documentoPorId(cliente, id)
      if (documento === undefined) throw naoEncontrado('Pedido de venda não encontrado.')
      if (documento.status === 'cancelled') {
        throw conflito('Pedido cancelado não muda de participação.', TIPO.transicaoInvalida)
      }

      const daCasa = await participacoesDoDocumento(cliente, id)
      const profissionais = await profissionaisEntre(
        cliente,
        corpo.participants
          .map((linha) => linha.partnerId)
          .filter((valor): valor is string => valor !== undefined && valor !== null),
      )
      const erros = conferirGrade(corpo.participants, profissionais, daCasa)
      if (erros.length > 0) throw camposInvalidos(erros)

      // **A troca do profissional PRINCIPAL não passa pela grade.** Ela tem DATA
      // e justificativa, e quem a faz é `POST /api/orders/{id}/professional`;
      // aqui a vigência seria reescrita sem ninguém dizer.
      const principalDeAgora = [...daCasa.values()].find(
        (linha) => linha.role === 'professional' && linha.is_principal,
      )
      const principalPedido = principalDoPapel(corpo.participants, 'professional')
      if (
        principalDeAgora !== undefined &&
        principalPedido !== undefined &&
        pessoaDa(pessoaGravada(principalDeAgora)) !== pessoaDa(principalPedido)
      ) {
        throw conflito(
          'A troca do profissional principal é feita por `POST /api/orders/{id}/professional`.',
          TIPO.profissionalExigeTransferencia,
        )
      }

      // **O que já virou dinheiro não se reescreve pelo documento.** Vale para a
      // linha REMOVIDA e para a que muda de percentual; acrescentar quem ainda
      // não recebeu passa normalmente.
      const jaPagas = await pessoasJaPagasNoDocumento(cliente, id)
      if (jaPagas.size > 0) {
        const ecoados = new Set(
          corpo.participants
            .map((linha) => linha.id)
            .filter((valor): valor is string => valor !== undefined && valor !== null),
        )
        const mexidas = [...daCasa.values()].filter((linha) => {
          if (!ecoados.has(linha.id)) return true
          const pedida = corpo.participants.find((p) => p.id === linha.id) as LinhaDaGrade
          return pedida.percent !== undefined && pedida.percent !== null
            ? pedida.percent !== linha.percent
            : false
        })
        const paga = mexidas.find((linha) => jaPagas.has(pessoaDa(pessoaGravada(linha))))
        if (paga !== undefined) {
          throw conflito(
            'Esta participação já virou linha de fechamento; a correção é fechamento novo.',
            TIPO.participanteJaApurado,
          )
        }
      }

      await gravarGrade(cliente, empresa, id, corpo.participants, daCasa)
      return reply.send(await gradeDoDocumento(cliente, req.query as PedidoDeLista, id))
    },

    ListEmployeeCommissionTiers: doColaborador.lista,
    ReplaceEmployeeCommissionTiers: doColaborador.substituir,
    ListPartnerCommissionTiers: doParceiro.lista,
    ReplacePartnerCommissionTiers: doParceiro.substituir,

    ListTechnicalReserves: async (req, reply) => {
      const consulta = req.query as PedidoDeLista & {
        orderId?: string
        partnerId?: string
        status?: string
        from?: string
        to?: string
      }
      const recorte = recorteDeReservas(consulta, consulta)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarReservas(req.db, recorte)
      return reply.send({ rows: linhas.map(reservaParaDto), total })
    },

    CreateTechnicalReserve: async (req, reply) => {
      const { cliente, empresa } = transacao(req)
      const corpo = req.body as {
        orderId: string
        partnerId: string
        kind: 'project' | 'standalone'
        issuedAt?: string | null
        note?: string | null
      }

      const documento = await documentoPorId(cliente, corpo.orderId)
      if (documento === undefined) throw naoEncontrado('Pedido de venda não encontrado.')
      if (documento.status === 'cancelled') {
        throw conflito('Venda desfeita não paga indicação.', TIPO.transicaoInvalida)
      }
      if (!(await ehProfissional(cliente, corpo.partnerId))) {
        throw camposInvalidos([
          { path: 'partnerId', message: 'Este parceiro não tem o papel `professional`.' },
        ])
      }

      const daCasa = [...(await participacoesDoDocumento(cliente, corpo.orderId)).values()]
      const participacao = daCasa.find(
        (linha) => linha.role === 'professional' && linha.partner_id === corpo.partnerId,
      )
      if (participacao === undefined) {
        // Não há sobre o que apurar, e inventar uma participação aqui seria pagar
        // quem o documento não diz que indicou.
        throw conflito(
          'Este pedido não tem participação deste profissional.',
          TIPO.transicaoInvalida,
        )
      }

      // O par (pedido, profissional) ativo é único por `ux_technical_reserves_ativa`.
      // A pergunta é feita antes para responder 409 nomeado em vez de `23505`.
      const { rowCount: jaAtiva } = await cliente.query(
        `SELECT 1 FROM technical_reserves
          WHERE order_id = $1 AND partner_id = $2 AND status = 'active'`,
        [corpo.orderId, corpo.partnerId],
      )
      if ((jaAtiva ?? 0) > 0) {
        throw conflito(
          'Este pedido já tem uma reserva técnica ativa para este profissional.',
          TIPO.reservaJaLancada,
        )
      }

      // **O VALOR É DO SERVIDOR**, apurado sobre a participação CONGELADA: o
      // corpo não traz número nenhum de dinheiro, e é assim de propósito —
      // percentual vindo do cliente sobre o próprio ganho é afirmação, não fato.
      const congeladas = (await faixasCongeladas(cliente, [participacao.id])).get(participacao.id)
      const faixas = (congeladas ?? [])
        .map(faixaDaLinha)
        .filter((faixa): faixa is Faixa => faixa !== null)
      const itens = await itensDoDocumento(cliente, corpo.orderId)
      const doGrupo = (natureza: 'product' | 'service'): ItemApurado[] =>
        itens
          .filter((item) => item.natureza === natureza)
          .map((item) => ({
            productGroup: item.product_group,
            totalCents: BigInt(item.total_cents),
          }))

      const produto = apurarParticipante(
        doGrupo('product'),
        faixas,
        documento.discount_percent,
        participacao.percent,
      )
      const servico = apurarParticipante(
        doGrupo('service'),
        faixas,
        documento.discount_percent,
        participacao.percent,
      )

      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO technical_reserves
           (tenant_id, order_id, partner_id, kind, product_cents, service_cents, total_cents,
            issued_at, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7, coalesce($8::date, CURRENT_DATE), $9)
         RETURNING id`,
        [
          empresa,
          corpo.orderId,
          corpo.partnerId,
          corpo.kind,
          produto.valorCents.toString(),
          servico.valorCents.toString(),
          (produto.valorCents + servico.valorCents).toString(),
          corpo.issuedAt ?? null,
          corpo.note ?? null,
        ],
      )
      const criada = await reservaPorId(cliente, (rows[0] as { id: string }).id)
      return reply.code(201).send(reservaParaDto(criada as LinhaDaReserva))
    },

    CancelTechnicalReserve: async (req, reply) => {
      const { cliente } = transacao(req)
      const { id } = req.params as { id: string }

      const reserva = await reservaPorId(cliente, id)
      if (reserva === undefined) throw naoEncontrado('Reserva técnica não encontrada.')
      if (reserva.status === 'cancelled') {
        // Cancelar duas vezes não é idempotência: é sinal de que quem pediu está
        // vendo outra tela.
        throw conflito('Esta reserva técnica já está cancelada.', TIPO.transicaoInvalida)
      }
      if ((await origensJaPagas(cliente, 'technical_reserve', [id])).has(id)) {
        throw conflito(
          'Esta reserva já virou linha de fechamento; a correção é fechamento novo.',
          TIPO.participanteJaApurado,
        )
      }

      await cliente.query(
        `UPDATE technical_reserves SET status = 'cancelled', updated_at = now() WHERE id = $1`,
        [id],
      )
      // `POST` derivaria `create`, e o rastro diria que esta reserva NASCEU
      // agora. É o caso que `auditar` existe para consertar.
      auditar(req, { acao: 'cancel' })
      return reply.send(reservaParaDto((await reservaPorId(cliente, id)) as LinhaDaReserva))
    },

    GetCommissionEarnings: async (req, reply) => {
      const consulta = req.query as PedidoDeLista & {
        from: string
        to: string
        role?: 'attendant' | 'professional'
        employeeId?: string
        partnerId?: string
      }
      // A fronteira é a de sempre, e é UMA: página, teto e whitelist saem de
      // `recortar` mesmo com a ordenação acontecendo em memória. Ver
      // `CAMPOS_DO_GANHO`.
      const recorte = recortarGanhos(consulta)
      if (req.db === undefined) {
        return reply.send({
          from: consulta.from,
          to: consulta.to,
          page: consulta.page ?? 1,
          pageSize: recorte.limite,
          total: 0,
          summary: { amountCents: 0, participationCount: 0, orderCount: 0 },
          rows: [],
        })
      }

      const periodo: Periodo = { de: consulta.from, ate: consulta.to }
      const apurados = (await apurarPeriodo(req.db, periodo)).filter((ganho) => {
        if (consulta.role !== undefined && ganho.papel !== consulta.role) return false
        if (consulta.employeeId !== undefined && ganho.employeeId !== consulta.employeeId) {
          return false
        }
        if (consulta.partnerId !== undefined && ganho.partnerId !== consulta.partnerId) return false
        return true
      })

      // **O `summary` é do período INTEIRO, não da página** — o contrato escreve
      // por quê: somar a página daria o total de 20 registros com cara de total
      // do mês.
      const summary = {
        amountCents: Number(apurados.reduce((soma, g) => soma + g.valorCents, 0n)),
        participationCount: apurados.length,
        orderCount: new Set(apurados.map((g) => g.orderId)).size,
      }

      const ordenados = ordenarGanhos(apurados, consulta.sortBy ?? 'amountCents', consulta.sortDesc)
      const pagina = ordenados.slice(recorte.deslocamento, recorte.deslocamento + recorte.limite)

      return reply.send({
        from: consulta.from,
        to: consulta.to,
        page: consulta.page ?? 1,
        pageSize: recorte.limite,
        total: apurados.length,
        summary,
        rows: pagina.map((ganho) => ({
          orderId: ganho.orderId,
          orderNumber: ganho.orderNumber,
          participantId: ganho.participantId,
          role: ganho.papel,
          employeeId: ganho.employeeId,
          partnerId: ganho.partnerId,
          personName: ganho.nome,
          orderDiscountPercent: ganho.descontoDaVenda,
          baseCents: Number(ganho.baseCents),
          percent: ganho.percentualEfetivo,
          amountCents: Number(ganho.valorCents),
        })),
      })
    },

    ListCommissionClosings: async (req, reply) => {
      const consulta = req.query as PedidoDeLista
      const recorte = recorteDeFechamentos(consulta)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listarFechamentos(req.db, recorte)
      return reply.send({ rows: linhas.map(fechamentoParaDto), total })
    },

    CreateCommissionClosing: async (req, reply) => {
      const { cliente, empresa } = transacao(req)
      const corpo = req.body as { periodStart: string; periodEnd: string }
      if (corpo.periodEnd < corpo.periodStart) {
        throw camposInvalidos([
          { path: 'periodEnd', message: 'O fim do período não pode ser anterior ao início.' },
        ])
      }

      const resultado = await fecharPeriodo(
        cliente,
        empresa,
        { de: corpo.periodStart, ate: corpo.periodEnd },
        req.session.employeeId,
      )

      switch (resultado.tipo) {
        case 'ja-fechado':
          throw conflito(
            `Este período já foi fechado em ${resultado.fechadoEm}.`,
            TIPO.periodoJaFechado,
          )
        case 'origem-ja-paga':
          // Nada é gravado: a transação do request volta inteira. A saída é
          // ajustar o período, não insistir — daí o `detail` nomear a origem.
          throw conflito(
            `A origem ${resultado.sourceId} já foi paga em outro fechamento.`,
            TIPO.origemJaPaga,
          )
        case 'nada-a-fechar':
          // **Não é erro, e não grava.** Fechamento vazio travaria o período para
          // o lançamento atrasado, que é o caso comum de quem fecha comissão.
          return reply.send({ outcome: 'nothing-to-close', closing: null })
        case 'fechado': {
          const criado = await fechamentoPorId(cliente, resultado.closingId)
          return reply.send({
            outcome: 'closed',
            closing: fechamentoParaDto(criado as LinhaDoFechamentoDto),
          })
        }
      }
    },

    ListCommissionClosingEntries: async (req, reply) => {
      const consulta = req.query as PedidoDeLista
      const { id } = req.params as { id: string }
      recorteDeLinhas(consulta, id)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      // Sem conferência do fechamento, como nas outras três listagens deste
      // módulo: a coleção é append-only e a linha só existe com o cabeçalho,
      // então "vazio" e "não existe" são o mesmo fato para quem lê.
      const recorte = recorteDeLinhas(consulta, id)
      const { linhas, total } = await listarLinhas(req.db, recorte)
      return reply.send({ rows: linhas.map(linhaParaDto), total })
    },
  }
}

/**
 * A fronteira dos ganhos.
 *
 * O `onde` e o `ordem` que ele devolve NÃO chegam a consulta nenhuma — a
 * apuração é do motor em TypeScript. O que se usa é `limite` e `deslocamento`, e
 * sobretudo as três recusas: `pageSize` acima de 100, página zero e `sortBy` fora
 * da whitelist. Reescrevê-las aqui seria a segunda fronteira.
 */
function recortarGanhos(consulta: PedidoDeLista) {
  return recortar(consulta, {
    campos: CAMPOS_DO_GANHO,
    buscaEm: [],
    ordemPadrao: 'amountCents',
  })
}

/**
 * A ordenação dos ganhos, em memória e sobre o campo do DTO.
 *
 * O desempate é `orderNumber` sempre, e não é detalhe: sem ele duas
 * participações do mesmo valor trocariam de página entre duas chamadas iguais, e
 * a tela mostraria a mesma linha duas vezes ou nenhuma.
 */
function ordenarGanhos(
  ganhos: readonly GanhoApurado[],
  campo: string,
  decrescente: boolean | undefined,
): GanhoApurado[] {
  const chave = (ganho: GanhoApurado): number | string => {
    switch (campo) {
      case 'personName':
        return ganho.nome
      case 'orderNumber':
        return ganho.orderNumber
      case 'baseCents':
        return Number(ganho.baseCents)
      case 'percent':
        return ganho.percentualEfetivo
      default:
        return Number(ganho.valorCents)
    }
  }
  const sinal = decrescente ? -1 : 1
  return [...ganhos].sort((a, b) => {
    const x = chave(a)
    const y = chave(b)
    if (x === y) return a.orderNumber.localeCompare(b.orderNumber, 'pt-BR')
    if (typeof x === 'string' && typeof y === 'string') {
      return sinal * x.localeCompare(y, 'pt-BR')
    }
    return sinal * ((x as number) - (y as number))
  })
}
