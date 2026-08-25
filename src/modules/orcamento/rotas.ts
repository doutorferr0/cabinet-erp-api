/**
 * `/api/quotes` — o orçamento, e o primeiro AGREGADO servido por este backend.
 *
 * Cadastro tem linha; documento tem CORPO. As três tabelas (`quotes`,
 * `quote_environments`, `quote_items`) nascem e morrem juntas, e é por isso que o
 * contrato manda cabeçalho, ambientes e itens numa resposta só: sub-recurso por
 * linha faria um `Gravar` virar N requisições sem transação entre elas, e falha
 * no meio deixaria metade da grade gravada.
 *
 * ## A tabela de recusas, e de onde cada código vem
 *
 * | pedido | resposta | por quê |
 * |---|---|---|
 * | listagem sem empresa ativa | `{rows:[],total:0}` | semântica do contrato |
 * | **detalhe sem empresa ativa** | **404** | ver abaixo — aqui NÃO é 409 |
 * | escrita/cancelamento sem empresa | **409** | a borda para antes do handler |
 * | id que não existe nesta empresa | **404** | |
 * | alterar orçamento cancelado | **409** | o contrato diz "é 409, não 400" |
 * | cancelar duas vezes | **409** | |
 * | corpo inválido | **400 + `fields[]`** | erro ao lado do controle, não frase solta |
 * | corpo válido que pede EXCEÇÃO sem ter a permissão | **403** | `./especiais.ts` |
 *
 * A última linha é a fase 1 das permissões especiais: desconto acima do teto e
 * valor diferente do de tabela deixaram de ser 400 para todo mundo e passaram a
 * depender de QUEM pede. O mesmo corpo grava para um papel e é recusado para
 * outro — e quando grava, fica registrado em `audit_log`.
 *
 * **O detalhe sem empresa ativa é 404, e não o 409 de `GET /api/products/{id}`.**
 * Não é incoerência minha: `GetProduct` declara 409 no contrato e `GetQuote` não
 * — as respostas dele são 200, 401, 403 e 404. O contrato é a lei, e a leitura
 * fecha: sem empresa não existe documento visível, e "não encontrado" é a
 * verdade. Servir um 409 que o contrato não declara faria o cliente gerado cair
 * no ramo de erro genérico.
 *
 * ## O que o servidor decide, e a escrita não manda
 *
 * `number` (sequência do banco), `customerName` (congelado da emissão),
 * `totalCents` de cada linha e do documento, e `status` — que só muda por
 * `/cancel`. Documento não se apaga nem se desativa: cancela, e continua na
 * listagem com a situação.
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
import type { PedidoDeLista } from '../../core/listagem/consulta.ts'
import { conferirObra } from '../obras/conferencia.ts'
import {
  apagarPlano,
  blocoNoDto,
  colunasDoCabecalho,
  gravarPlano,
  planoDe,
  resolverBloco,
} from '../pagamento/documento.ts'
// COMPÕE o módulo de preços em vez de reimplementar a busca: o repreçamento em
// massa (P11/G10) precisa da MESMA resolução, e duas cópias divergiriam com o
// sintoma aparecendo como preço diferente entre incluir a peça e repreçar.
import { precificar } from '../precos/precificacao.ts'
import {
  calcularTotais,
  DESCONTO_TOTAL,
  type ItemParaCalculo,
  type ModoDeDesconto,
  milesimosDaQuantidade,
  validadePadrao,
} from './calculo.ts'
import { type CorpoDeCancelamento, conferirMotivo } from './cancelamento.ts'
import {
  ambientesDe,
  itensDe,
  type LinhaDaGrade,
  type LinhaDeAmbiente,
  type LinhaDeItem,
  type LinhaDoDocumento,
  listar,
  porId,
  recorteDaListagem,
  situacaoDe,
} from './consulta.ts'
import { auditarOverrides, conferirEspeciais, type VendaParaConferir } from './especiais.ts'
import {
  apagarGrupos,
  conferirGrupos,
  copiarGrupos,
  type GrupoDoCorpo,
  type GrupoParaGravar,
  gravarGrupos,
  gruposDe,
  type LinhaDeGrupo,
  paraDtoDeGrupo,
  resolverGrupos,
} from './grupos.ts'
import {
  apagarServicos,
  conferirServicos,
  gravarServicos,
  paraDtoDeServico,
  percentuaisDoCadastro,
  resolverServicos,
  type ServicoDoCorpo,
  type ServicoParaGravar,
  servicosDe,
} from './servicos.ts'

type AmbienteDoCorpo = { code?: string; name?: string; order?: number }

type ItemDoCorpo = {
  lineNumber?: number
  environmentCode?: string | null
  variantId?: string | null
  description?: string
  finish?: string | null
  size?: string | null
  quantity?: number
  unit?: string | null
  unitPriceCents?: number
  discountPercent?: number
  supplierId?: string | null
  supplierName?: string | null
  supplierCode?: string | null
  supplierDescription?: string | null
  productGroup?: string | null
  /**
   * O grupo de produto da linha, por ID. É por ele que a linha entra numa linha
   * de `groupDiscounts` — `productGroup` é NOME congelado, e nome nunca foi
   * chave: dois grupos homônimos mandariam o desconto para o grupo errado.
   */
  productGroupId?: string | null
  pieceType?: string | null
}

type CorpoDeEscrita = {
  series?: string | null
  issuedAt?: string | null
  expiresAt?: string | null
  customerId?: string
  projectName?: string | null
  workId?: string | null
  folderNumber?: string | null
  closedAt?: string | null
  salespersonId?: string | null
  professionalId?: string | null
  discountMode?: ModoDeDesconto
  discountPercent?: number
  groupDiscounts?: GrupoDoCorpo[]
  /**
   * A condição de pagamento. Só o id viaja: o plano é do SERVIDOR — ver
   * `src/modules/pagamento/documento.ts` para por que as parcelas não estão aqui.
   */
  paymentTermId?: string | null
  environments?: AmbienteDoCorpo[]
  items?: ItemDoCorpo[]
  /**
   * A aba Serviços. **OPCIONAL, e ausente é VAZIO — nunca "preserva"**: o `PUT`
   * substitui o documento inteiro, e um `undefined` que preservasse a aba faria
   * a tela que ainda não a manda ressuscitar linha que o operador apagou.
   * Opcional só por transição — obrigatório faria toda escrita de documento
   * existente virar 400 no dia em que o contrato mergeou.
   */
  serviceItems?: ServicoDoCorpo[]
}

/** O documento já validado e com tudo que o servidor decidiu, pronto para gravar. */
type Documento = {
  series: string | null
  issuedAt: string | null
  expiresAt: string | null
  closedAt: string | null
  customerId: string
  customerName: string
  projectName: string | null
  workId: string | null
  folderNumber: string | null
  salespersonId: string | null
  professionalId: string | null
  discountMode: ModoDeDesconto
  discountPercent: number
  totalCents: bigint
  ambientes: Array<{ code: string; name: string; order: number }>
  /**
   * `precoCents` é o preço EFETIVO da linha — o que o corpo mandou, ou o que a
   * fórmula produziu quando ele não mandou nada. Ele existe separado de
   * `bruto.unitPriceCents` porque o bruto é o que CHEGOU, e gravar o bruto
   * desfaria a precificação do servidor sem que nada reclamasse.
   *
   * `calculadoCents` é o eco: o que a fórmula produziu, tenha ele virado preço ou
   * não. Os dois lado a lado é o que deixa a tela mostrar que a linha saiu abaixo
   * do calculado — sem publicar custo nem margem, que o contrato não tem.
   */
  itens: Array<{
    bruto: ItemDoCorpo
    totalCents: bigint
    precoCents: bigint
    calculadoCents: number | null
  }>
  servicos: ServicoParaGravar[]
  /**
   * As linhas de `groupDiscounts`, já com os valores do servidor. **Vazia fora do
   * modo `group`** — e vazia é o que se GRAVA, não o que se preserva: o `PUT`
   * substitui o documento inteiro, então trocar o modo apaga o carimbo antigo.
   */
  grupos: GrupoParaGravar[]
}

export function rotasDeOrcamento(): Record<string, RouteHandlerMethod> {
  return {
    ListQuotes: async (req, reply) => {
      // O recorte vem ANTES de olhar a conexão: `sortBy` fora da whitelist é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recorteDaListagem(req.query as PedidoDeLista)

      // Sem empresa ativa a leitura de LISTA é vazia, semântica do contrato — e
      // repare que não há conexão aberta neste caminho: a borda nem pegou uma.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listar(req.db, recorte)
      return reply.send({ rows: linhas.map(paraDtoDaGrade), total })
    },

    GetQuote: async (req, reply) => {
      const { id } = req.params as { id: string }
      // Sem empresa ativa NÃO existe documento visível — e este caminho não
      // declara 409 no contrato. Ver o cabeçalho do arquivo.
      if (req.db === undefined) throw naoEncontrado('Orçamento não encontrado.')
      return reply.send(await documentoInteiro(req.db, id))
    },

    CreateQuote: async (req, reply) => {
      // A borda já garantiu empresa ativa: escrita sem empresa para nela, com
      // 409, antes de o handler existir.
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const documento = await conferir(cliente, req.body as CorpoDeEscrita)
      // DEPOIS de `conferir`, e não dentro: o plano se resolve contra o TOTAL, e
      // o total só existe quando os itens já passaram pelo cálculo.
      const bloco = await resolverBloco(
        cliente,
        (req.body as CorpoDeEscrita).paymentTermId,
        documento.totalCents,
        documento.issuedAt ?? hoje(),
      )
      // Corpo válido; falta saber se ele pede EXCEÇÃO — desconto acima do teto,
      // valor diferente do de tabela. Recusa com 403 aqui, antes do INSERT.
      const excecoes = await conferirEspeciais(cliente, req.poder, comoVenda(documento))

      // O número vem do `DEFAULT nextval(...)` — nunca de `MAX(number)+1`, que é
      // como o legado dava o mesmo número a dois operadores simultâneos.
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO quotes (tenant_id, series, issued_at, expires_at, closed_at,
                             customer_id, customer_name, project_name, work_id, folder_number,
                             salesperson_id, professional_id,
                             discount_mode, discount_percent, total_cents,
                             payment_term_id, policy_min_total_to_install_cents,
                             policy_min_installment_cents, policy_max_installments)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         RETURNING id`,
        [...valoresDoCabecalho(empresa, documento), ...colunasDoCabecalho(bloco)],
      )
      const id = rows[0]?.id as string
      await gravarCorpo(cliente, empresa, id, documento)
      await gravarPlano(cliente, 'quote', empresa, id, bloco)
      auditarOverrides(req, id, excecoes)
      return reply.code(201).send(await documentoInteiro(cliente, id))
    },

    UpdateQuote: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }

      // A ordem importa: existe? está cancelado? só então o corpo. Um corpo
      // inválido para um documento cancelado tem de sair 409, não 400 — o
      // documento não aceita alteração nenhuma, boa ou ruim.
      await exigirAtivo(cliente, id, 'Orçamento cancelado não aceita alteração.')
      const documento = await conferir(cliente, req.body as CorpoDeEscrita)
      const bloco = await resolverBloco(
        cliente,
        (req.body as CorpoDeEscrita).paymentTermId,
        documento.totalCents,
        documento.issuedAt ?? hoje(),
      )
      const excecoes = await conferirEspeciais(cliente, req.poder, comoVenda(documento))

      // PUT substitui o documento INTEIRO. `customer_name` é regravado com o
      // nome de agora: é a emissão que congela, e esta É a emissão corrente.
      //
      // O carimbo do pagamento é REFEITO junto, e é o que se quer: o total pode
      // ter mudado nesta mesma gravação, e um plano velho sobre um total novo é
      // um documento cujas parcelas não somam o que ele cobra.
      await cliente.query(
        `UPDATE quotes SET series = $2, issued_at = $3, expires_at = $4, closed_at = $5,
                           customer_id = $6, customer_name = $7, project_name = $8,
                           work_id = $9, folder_number = $10, salesperson_id = $11,
                           professional_id = $12, discount_mode = $13, discount_percent = $14,
                           total_cents = $15,
                           payment_term_id = $16, policy_min_total_to_install_cents = $17,
                           policy_min_installment_cents = $18, policy_max_installments = $19,
                           updated_at = now()
          WHERE id = $1`,
        [id, ...valoresDoCabecalho(empresa, documento).slice(1), ...colunasDoCabecalho(bloco)],
      )
      // Apagar e regravar, e não casar linha a linha: o contrato diz que o PUT
      // substitui itens e ambientes junto, e casamento parcial ressuscitaria a
      // linha que o operador apagou na tela.
      await cliente.query('DELETE FROM quote_items WHERE quote_id = $1', [id])
      // O carimbo do desconto por grupo some junto: ele é DERIVADO das linhas, e
      // preservá-lo entre dois `PUT` deixaria o rodapé somando grupos que o
      // documento não tem mais. Antes dos itens não daria — a linha de grupo não
      // pende do item, e a ordem aqui é só legibilidade.
      await apagarGrupos(cliente, 'quote', id)
      // A aba Serviços some ANTES dos ambientes: a FK do ambiente é
      // `ON DELETE SET NULL`, e apagar na outra ordem desligaria em silêncio o
      // vínculo das linhas que estão prestes a sumir de qualquer jeito.
      await apagarServicos(cliente, 'quote', id)
      await cliente.query('DELETE FROM quote_environments WHERE quote_id = $1', [id])
      await apagarPlano(cliente, 'quote', id)
      await gravarCorpo(cliente, empresa, id, documento)
      await gravarPlano(cliente, 'quote', empresa, id, bloco)
      auditarOverrides(req, id, excecoes)
      return reply.send(await documentoInteiro(cliente, id))
    },

    /**
     * A REVISÃO — documento NOVO apontando o anterior.
     *
     * Resolve um caso REAL do legado, e não uma hipótese: dois orçamentos do
     * mesmo cliente no mesmo dia, sem nada no dado dizendo que o segundo
     * substitui o primeiro. Quem lia a lista contava dois negócios; quem media
     * conversão dividia por dois.
     *
     * **Copiar, e não editar o original**, pelo mesmo argumento da conversão: o
     * anterior é o que o cliente viu, e reescrevê-lo apaga a proposta que já
     * saiu pela porta. Como na conversão, a cópia é por `INSERT ... SELECT` e
     * **nada é recalculado** — o preço da revisão é o preço que estava lá, e
     * quem quiser repreçar edita a revisão depois, de propósito.
     *
     * **A emissão é HOJE e a validade recomeça a contar.** Copiar `expires_at`
     * faria a revisão nascer vencida sempre que o original fosse antigo — e
     * orçamento vencido no instante em que foi emitido é o tipo de dado que faz
     * o operador ignorar a coluna inteira.
     */
    ReviseQuote: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      const situacao = await situacaoDe(cliente, id)
      if (situacao === undefined) throw naoEncontrado('Orçamento não encontrado.')
      if (situacao.status === 'cancelled') {
        throw conflito('Orçamento cancelado não se revisa.', TIPO.transicaoInvalida)
      }
      // Conferido ANTES de gravar, para a resposta ser 409 com frase em vez do
      // 500 da violação de índice. O índice único parcial da `0060`
      // (`uq_quotes_revision_of`) continua sendo o que segura dois cliques
      // simultâneos — conferência sem unicidade é corrida de dois passos.
      const { rows: jaTem } = await cliente.query<{ id: string }>(
        'SELECT id FROM quotes WHERE revision_of_id = $1',
        [id],
      )
      if (jaTem[0] !== undefined) {
        throw conflito(
          'Este orçamento já tem revisão. Revise a mais recente.',
          TIPO.orcamentoJaRevisado,
        )
      }

      const emissao = hoje()
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO quotes (tenant_id, series, issued_at, expires_at, closed_at,
                             customer_id, customer_name, project_name, work_id, folder_number,
                             salesperson_id, professional_id,
                             discount_mode, discount_percent, total_cents,
                             revision, revision_of_id)
         SELECT tenant_id, series, $2, $3, NULL,
                customer_id, customer_name, project_name, work_id, folder_number,
                salesperson_id, professional_id,
                discount_mode, discount_percent, total_cents,
                revision + 1, id
           FROM quotes WHERE id = $1
         RETURNING id`,
        [id, emissao, validadePadrao(emissao)],
      )
      const novo = rows[0]?.id as string

      // Ambientes antes dos itens: o item aponta para o ambiente do MESMO
      // documento, e a ordem inversa faria a FK composta falhar.
      await cliente.query(
        `INSERT INTO quote_environments (tenant_id, quote_id, code, name, sort_order)
         SELECT tenant_id, $2, code, name, sort_order FROM quote_environments
          WHERE quote_id = $1`,
        [id, novo],
      )
      await cliente.query(
        // `calculated_unit_price_cents` é COPIADO, não recalculado: ele é o que a
        // fórmula dizia na emissão do orçamento ORIGINAL, e a revisão parte dali.
        // Recalcular faria a revisão de um orçamento antigo nascer comparando o
        // preço congelado de ontem com o índice de hoje — e toda linha pareceria
        // descontada no dia seguinte a um ajuste de índice.
        `INSERT INTO quote_items (tenant_id, quote_id, line_number, environment_code, variant_id,
                                  description, finish, size, quantity, unit,
                                  unit_price_cents, discount_percent,
                                  supplier_id, supplier_name, supplier_code, supplier_description,
                                  product_group, product_group_id, piece_type, total_cents,
                                  calculated_unit_price_cents)
         SELECT tenant_id, $2, line_number, environment_code, variant_id,
                description, finish, size, quantity, unit,
                unit_price_cents, discount_percent,
                supplier_id, supplier_name, supplier_code, supplier_description,
                product_group, product_group_id, piece_type, total_cents,
                calculated_unit_price_cents
           FROM quote_items WHERE quote_id = $1`,
        [id, novo],
      )
      // O desconto por grupo viaja com o resto do documento, e COPIADO como tudo
      // o mais: os valores são os que a emissão original carimbou.
      await copiarGrupos(cliente, 'quote', 'quote', id, novo)

      // `revise` e não `create`, com o ANTERIOR no rastro: a pergunta que este
      // log responde é "de onde veio esta versão", e ela não tem resposta se o
      // registro disser só que um orçamento nasceu.
      auditar(req, { acao: 'revise', linhaId: novo, detalhe: { revisionOfId: id } })
      return reply.code(201).send(await documentoInteiro(cliente, novo))
    },

    /**
     * Cancelar, agora COM MOTIVO — e o corpo é opcional.
     *
     * O legado grava `Mod_codigo` junto de `ven_situacao='C'`. Exigir o corpo
     * quebraria quem já cancela sem ele, e o contrato o declara
     * `required: false` por isso.
     */
    CancelQuote: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      // Cancelar duas vezes é 409, e não 200 silencioso: o segundo pedido
      // significa que quem chamou não sabia do primeiro.
      const motivo = await conferirMotivo(cliente, req.body as CorpoDeCancelamento | null)
      await exigirAtivo(cliente, id, 'Orçamento já está cancelado.')
      await cliente.query(
        `UPDATE quotes SET status = 'cancelled', cancelled_at = now(),
                           cancel_reason_id = $2, cancel_note = $3, updated_at = now()
          WHERE id = $1`,
        [id, motivo.reasonId, motivo.note],
      )
      // O verbo tem de ser declarado: pelo MÉTODO isto é um `POST`, e o padrão
      // de `POST` é `create`. O rastro diria que alguém criou um orçamento no
      // instante em que ele foi cancelado — a única leitura do log que é pior
      // que log nenhum.
      auditar(req, { acao: 'cancel' })
      return reply.send(await documentoInteiro(cliente, id))
    },
  }
}

/**
 * O documento validado, na forma que `./especiais.ts` confere.
 *
 * `documento.itens` são os itens que SOBREVIVERAM à validação, e a conversão só
 * é honesta porque `conferir` já lançou 400 se algum caiu: com item reprovado no
 * meio, o índice daqui deixaria de ser o índice do corpo e o 403 apontaria para
 * a linha errada na tela.
 */
function comoVenda(documento: Documento): VendaParaConferir {
  return {
    discountPercent: documento.discountPercent,
    itens: documento.itens.map((i) => i.bruto),
    // O teto vale nos TRÊS lugares onde o desconto pode estar. Deixar o grupo de
    // fora daqui seria deixar a exceção aberta pelo caminho mais usado da
    // operação — ver `especiais.ts`.
    groupDiscounts: documento.grupos,
  }
}

// --- leitura ------------------------------------------------------------------

async function documentoInteiro(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const cabecalho = await porId(cliente, id)
  if (cabecalho === undefined) throw naoEncontrado('Orçamento não encontrado.')
  const [ambientes, itens, servicos, grupos, plano] = await Promise.all([
    ambientesDe(cliente, id),
    itensDe(cliente, id),
    servicosDe(cliente, 'quote', id),
    gruposDe(cliente, 'quote', id),
    planoDe(cliente, 'quote', id),
  ])
  return {
    ...paraDtoDoDocumento(cabecalho, ambientes, itens, servicos, grupos),
    ...blocoNoDto(cabecalho, plano),
  }
}

/** Existe nesta empresa e não está cancelado. 404 antes de 409, nesta ordem. */
async function exigirAtivo(cliente: PoolClient, id: string, seCancelado: string): Promise<void> {
  const situacao = await situacaoDe(cliente, id)
  if (situacao === undefined) throw naoEncontrado('Orçamento não encontrado.')
  if (situacao.status === 'cancelled') throw conflito(seCancelado, TIPO.generico)
}

// --- validação ----------------------------------------------------------------

/**
 * O corpo inteiro, conferido de uma vez.
 *
 * **Todos os problemas do corpo saem juntos em `fields[]`**, e não um por
 * requisição: a grade de orçamento tem dezenas de linhas, e devolver o primeiro
 * erro faria o operador corrigir e reenviar dez vezes para descobrir dez
 * problemas. O `path` é o caminho no CORPO (`items.3.quantity`), que é o que a
 * tela sabe achar — nome de coluna do banco não serve.
 */
async function conferir(cliente: PoolClient, corpo: CorpoDeEscrita): Promise<Documento> {
  const erros: ErroDeCampo[] = []
  const modo: ModoDeDesconto =
    corpo.discountMode === 'general' || corpo.discountMode === 'group'
      ? corpo.discountMode
      : 'product'
  const descontoGeral = BigInt(corpo.discountPercent ?? 0)

  // O contrato é explícito: `discountPercent` do documento é "zero quando o modo
  // é `product`". No modo geral, o inverso — desconto de item somado ao geral
  // seria desconto composto, e 10% + 10% dá 19%, número que ninguém explica ao
  // cliente. Recusa em voz alta, nos dois sentidos. No modo `group`, os DOIS
  // ficam em zero: quem desconta é a linha de grupo.
  if (modo !== 'general' && descontoGeral !== 0n) {
    erros.push({
      path: 'discountPercent',
      message:
        modo === 'group'
          ? 'No modo `group` o desconto geral tem de ser zero — quem desconta é o grupo.'
          : 'No modo `product` o desconto geral tem de ser zero — quem desconta é a linha.',
    })
  }
  // O TETO não é conferido aqui desde a fase 1 das permissões especiais: passar
  // dele deixou de ser corpo inválido e virou exceção que alguém pode ter poder
  // para autorizar (`./especiais.ts`). O que sobra nesta função é o absurdo —
  // desconto negativo ou acima de 100% —, que papel nenhum autoriza.
  if (descontoGeral < 0n || descontoGeral > DESCONTO_TOTAL) {
    erros.push({ path: 'discountPercent', message: 'Desconto vai de 0 a 100%.' })
  }

  const ambientes = conferirAmbientes(corpo.environments ?? [], erros)
  const codigos = new Set(ambientes.map((a) => a.code))
  const itens = conferirItens(corpo.items ?? [], modo, codigos, erros)
  const servicos = conferirServicos(corpo.serviceItems ?? [], modo, codigos, erros)
  const grupos = await conferirGrupos(cliente, corpo.groupDiscounts ?? [], modo, erros)

  const emissao = corpo.issuedAt ?? hoje()
  const validade = corpo.expiresAt ?? validadePadrao(emissao)
  if (corpo.expiresAt !== undefined && corpo.expiresAt !== null && corpo.expiresAt < emissao) {
    erros.push({ path: 'expiresAt', message: 'A validade não pode ser anterior à emissão.' })
  }

  const doCadastro = await percentuaisDoCadastro(cliente, servicos.brutos, erros)
  const cliente_ = await conferirCliente(cliente, corpo.customerId, erros)
  await conferirObra(cliente, corpo.workId ?? null, corpo.customerId, erros, 'orçamento')
  await conferirConsultor(cliente, corpo.salespersonId ?? null, erros)
  await conferirProfissional(cliente, corpo.professionalId ?? null, erros)

  if (erros.length > 0) throw camposInvalidos(erros)

  // **O ITEM NASCE PRECIFICADO** (G9, api#114).
  //
  // A precificação vem DEPOIS do `throw`: não há por que consultar índice e
  // tabela de um documento que já vai ser recusado. E vem ANTES de
  // `calcularTotais`, que é o ponto — o total tem de ser calculado sobre o preço
  // EFETIVO. Precificar depois da soma daria uma linha com preço unitário do
  // servidor e total do cliente, e a diferença só apareceria no PDF.
  //
  // **Quem mandou preço manda.** O corpo com `unitPriceCents` preenchido é o
  // preço NEGOCIADO, e o servidor não o substitui — a fórmula continua visível
  // ao lado, em `calculatedUnitPriceCents`. O que o servidor preenche é a
  // ausência: `unitPriceCents` deixou de ser obrigatório no contrato justamente
  // para "incluir a peça e ela já vem com preço" ser possível.
  //
  // `calculado === null` mantém o que veio (zero, para a linha livre): quando não
  // há índice ou tabela, não existe preço a sugerir, e recusar aqui impediria de
  // gravar o orçamento inteiro por causa de um cadastro que falta.
  const calculados = await precificar(cliente, itens.brutos)
  const paraCalculo = itens.paraCalculo.map((item, i) => {
    const bruto = itens.brutos[i] as ItemDoCorpo
    const mandouPreco = bruto.unitPriceCents !== undefined && bruto.unitPriceCents !== null
    const calculado = calculados[i] ?? null
    if (mandouPreco || calculado === null) return item
    return { ...item, precoUnitarioCents: BigInt(calculado) }
  })

  // **As duas coleções entram na MESMA conta**, e não em duas somadas depois: no
  // modo `general` o desconto incide UMA vez sobre a soma, e calcular produto e
  // serviço em separado arredondaria dois blocos e daria um total que não fecha
  // com o que o PDF mostra. A concatenação preserva a ordem, e é por índice que
  // as fatias voltam para cada aba.
  const totais = calcularTotais(
    [...paraCalculo, ...servicos.paraCalculo],
    modo,
    descontoGeral,
    grupos.paraCalculo,
  )
  const totaisDeServico = totais.itensCents.slice(paraCalculo.length)
  return {
    series: corpo.series ?? null,
    issuedAt: emissao,
    expiresAt: validade,
    closedAt: corpo.closedAt ?? null,
    customerId: corpo.customerId as string,
    customerName: cliente_ as string,
    projectName: corpo.projectName ?? null,
    workId: corpo.workId ?? null,
    folderNumber: corpo.folderNumber ?? null,
    salespersonId: corpo.salespersonId ?? null,
    professionalId: corpo.professionalId ?? null,
    discountMode: modo,
    discountPercent: Number(descontoGeral),
    totalCents: totais.totalCents,
    ambientes,
    itens: itens.brutos.map((bruto, i) => ({
      bruto,
      totalCents: totais.itensCents[i] as bigint,
      precoCents: (paraCalculo[i] as ItemParaCalculo).precoUnitarioCents,
      calculadoCents: calculados[i] ?? null,
    })),
    servicos: resolverServicos(servicos.brutos, totaisDeServico, doCadastro),
    grupos: resolverGrupos(totais.grupos, grupos),
  }
}

function conferirAmbientes(
  lista: AmbienteDoCorpo[],
  erros: ErroDeCampo[],
): Array<{ code: string; name: string; order: number }> {
  const vistos = new Set<string>()
  const saida: Array<{ code: string; name: string; order: number }> = []

  lista.forEach((ambiente, i) => {
    const code = ambiente.code
    if (!code) {
      erros.push({ path: `environments.${i}.code`, message: 'Ambiente sem código.' })
      return
    }
    // O mesmo ambiente duas vezes no mesmo documento é a PK reclamando depois —
    // e o 500 do banco não diz ao operador qual linha repetiu.
    if (vistos.has(code)) {
      erros.push({
        path: `environments.${i}.code`,
        message: 'Este ambiente já está no documento.',
      })
      return
    }
    vistos.add(code)
    saida.push({ code, name: ambiente.name ?? '', order: ambiente.order ?? 0 })
  })
  return saida
}

function conferirItens(
  lista: ItemDoCorpo[],
  modo: ModoDeDesconto,
  ambientes: ReadonlySet<string>,
  erros: ErroDeCampo[],
): { brutos: ItemDoCorpo[]; paraCalculo: ItemParaCalculo[] } {
  const linhasVistas = new Set<number>()
  const brutos: ItemDoCorpo[] = []
  const paraCalculo: ItemParaCalculo[] = []

  lista.forEach((item, i) => {
    const onde = (campo: string) => `items.${i}.${campo}`
    let valido = true

    const linha = item.lineNumber
    if (typeof linha !== 'number' || !Number.isInteger(linha)) {
      erros.push({ path: onde('lineNumber'), message: 'Número da linha ausente.' })
      valido = false
    } else if (linhasVistas.has(linha)) {
      erros.push({ path: onde('lineNumber'), message: `A linha ${linha} aparece duas vezes.` })
      valido = false
    } else {
      linhasVistas.add(linha)
    }

    const milesimos = milesimosDaQuantidade(item.quantity ?? Number.NaN)
    if (milesimos === null) {
      erros.push({ path: onde('quantity'), message: 'Quantidade aceita até 3 casas decimais.' })
      valido = false
    } else if (milesimos <= 0n) {
      erros.push({ path: onde('quantity'), message: 'Quantidade tem de ser maior que zero.' })
      valido = false
    }

    const preco = BigInt(item.unitPriceCents ?? 0)
    if (preco < 0n) {
      erros.push({ path: onde('unitPriceCents'), message: 'Valor unitário não pode ser negativo.' })
      valido = false
    }

    const desconto = BigInt(item.discountPercent ?? 0)
    if (desconto < 0n || desconto > DESCONTO_TOTAL) {
      erros.push({ path: onde('discountPercent'), message: 'Desconto vai de 0 a 100%.' })
      valido = false
    } else if (modo !== 'product' && desconto !== 0n) {
      erros.push({
        path: onde('discountPercent'),
        message:
          modo === 'group'
            ? 'No modo `group` quem desconta é o grupo — a linha vai com zero.'
            : 'No modo `general` o desconto é um só, do documento — a linha vai com zero.',
      })
      valido = false
    }

    if (!item.description) {
      erros.push({ path: onde('description'), message: 'Descrição é obrigatória.' })
      valido = false
    }

    // O ambiente do item é ambiente DESTE documento. A FK composta pega isso no
    // banco, mas com uma mensagem que a tela não sabe onde pendurar.
    const ambiente = item.environmentCode
    if (ambiente !== undefined && ambiente !== null && !ambientes.has(ambiente)) {
      erros.push({
        path: onde('environmentCode'),
        message: 'Este ambiente não está na lista de ambientes do orçamento.',
      })
      valido = false
    }

    if (!valido) return
    brutos.push(item)
    paraCalculo.push({
      quantidadeMilesimos: milesimos as bigint,
      precoUnitarioCents: preco,
      descontoDoItem: desconto,
      productGroupId: item.productGroupId ?? null,
    })
  })

  return { brutos, paraCalculo }
}

/**
 * O cliente tem de ser visível NESTA empresa, e é a política que responde isso: a
 * consulta pergunta a `partner_tenant`, que está recortado. Cadastro do grupo sem
 * vínculo aqui não serve — seria o orçamento da empresa A para o cliente que só
 * a B atende. Devolve o nome, que é o que o documento CONGELA.
 */
async function conferirCliente(
  cliente: PoolClient,
  id: string | undefined,
  erros: ErroDeCampo[],
): Promise<string | null> {
  if (!id) {
    erros.push({ path: 'customerId', message: 'Escolha o cliente do orçamento.' })
    return null
  }
  const { rows } = await cliente.query<{ legal_name: string }>(
    `SELECT p.legal_name FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id
      WHERE pt.partner_id = $1`,
    [id],
  )
  const nome = rows[0]?.legal_name
  if (nome === undefined) {
    erros.push({ path: 'customerId', message: 'Cliente não encontrado nesta empresa.' })
    return null
  }
  return nome
}

async function conferirConsultor(
  cliente: PoolClient,
  id: string | null,
  erros: ErroDeCampo[],
): Promise<void> {
  if (id === null) return
  // `employee_company` está sob a política: quem não trabalha nesta empresa não
  // aparece, e portanto não pode ser o Consultor(a) do documento.
  const { rowCount } = await cliente.query(
    'SELECT 1 FROM employee_company WHERE employee_id = $1',
    [id],
  )
  if (rowCount === 0) {
    erros.push({ path: 'salespersonId', message: 'Consultor(a) não trabalha nesta empresa.' })
  }
}

async function conferirProfissional(
  cliente: PoolClient,
  id: string | null,
  erros: ErroDeCampo[],
): Promise<void> {
  if (id === null) return
  // O contrato diz o que ele é: `PartnerDto.id` com papel `professional`, não
  // cadastro à parte. Aceitar um cliente aqui encheria o campo Arquiteto com
  // gente que nunca especificou nada.
  const { rows } = await cliente.query<{ is_professional: boolean }>(
    `SELECT p.is_professional FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id
      WHERE pt.partner_id = $1`,
    [id],
  )
  const parceiro = rows[0]
  if (parceiro === undefined) {
    erros.push({ path: 'professionalId', message: 'Profissional não encontrado nesta empresa.' })
    return
  }
  if (!parceiro.is_professional) {
    erros.push({
      path: 'professionalId',
      message: 'Este parceiro não tem o papel de Profissional Externo.',
    })
  }
}

/** Data de HOJE em `YYYY-MM-DD`, que é o formato `date` do contrato. */
function hoje(): string {
  return new Date().toISOString().slice(0, 10)
}

// --- gravação -----------------------------------------------------------------

function valoresDoCabecalho(empresa: string, doc: Documento): unknown[] {
  return [
    empresa,
    doc.series,
    doc.issuedAt,
    doc.expiresAt,
    doc.closedAt,
    doc.customerId,
    doc.customerName,
    doc.projectName,
    doc.workId,
    doc.folderNumber,
    doc.salespersonId,
    doc.professionalId,
    doc.discountMode,
    doc.discountPercent,
    // `bigint` volta para string na fronteira do driver: `pg` não serializa
    // BigInt, e mandar `Number` aqui reintroduziria o double que o cálculo
    // inteiro existe para evitar.
    doc.totalCents.toString(),
  ]
}

/**
 * Ambientes primeiro, itens depois — e a ordem é a FK, não estética: o item
 * aponta para o ambiente do mesmo documento, e gravar ao contrário faria a
 * primeira linha com ambiente falhar.
 */
async function gravarCorpo(
  cliente: PoolClient,
  empresa: string,
  quoteId: string,
  doc: Documento,
): Promise<void> {
  for (const ambiente of doc.ambientes) {
    await cliente.query(
      `INSERT INTO quote_environments (tenant_id, quote_id, code, name, sort_order)
       VALUES ($1,$2,$3,$4,$5)`,
      [empresa, quoteId, ambiente.code, ambiente.name, ambiente.order],
    )
  }
  for (const { bruto, totalCents, precoCents, calculadoCents } of doc.itens) {
    await cliente.query(
      `INSERT INTO quote_items (tenant_id, quote_id, line_number, environment_code, variant_id,
                                description, finish, size, quantity, unit,
                                unit_price_cents, discount_percent,
                                supplier_id, supplier_name, supplier_code, supplier_description,
                                product_group, product_group_id, piece_type, total_cents,
                                calculated_unit_price_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        empresa,
        quoteId,
        bruto.lineNumber,
        bruto.environmentCode ?? null,
        bruto.variantId ?? null,
        bruto.description,
        bruto.finish ?? null,
        bruto.size ?? null,
        bruto.quantity,
        bruto.unit ?? null,
        // O preço EFETIVO, e não `bruto.unitPriceCents`: quando o corpo veio sem
        // preço, quem o produziu foi a fórmula, e gravar o bruto desfaria a
        // precificação em silêncio.
        precoCents.toString(),
        bruto.discountPercent ?? 0,
        bruto.supplierId ?? null,
        bruto.supplierName ?? null,
        bruto.supplierCode ?? null,
        bruto.supplierDescription ?? null,
        bruto.productGroup ?? null,
        bruto.productGroupId ?? null,
        bruto.pieceType ?? null,
        totalCents.toString(),
        calculadoCents,
      ],
    )
  }
  // A aba Serviços por ÚLTIMO, pelo mesmo motivo dos itens: a linha aponta para
  // o ambiente deste documento, e o ambiente tem de existir antes.
  await gravarServicos(cliente, 'quote', empresa, quoteId, doc.servicos)
  await gravarGrupos(cliente, 'quote', empresa, quoteId, doc.grupos)
}

// --- saída --------------------------------------------------------------------

function paraDtoDaGrade(linha: LinhaDaGrade): Record<string, unknown> {
  return {
    id: linha.id,
    // String: o contrato o declara assim, e número de documento se lê e se
    // digita — não se soma.
    number: linha.number,
    series: linha.series,
    issuedAt: linha.issued_at,
    expiresAt: linha.expires_at,
    customerId: linha.customer_id,
    customerName: linha.customer_name,
    projectName: linha.project_name,
    // O par `id`+`name` da OBRA (`0055`). `projectName` continua ao lado e NÃO é
    // o mesmo dado: um é o texto digitado no documento, o outro é como a obra se
    // chama hoje — sobrescrever um com o outro apagaria o que o operador
    // escreveu.
    workId: linha.work_id,
    workName: linha.work_name,
    status: linha.status,
    // A REVISÃO viaja na LISTA, e não só no detalhe: é ali que os dois
    // orçamentos do mesmo dia aparecem lado a lado, e é ali que "v2 do 1042"
    // deixa de parecer um segundo negócio.
    revision: linha.revision,
    revisionOfId: linha.revision_of_id,
    totalCents: Number(linha.total_cents),
  }
}

function paraDtoDoDocumento(
  cabecalho: LinhaDoDocumento,
  ambientes: LinhaDeAmbiente[],
  itens: LinhaDeItem[],
  servicos: Awaited<ReturnType<typeof servicosDe>>,
  grupos: LinhaDeGrupo[],
): Record<string, unknown> {
  return {
    ...paraDtoDaGrade(cabecalho),
    folderNumber: cabecalho.folder_number,
    closedAt: cabecalho.closed_at,
    cancelledAt: cabecalho.cancelled_at,
    cancelReasonId: cabecalho.cancel_reason_id,
    // Resolvido na LEITURA, e não congelado na gravação: é o nome de HOJE da
    // lista de apoio, a mesma leitura que `salespersonName` faz.
    cancelReasonName: cabecalho.cancel_reason_name,
    cancelNote: cabecalho.cancel_note,
    // O número do anterior, resolvido pelo servidor — o que a tela mostra sem
    // uma segunda requisição.
    revisionOfNumber: cabecalho.revision_of_number,
    salespersonId: cabecalho.salesperson_id,
    salespersonName: cabecalho.salesperson_name,
    professionalId: cabecalho.professional_id,
    professionalName: cabecalho.professional_name,
    discountMode: cabecalho.discount_mode,
    discountPercent: cabecalho.discount_percent,
    // A aba Serviços, que o contrato declara OBRIGATÓRIA no detalhe: vem sempre,
    // vazia quando o documento não tem linha nenhuma. Era `[]` fixo enquanto a
    // camada de leitura e escrita não existia (issue #101) — agora é a consulta.
    serviceItems: servicos.map(paraDtoDeServico),
    // **Vazia quando o modo não é `group`, e nunca ausente**: o contrato diz, com
    // essas palavras, que ausente e vazia leem igual na tela e diferente na conta.
    groupDiscounts: grupos.map(paraDtoDeGrupo),
    environments: ambientes.map((a) => ({ code: a.code, name: a.name, order: a.sort_order })),
    items: itens.map((item) => ({
      lineNumber: item.line_number,
      environmentCode: item.environment_code,
      variantId: item.variant_id,
      description: item.description,
      finish: item.finish,
      size: item.size,
      // `numeric` chega em string; aqui o contrato quer número, ao contrário de
      // `unitInQty` do produto, que ele declara string.
      quantity: Number(item.quantity),
      unit: item.unit,
      unitPriceCents: Number(item.unit_price_cents),
      discountPercent: item.discount_percent,
      supplierId: item.supplier_id,
      supplierName: item.supplier_name,
      supplierCode: item.supplier_code,
      supplierDescription: item.supplier_description,
      productGroup: item.product_group,
      productGroupId: item.product_group_id,
      pieceType: item.piece_type,
      totalCents: Number(item.total_cents),
      // O ECO da fórmula, ao lado do preço praticado. Nulo continua nulo — é o
      // que o contrato declara para linha livre, variante sem tabela,
      // fornecedor sem índice e índice inativo. `Number(null)` seria zero, e
      // zero aqui faria a tela desenhar "sugerido R$ 0,00".
      calculatedUnitPriceCents:
        item.calculated_unit_price_cents === null ? null : Number(item.calculated_unit_price_cents),
    })),
  }
}
