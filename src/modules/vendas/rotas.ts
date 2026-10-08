/**
 * `/api/orders` — o pedido de venda, e a CONVERSÃO que o legado fazia errado.
 *
 * O documento é o mesmo agregado do orçamento: cabeçalho, ambientes e itens
 * nascem e morrem juntos, e por isso viajam numa resposta só — sub-recurso por
 * linha faria um `Gravar` virar N requisições sem transação entre elas.
 *
 * ## O que este módulo COMPÕE, e o que ele repete
 *
 * **A aritmética é importada do orçamento** (`../orcamento/calculo.ts`), não
 * copiada. Os três sub-DTOs do contrato — ambiente, item e item de escrita — são
 * **idênticos** aos do orçamento, e as regras de desconto são as mesmas do
 * legado (`Ven_TipoDesc`, `Par_LimitDescCli`): é a MESMA conta, não uma parecida.
 * Uma segunda cópia divergiria no dia em que o teto de 10% mudasse num lado só, e
 * o defeito sairia como dois totais diferentes para o mesmo carrinho. Aquela
 * conta já foi provada por mutação em `tests/calculo-do-orcamento.test.ts`;
 * reimplementá-la aqui jogaria essa prova fora.
 *
 * O SQL, esse, é próprio — as tabelas são outras, e a `0016` explica por que não
 * são as mesmas com uma coluna de tipo.
 *
 * ## A tabela de recusas
 *
 * | pedido | resposta | por quê |
 * |---|---|---|
 * | listagem sem empresa ativa | `{rows:[],total:0}` | semântica do contrato |
 * | **detalhe sem empresa ativa** | **404** | `GetOrder` não declara 409 — ver abaixo |
 * | escrita/cancelamento sem empresa | **409** | a borda para antes do handler |
 * | id que não existe nesta empresa | **404** | |
 * | alterar pedido cancelado | **409** | o contrato diz "é 409, não 400" |
 * | corpo válido que pede EXCEÇÃO sem ter a permissão | **403** | `../orcamento/especiais.ts` |
 * | cancelar duas vezes | **409** | |
 * | converter orçamento cancelado | **409** | |
 * | converter duas vezes o mesmo orçamento | **409** | e o índice único segura a corrida |
 * | corpo inválido | **400 + `fields[]`** | erro ao lado do controle |
 *
 * **O detalhe sem empresa ativa é 404, não 409**, e é a mesma decisão de
 * `GetQuote`: as respostas declaradas de `GetOrder` são 200, 401, 403 e 404. Sem
 * empresa não existe documento visível, e "não encontrado" é a verdade. Servir um
 * 409 que o contrato não declara faria o cliente gerado cair no ramo genérico.
 *
 * ## O que o servidor decide, e a escrita não manda
 *
 * `number` (sequência do banco), `customerName` (congelado da emissão),
 * `totalCents` de cada linha e do documento, `status` (só muda por `/cancel`) e
 * `quoteId` — que **a escrita não carrega de propósito**: a origem se estabelece
 * na conversão e não se reescreve, senão um `PUT` mudaria de qual orçamento o
 * pedido nasceu.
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
  calcularTotais,
  DESCONTO_TOTAL,
  type ItemParaCalculo,
  type ModoDeDesconto,
  milesimosDaQuantidade,
} from '../orcamento/calculo.ts'
import { type CorpoDeCancelamento, conferirMotivo } from '../orcamento/cancelamento.ts'
import {
  auditarOverrides,
  conferirEspeciais,
  type VendaParaConferir,
} from '../orcamento/especiais.ts'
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
} from '../orcamento/grupos.ts'
// A aba Serviços é do ORÇAMENTO e o pedido a importa, pela mesma razão do
// cálculo: os sub-DTOs do contrato são idênticos e a herança do percentual do
// eletricista é a mesma regra. Ver o cabeçalho de `../orcamento/servicos.ts`.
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
} from '../orcamento/servicos.ts'
import {
  apagarPlano,
  type BlocoResolvido,
  blocoNoDto,
  colunasDoCabecalho,
  gravarPlano,
  planoDe,
  resolverBloco,
} from '../pagamento/documento.ts'
import {
  ambientesDe,
  itensDe,
  type LinhaDaGrade,
  type LinhaDeAmbiente,
  type LinhaDeItem,
  type LinhaDoDocumento,
  listar,
  orcamentoParaConverter,
  pedidoDoOrcamento,
  porId,
  recorteDaListagem,
  situacaoDe,
} from './consulta.ts'
import { type AcaoDoCiclo, exigirTransicao } from './estado.ts'
import { listarTrilha, paraDtoDaTrilha, recorteDaTrilha, trocarIndicacao } from './indicacao.ts'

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
   * O grupo de produto da linha, por ID — é por ele que a linha entra numa linha
   * de `groupDiscounts`. `productGroup` é NOME congelado, e nome nunca foi chave.
   */
  productGroupId?: string | null
  pieceType?: string | null
}

type CorpoDeTransferencia = { professionalId?: string | null; note?: string | null }

type CorpoDeEscrita = {
  type?: 'sale' | 'demo' | null
  demoDueDate?: string | null
  series?: string | null
  issuedAt?: string | null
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
  /** A condição de pagamento. Só o id viaja — o plano é do SERVIDOR. */
  paymentTermId?: string | null
  environments?: AmbienteDoCorpo[]
  items?: ItemDoCorpo[]
  /**
   * A aba Serviços. **OPCIONAL, e ausente é VAZIO — nunca "preserva"**, pela
   * mesma razão do orçamento: o `PUT` substitui o documento inteiro.
   */
  serviceItems?: ServicoDoCorpo[]
}

/** O documento já validado e com tudo que o servidor decidiu, pronto para gravar. */
type Documento = {
  tipo: 'sale' | 'demo'
  demoDueDate: string | null
  series: string | null
  issuedAt: string | null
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
  itens: Array<{ bruto: ItemDoCorpo; totalCents: bigint }>
  servicos: ServicoParaGravar[]
  /** As linhas de `groupDiscounts` com os valores do servidor. Vazia fora do modo `group`. */
  grupos: GrupoParaGravar[]
}

export function rotasDeVendas(): Record<string, RouteHandlerMethod> {
  return {
    ListOrders: async (req, reply) => {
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

    GetOrder: async (req, reply) => {
      const { id } = req.params as { id: string }
      // Sem empresa ativa NÃO existe documento visível — e este caminho não
      // declara 409 no contrato. Ver o cabeçalho do arquivo.
      if (req.db === undefined) throw naoEncontrado('Pedido não encontrado.')
      return reply.send(await documentoInteiro(req.db, id))
    },

    CreateOrder: async (req, reply) => {
      // A borda já garantiu empresa ativa: escrita sem empresa para nela, com
      // 409, antes de o handler existir.
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const documento = await conferir(cliente, req.body as CorpoDeEscrita)
      const bloco = await resolverBloco(
        cliente,
        (req.body as CorpoDeEscrita).paymentTermId,
        documento.totalCents,
        documento.issuedAt ?? hoje(),
      )
      // Corpo válido; falta saber se ele pede EXCEÇÃO — desconto acima do teto,
      // valor diferente do de tabela. Recusa com 403 aqui, antes do INSERT.
      const excecoes = await conferirEspeciais(cliente, req.poder, comoVenda(documento))

      // Pedido lançado DIRETO: `quote_id` nulo, que o contrato prevê como caso
      // real ("o legado permite"). Quem tem origem nasce em `CreateOrderFromQuote`.
      const id = await gravarCabecalho(cliente, empresa, documento, null, bloco)
      await gravarCorpo(cliente, empresa, id, documento)
      await gravarPlano(cliente, 'order', empresa, id, bloco)
      auditarOverrides(req, id, excecoes)
      return reply.code(201).send(await documentoInteiro(cliente, id))
    },

    UpdateOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }

      // A ordem importa: existe? o estado deixa? só então o corpo. Um corpo
      // inválido para um documento encerrado tem de sair 409, não 400 — o
      // documento não aceita alteração nenhuma, boa ou ruim.
      const antes = await exigirEstadoPara(cliente, id, 'edit')
      const documento = await conferir(cliente, req.body as CorpoDeEscrita)
      const bloco = await resolverBloco(
        cliente,
        (req.body as CorpoDeEscrita).paymentTermId,
        documento.totalCents,
        documento.issuedAt ?? hoje(),
      )
      const excecoes = await conferirEspeciais(cliente, req.poder, comoVenda(documento))

      // **O TIPO não muda por `PUT`.** Venda e demonstração movimentam estoque
      // de formas diferentes; trocar a letra depois do movimento deixaria saldo
      // sem documento que o explique. É 409 e não 400: o corpo está bem
      // formado, o que não cabe é a operação neste documento.
      if (documento.tipo !== antes.type) {
        throw conflito('O tipo do pedido não muda depois de criado.', TIPO.transicaoInvalida)
      }

      // PUT substitui o documento INTEIRO. **`quote_id` fica fora do UPDATE de
      // propósito** — é o único campo do cabeçalho que a escrita não alcança, e
      // o contrato diz por quê: a origem se estabelece na conversão e não se
      // reescreve.
      await cliente.query(
        `UPDATE orders SET series = $2, issued_at = $3, closed_at = $4,
                           customer_id = $5, customer_name = $6, project_name = $7,
                           work_id = $8, folder_number = $9, salesperson_id = $10,
                           professional_id = $11, discount_mode = $12, discount_percent = $13,
                           total_cents = $14, type = $15, demo_due_date = $16,
                           payment_term_id = $17, policy_min_total_to_install_cents = $18,
                           policy_min_installment_cents = $19, policy_max_installments = $20,
                           updated_at = now()
          WHERE id = $1`,
        [id, ...valoresDoCabecalho(empresa, documento).slice(1), ...colunasDoCabecalho(bloco)],
      )
      // Apagar e regravar, e não casar linha a linha: o contrato diz que o PUT
      // substitui itens e ambientes junto, e casamento parcial ressuscitaria a
      // linha que o operador apagou na tela.
      await cliente.query('DELETE FROM order_items WHERE order_id = $1', [id])
      // O carimbo do desconto por grupo some junto: ele é DERIVADO das linhas, e
      // preservá-lo entre dois `PUT` deixaria o rodapé somando grupos que o
      // documento não tem mais.
      await apagarGrupos(cliente, 'order', id)
      // A aba Serviços some ANTES dos ambientes: a FK do ambiente é
      // `ON DELETE SET NULL`, e a outra ordem desligaria em silêncio o vínculo
      // de linhas que estão prestes a sumir de qualquer jeito.
      await apagarServicos(cliente, 'order', id)
      await cliente.query('DELETE FROM order_environments WHERE order_id = $1', [id])
      await apagarPlano(cliente, 'order', id)
      await gravarCorpo(cliente, empresa, id, documento)
      await gravarPlano(cliente, 'order', empresa, id, bloco)
      auditarOverrides(req, id, excecoes)
      return reply.send(await documentoInteiro(cliente, id))
    },

    /**
     * Cancelar, agora COM MOTIVO — e o corpo é opcional.
     *
     * O legado grava `Mod_codigo` junto de `ven_situacao='C'`, e sem ele os
     * 3.354 cancelamentos de lá são um número sem explicação. Aqui o motivo é
     * item de lista de apoio; a nota, o caso. **Exigir o corpo quebraria quem já
     * cancela sem ele**, e o contrato o declara `required: false` por isso.
     */
    CancelOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      // Cancelar duas vezes é 409, e não 200 silencioso: o segundo pedido
      // significa que quem chamou não sabia do primeiro. Quem responde é a
      // matriz — a mesma que recusa cancelar pedido CONCLUÍDO.
      const motivo = await conferirMotivo(cliente, req.body as CorpoDeCancelamento | null)
      await exigirEstadoPara(cliente, id, 'cancel')
      await cliente.query(
        `UPDATE orders SET status = 'cancelled', cancelled_at = now(),
                           cancel_reason_id = $2, cancel_note = $3, updated_at = now()
          WHERE id = $1`,
        [id, motivo.reasonId, motivo.note],
      )
      // Mesmo motivo do cancelamento de orçamento: `POST` derivaria `create`.
      auditar(req, { acao: 'cancel' })
      return reply.send(await documentoInteiro(cliente, id))
    },

    /**
     * A CONCLUSÃO — a opção "Conclusão do Pedido de Venda" do menu do legado.
     *
     * Carimba `closed_at` só quando ela está nula: a data que o operador digitou
     * na tela é dele, e sobrescrevê-la aqui apagaria a informação que ele deu
     * para trocá-la pela data em que alguém clicou no botão.
     */
    ConcludeOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      const situacao = await exigirEstadoPara(cliente, id, 'conclude')
      // A pré-condição FÍSICA que existe: a peça emprestada tem de ter voltado.
      // É a mesma regra do `FrmFecha_projeto` ("entregas fechadas"), aplicada
      // onde este servidor tem como conferi-la — entrega de venda não existe
      // aqui, demonstração sim. URN própria porque a saída é acionável:
      // registrar o retorno e concluir de novo.
      if (situacao.type === 'demo' && situacao.demo_returned_at === null) {
        throw conflito(
          'A peça da demonstração ainda não voltou. Registre o retorno antes de concluir.',
          TIPO.demonstracaoEmAberto,
        )
      }
      await cliente.query(
        `UPDATE orders SET status = 'concluded',
                           closed_at = COALESCE(closed_at, current_date),
                           updated_at = now()
          WHERE id = $1`,
        [id],
      )
      auditar(req, { acao: 'conclude' })
      return reply.send(await documentoInteiro(cliente, id))
    },

    /**
     * O RETORNO da demonstração — a segunda ponta do empréstimo.
     *
     * Não mexe no estado do documento de propósito: demonstração que voltou pode
     * virar venda, e concluir é decisão de quem vendeu, não consequência de a
     * peça ter voltado.
     */
    ReturnDemoOrder: async (req, reply) => {
      const cliente = req.db as PoolClient
      const { id } = req.params as { id: string }

      const situacao = await exigirEstadoPara(cliente, id, 'demo-return')
      if (situacao.type !== 'demo') {
        throw conflito('Este pedido não é de demonstração.', TIPO.transicaoInvalida)
      }
      if (situacao.demo_returned_at !== null) {
        throw conflito('Esta demonstração já voltou.', TIPO.transicaoInvalida)
      }
      await cliente.query(
        'UPDATE orders SET demo_returned_at = now(), updated_at = now() WHERE id = $1',
        [id],
      )
      auditar(req, { acao: 'return' })
      return reply.send(await documentoInteiro(cliente, id))
    },

    /**
     * A TRANSFERÊNCIA entre profissionais, com trilha.
     *
     * A troca é operação própria e não campo do `PUT` porque ela tem DATA, e a
     * comissão pergunta por ela. Ver `indicacao.ts`.
     */
    TransferOrderProfessional: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeTransferencia
      const novo = corpo.professionalId ?? null

      await exigirEstadoPara(cliente, id, 'transfer')

      const erros: ErroDeCampo[] = []
      await conferirProfissional(cliente, novo, erros)
      if ((corpo.note?.length ?? 0) > 200) {
        erros.push({ path: 'note', message: 'A observação tem no máximo 200 caracteres.' })
      }
      if (erros.length > 0) throw camposInvalidos(erros)

      const { rows } = await cliente.query<{ professional_id: string | null }>(
        'SELECT professional_id FROM orders WHERE id = $1',
        [id],
      )
      const anterior = rows[0]?.professional_id ?? null
      // Transferir para quem já está lá é vigência de duração zero: ruído na
      // trilha, com data e autor, dizendo que nada mudou.
      if (anterior === novo) {
        throw conflito('Este já é o profissional do pedido.', TIPO.transicaoInvalida)
      }

      await trocarIndicacao(cliente, empresa, id, {
        professionalId: novo,
        note: corpo.note ?? null,
        porEmpregado: req.session.employeeId ?? null,
        anterior,
      })
      await cliente.query(
        'UPDATE orders SET professional_id = $2, updated_at = now() WHERE id = $1',
        [id, novo],
      )
      auditar(req, { acao: 'transfer' })
      return reply.send(await documentoInteiro(cliente, id))
    },

    ListOrderProfessionalHistory: async (req, reply) => {
      const { id } = req.params as { id: string }
      const pedido = req.query as PedidoDeLista
      // **O RECORTE vem antes do 404**, e a ordem é a mesma de `ListOrders`:
      // `sortBy` fora da whitelist é 400 mesmo para documento que não existe.
      // Ao contrário, o mesmo pedido errado responderia 400 num id e 404 no
      // outro — e a tela concluiria que a ordenação existe.
      //
      // A mais recente primeiro quando o cliente não escolhe: é assim que o
      // contrato promete a trilha, e é como ela se lê.
      const recorte = recorteDaTrilha({ ...pedido, sortDesc: pedido.sortDesc ?? true })
      // **Documento que não existe devolve trilha VAZIA, e não 404** — é a mesma
      // leitura de `/api/partners/{id}/contacts`, o sub-recurso vizinho. A
      // listagem responde `{rows:[],total:0}` para pedido inexistente, de outra
      // empresa ou sem empresa ativa, pelos três motivos que dão o mesmo
      // resultado: sob a política, o documento do vizinho não existe deste lado,
      // e "sem vigência registrada" é a resposta certa para um pedido que nunca
      // trocou de profissional. Distinguir os três exigiria uma consulta a mais
      // para dizer ao cliente algo que ele não pode usar.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })
      const { linhas, total } = await listarTrilha(req.db, id, recorte)
      return reply.send({ rows: linhas.map(paraDtoDaTrilha), total })
    },

    /**
     * Converter é COPIAR, e o contrato diz por quê: no legado a conversão era
     * trocar `Ven_Tipo` no mesmo registro, o que APAGA o orçamento. Aqui são dois
     * agregados — o orçamento fica intacto e rastreável por `quoteId`.
     *
     * **O preço é o CONGELADO no momento da conversão**: cada linha vem como
     * estava no orçamento, e nada é recalculado a partir do catálogo de hoje. O
     * total também é copiado, e não recalculado — recalcular faria o pedido sair
     * diferente do que o cliente aprovou se o teto de desconto tivesse mudado
     * entre uma coisa e outra.
     */
    CreateOrderFromQuote: async (req, reply) => {
      const cliente = req.db as PoolClient
      const empresa = req.empresaAtiva as string
      const { id: quoteId } = req.params as { id: string }

      const orcamento = await orcamentoParaConverter(cliente, quoteId)
      if (orcamento === undefined) throw naoEncontrado('Orçamento não encontrado.')
      if (orcamento.cabecalho.status === 'cancelled') {
        throw conflito('Orçamento cancelado não vira pedido.', TIPO.generico)
      }
      // Conferido ANTES de gravar, para a resposta ser 409 com frase em vez do
      // 500 da violação de índice. O índice único parcial da `0016` continua
      // sendo o que segura dois cliques simultâneos — conferência sem unicidade
      // é corrida de dois passos.
      if ((await pedidoDoOrcamento(cliente, quoteId)) !== undefined) {
        throw conflito('Este orçamento já foi convertido em pedido.', TIPO.pedidoJaConvertido)
      }

      // **A conversão NÃO confere permissão especial de novo, e é decisão.** O
      // corpo aqui não vem do cliente: vem do orçamento, que já passou pela
      // conferência quando foi gravado — se ele tem 30% de desconto, alguém com
      // `venda:desconto-acima-do-teto` autorizou aquilo, e o registro está no
      // `audit_log`. Reexigir a permissão de quem CONVERTE faria a autorização
      // valer para o documento e não valer para a consequência dele: o vendedor
      // veria o orçamento aprovado pelo gerente e não conseguiria fechá-lo.
      const { cabecalho, ambientes, itens } = orcamento
      const { rows } = await cliente.query<{ id: string }>(
        // O bloco de PAGAMENTO é COPIADO, não recalculado — e a escolha merece a
        // nota, porque a alternativa é plausível.
        //
        // Recalcular contra a emissão do pedido (hoje) manteria a fórmula do
        // contrato (`dueDate` = emissão + `daysAfterIssue`) e adiaria todo
        // vencimento já combinado com o cliente — um 30/60/90 fechado em agosto
        // viraria outro conjunto de datas por causa de um clique de conversão. E
        // recalcular exige que a condição ainda esteja ATIVA: desativar uma
        // condição passaria a bloquear a conversão de orçamentos antigos, que é
        // um efeito que ninguém pediu.
        //
        // Copiar é o que a conversão já faz com itens, ambientes e total. O plano
        // é CARIMBO: ele não é derivado da condição na leitura, e por isso não
        // precisa dela na cópia.
        `INSERT INTO orders (tenant_id, quote_id, series, issued_at, closed_at,
                             customer_id, customer_name, project_name, work_id, folder_number,
                             salesperson_id, professional_id,
                             discount_mode, discount_percent, total_cents,
                             payment_term_id, policy_min_total_to_install_cents,
                             policy_min_installment_cents, policy_max_installments)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         RETURNING id`,
        [
          empresa,
          quoteId,
          cabecalho.series,
          // A emissão do PEDIDO é hoje, não a do orçamento: são dois documentos,
          // e datar o pedido com a data do orçamento faria um pedido nascer
          // vencido de dias na primeira conversão de um orçamento antigo.
          hoje(),
          cabecalho.closed_at,
          cabecalho.customer_id,
          cabecalho.customer_name,
          cabecalho.project_name,
          // A OBRA viaja na conversão: o pedido é da mesma obra que o orçamento
          // aprovado, e perder o elo aqui faria o documento nascer sem a
          // informação que o cliente já tinha dado.
          cabecalho.work_id,
          cabecalho.folder_number,
          cabecalho.salesperson_id,
          cabecalho.professional_id,
          cabecalho.discount_mode,
          cabecalho.discount_percent,
          cabecalho.total_cents,
          cabecalho.payment_term_id,
          cabecalho.policy_min_total_to_install_cents,
          cabecalho.policy_min_installment_cents,
          cabecalho.policy_max_installments,
        ],
      )
      const id = rows[0]?.id as string

      // As parcelas viajam com o resto do documento. `INSERT ... SELECT` e não um
      // laço: é uma escrita só, e o RLS recorta os dois lados dentro da mesma
      // transação — o `SELECT` não enxerga orçamento de outra empresa, então não
      // há como copiar plano alheio nem por engano.
      await cliente.query(
        `INSERT INTO order_installments (tenant_id, order_id, number, due_date, amount_cents)
         SELECT $1, $2, number, due_date, amount_cents
           FROM quote_installments WHERE quote_id = $3`,
        [empresa, id, quoteId],
      )

      // Ambientes antes dos itens, como na gravação normal: o item aponta para o
      // ambiente do mesmo documento, e a ordem inversa faria a FK falhar.
      for (const ambiente of ambientes) {
        await cliente.query(
          `INSERT INTO order_environments (tenant_id, order_id, code, name, sort_order)
           VALUES ($1,$2,$3,$4,$5)`,
          [empresa, id, ambiente.code, ambiente.name, ambiente.sort_order],
        )
      }
      for (const item of itens) {
        await cliente.query(
          `INSERT INTO order_items (tenant_id, order_id, line_number, environment_code, variant_id,
                                    description, finish, size, quantity, unit,
                                    unit_price_cents, discount_percent,
                                    supplier_id, supplier_name, supplier_code, supplier_description,
                                    product_group, product_group_id, piece_type, total_cents)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
          [
            empresa,
            id,
            item.line_number,
            item.environment_code,
            item.variant_id,
            item.description,
            item.finish,
            item.size,
            item.quantity,
            item.unit,
            item.unit_price_cents,
            item.discount_percent,
            item.supplier_id,
            item.supplier_name,
            item.supplier_code,
            item.supplier_description,
            item.product_group,
            item.product_group_id,
            item.piece_type,
            item.total_cents,
          ],
        )
      }

      // A aba SERVIÇOS viaja junto, e o `INSERT ... SELECT` é o mesmo padrão das
      // parcelas: uma escrita só, com o RLS recortando os dois lados dentro da
      // mesma transação — o `SELECT` não enxerga orçamento de outra empresa,
      // então não há como copiar linha alheia nem por engano.
      //
      // **`electrician_percent` e `electrician_amount_cents` são COPIADOS, não
      // reresolvidos**, pelo mesmo motivo do preço e do total: converter é
      // congelar o que o cliente aprovou. Reresolver a herança contra o cadastro
      // de hoje faria o instalador receber outro valor porque alguém mexeu no
      // percentual do serviço entre o orçamento e a conversão.
      //
      // Depois dos ambientes, porque a linha aponta para o ambiente do documento
      // — e os códigos são os MESMOS do orçamento, já copiados acima.
      await cliente.query(
        `INSERT INTO order_service_items
           (tenant_id, order_id, line_number, environment_code, service_id, description,
            quantity, unit, unit_price_cents, discount_percent,
            electrician_percent, electrician_amount_cents, total_cents)
         SELECT $1, $2, line_number, environment_code, service_id, description,
                quantity, unit, unit_price_cents, discount_percent,
                electrician_percent, electrician_amount_cents, total_cents
           FROM quote_service_items WHERE quote_id = $3`,
        [empresa, id, quoteId],
      )
      // O DESCONTO POR GRUPO viaja igual, e COPIADO: os valores são os que a
      // emissão do orçamento carimbou. Recalcular contra as linhas do pedido
      // daria o mesmo número hoje e outro no dia em que o teto mudasse — e o
      // pedido sairia diferente do que o cliente aprovou por causa de um clique
      // de conversão.
      await copiarGrupos(cliente, 'quote', 'order', quoteId, id)
      // `convert` e não `create`, e o orçamento de origem no rastro: a pergunta
      // que este log responde é "de onde veio este pedido", e ela não tem
      // resposta se o registro disser só que um pedido nasceu. `quoteId` é
      // identificador, não conteúdo — é o que pode entrar num log append-only.
      auditar(req, { acao: 'convert', linhaId: id, detalhe: { quoteId } })
      return reply.code(201).send(await documentoInteiro(cliente, id))
    },
  }
}

/**
 * O documento validado, na forma que `../orcamento/especiais.ts` confere.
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
    // O teto vale nos TRÊS lugares onde o desconto pode estar — ver
    // `../orcamento/especiais.ts`.
    groupDiscounts: documento.grupos,
  }
}

// --- leitura ------------------------------------------------------------------

async function documentoInteiro(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const cabecalho = await porId(cliente, id)
  if (cabecalho === undefined) throw naoEncontrado('Pedido não encontrado.')
  const [ambientes, itens, servicos, grupos, plano] = await Promise.all([
    ambientesDe(cliente, id),
    itensDe(cliente, id),
    servicosDe(cliente, 'order', id),
    gruposDe(cliente, 'order', id),
    planoDe(cliente, 'order', id),
  ])
  return {
    ...paraDtoDoDocumento(cabecalho, ambientes, itens, servicos, grupos),
    ...blocoNoDto(cabecalho, plano),
  }
}

/**
 * Existe nesta empresa, e a matriz deixa fazer isto com ele. **404 antes de
 * 409**, nesta ordem: documento de outra empresa não é conflito, é ausência — e
 * responder 409 diria que ele existe.
 *
 * Devolve a situação para quem precisa de mais que o estado (a conclusão olha o
 * tipo e a devolução), evitando uma segunda leitura do mesmo documento na mesma
 * transação.
 */
async function exigirEstadoPara(
  cliente: PoolClient,
  id: string,
  acao: AcaoDoCiclo,
): Promise<{ status: string; type: string; demo_returned_at: Date | null }> {
  const situacao = await situacaoDe(cliente, id)
  if (situacao === undefined) throw naoEncontrado('Pedido não encontrado.')
  exigirTransicao(situacao.status, acao)
  return situacao
}

// --- validação ----------------------------------------------------------------

/**
 * O corpo inteiro, conferido de uma vez.
 *
 * **Todos os problemas do corpo saem juntos em `fields[]`**, e não um por
 * requisição: a grade tem dezenas de linhas, e devolver o primeiro erro faria o
 * operador corrigir e reenviar dez vezes para descobrir dez problemas. O `path` é
 * o caminho no CORPO (`items.3.quantity`), que é o que a tela sabe achar.
 */
async function conferir(cliente: PoolClient, corpo: CorpoDeEscrita): Promise<Documento> {
  const erros: ErroDeCampo[] = []
  // Ausente é `sale`, que é o que todo pedido de hoje é. O contrato declara o
  // campo nulável por isso — e não porque exista um terceiro tipo.
  const tipo: 'sale' | 'demo' = corpo.type === 'demo' ? 'demo' : 'sale'
  const prazo = corpo.demoDueDate ?? null

  // As duas metades da mesma regra, e as duas recusam em voz alta. Sem prazo,
  // "emprestado" e "perdido" são a mesma linha; com prazo numa venda, a coluna
  // passa a significar algo que só metade das linhas honra.
  if (tipo === 'demo' && prazo === null) {
    erros.push({ path: 'demoDueDate', message: 'Demonstração precisa de prazo de retorno.' })
  }
  if (tipo === 'sale' && prazo !== null) {
    erros.push({ path: 'demoDueDate', message: 'Prazo de retorno só existe em demonstração.' })
  }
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
  // para autorizar (`../orcamento/especiais.ts`). O que sobra nesta função é o
  // absurdo — desconto negativo ou acima de 100% —, que papel nenhum autoriza.
  if (descontoGeral < 0n || descontoGeral > DESCONTO_TOTAL) {
    erros.push({ path: 'discountPercent', message: 'Desconto vai de 0 a 100%.' })
  }

  const ambientes = conferirAmbientes(corpo.environments ?? [], erros)
  const codigos = new Set(ambientes.map((a) => a.code))
  const itens = conferirItens(corpo.items ?? [], modo, codigos, erros)
  const servicos = conferirServicos(corpo.serviceItems ?? [], modo, codigos, erros)
  const grupos = await conferirGrupos(cliente, corpo.groupDiscounts ?? [], modo, erros)

  const doCadastro = await percentuaisDoCadastro(cliente, servicos.brutos, erros)
  const nomeDoCliente = await conferirCliente(cliente, corpo.customerId, erros)
  await conferirObra(cliente, corpo.workId ?? null, corpo.customerId, erros, 'pedido')
  await conferirConsultor(cliente, corpo.salespersonId ?? null, erros)
  await conferirProfissional(cliente, corpo.professionalId ?? null, erros)

  if (erros.length > 0) throw camposInvalidos(erros)

  // As duas coleções na MESMA conta — ver `calcularTotais` e o cabeçalho de
  // `../orcamento/servicos.ts`: no modo `general` o desconto incide uma vez sobre
  // a soma, e somar dois blocos arredondados daria um total que não fecha.
  const totais = calcularTotais(
    [...itens.paraCalculo, ...servicos.paraCalculo],
    modo,
    descontoGeral,
    grupos.paraCalculo,
  )
  const totaisDeServico = totais.itensCents.slice(itens.paraCalculo.length)
  return {
    tipo,
    demoDueDate: prazo,
    series: corpo.series ?? null,
    // Sem `expiresAt`: pedido não vence. É a única diferença de cabeçalho em
    // relação ao orçamento, e o contrato a faz — `OrderWriteRequest` não tem o
    // campo.
    issuedAt: corpo.issuedAt ?? hoje(),
    closedAt: corpo.closedAt ?? null,
    customerId: corpo.customerId as string,
    customerName: nomeDoCliente as string,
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
      erros.push({ path: `environments.${i}.code`, message: 'Este ambiente já está no documento.' })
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
        message: 'Este ambiente não está na lista de ambientes do pedido.',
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
 * vínculo aqui não serve — seria o pedido da empresa A para o cliente que só a B
 * atende. Devolve o nome, que é o que o documento CONGELA.
 */
async function conferirCliente(
  cliente: PoolClient,
  id: string | undefined,
  erros: ErroDeCampo[],
): Promise<string | null> {
  if (!id) {
    erros.push({ path: 'customerId', message: 'Escolha o cliente do pedido.' })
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
    doc.tipo,
    doc.demoDueDate,
  ]
}

/**
 * O cabeçalho, com a origem passada à parte.
 *
 * `quoteId` não sai do `Documento` porque não sai do CORPO: é o servidor que o
 * decide, e só na conversão. O número vem do `DEFAULT nextval(...)` — nunca de
 * `MAX(number)+1`, que é como o legado dava o mesmo número a dois operadores.
 */
async function gravarCabecalho(
  cliente: PoolClient,
  empresa: string,
  doc: Documento,
  quoteId: string | null,
  bloco: BlocoResolvido,
): Promise<string> {
  const valores = valoresDoCabecalho(empresa, doc)
  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO orders (tenant_id, series, issued_at, closed_at,
                         customer_id, customer_name, project_name, work_id, folder_number,
                         salesperson_id, professional_id,
                         discount_mode, discount_percent, total_cents, type, demo_due_date,
                         quote_id,
                         payment_term_id, policy_min_total_to_install_cents,
                         policy_min_installment_cents, policy_max_installments)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
     RETURNING id`,
    [...valores, quoteId, ...colunasDoCabecalho(bloco)],
  )
  return rows[0]?.id as string
}

/**
 * Ambientes primeiro, itens depois — e a ordem é a FK, não estética: o item
 * aponta para o ambiente do mesmo documento, e gravar ao contrário faria a
 * primeira linha com ambiente falhar.
 */
async function gravarCorpo(
  cliente: PoolClient,
  empresa: string,
  orderId: string,
  doc: Documento,
): Promise<void> {
  for (const ambiente of doc.ambientes) {
    await cliente.query(
      `INSERT INTO order_environments (tenant_id, order_id, code, name, sort_order)
       VALUES ($1,$2,$3,$4,$5)`,
      [empresa, orderId, ambiente.code, ambiente.name, ambiente.order],
    )
  }
  for (const { bruto, totalCents } of doc.itens) {
    await cliente.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, environment_code, variant_id,
                                description, finish, size, quantity, unit,
                                unit_price_cents, discount_percent,
                                supplier_id, supplier_name, supplier_code, supplier_description,
                                product_group, product_group_id, piece_type, total_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        empresa,
        orderId,
        bruto.lineNumber,
        bruto.environmentCode ?? null,
        bruto.variantId ?? null,
        bruto.description,
        bruto.finish ?? null,
        bruto.size ?? null,
        bruto.quantity,
        bruto.unit ?? null,
        bruto.unitPriceCents ?? 0,
        bruto.discountPercent ?? 0,
        bruto.supplierId ?? null,
        bruto.supplierName ?? null,
        bruto.supplierCode ?? null,
        bruto.supplierDescription ?? null,
        bruto.productGroup ?? null,
        bruto.productGroupId ?? null,
        bruto.pieceType ?? null,
        totalCents.toString(),
      ],
    )
  }
  // A aba Serviços por ÚLTIMO: a linha aponta para o ambiente deste documento.
  await gravarServicos(cliente, 'order', empresa, orderId, doc.servicos)
  await gravarGrupos(cliente, 'order', empresa, orderId, doc.grupos)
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
    type: linha.type,
    demoDueDate: linha.demo_due_date,
    demoReturnedAt: linha.demo_returned_at,
    totalCents: Number(linha.total_cents),
    // `null` no pedido lançado direto — caso real, não dado faltando.
    quoteId: linha.quote_id,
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
    // Resolvido pelo servidor, como o contrato pede: a tela mostra "veio do
    // orçamento 1234" sem uma segunda consulta.
    quoteNumber: cabecalho.quote_number,
    folderNumber: cabecalho.folder_number,
    closedAt: cabecalho.closed_at,
    cancelledAt: cabecalho.cancelled_at,
    cancelReasonId: cabecalho.cancel_reason_id,
    // Resolvido na LEITURA, e não congelado na gravação: é o nome de HOJE da
    // lista de apoio, a mesma leitura que `salespersonName` faz.
    cancelReasonName: cabecalho.cancel_reason_name,
    cancelNote: cabecalho.cancel_note,
    salespersonId: cabecalho.salesperson_id,
    salespersonName: cabecalho.salesperson_name,
    professionalId: cabecalho.professional_id,
    professionalName: cabecalho.professional_name,
    discountMode: cabecalho.discount_mode,
    discountPercent: cabecalho.discount_percent,
    // A aba Serviços, obrigatória no detalhe: vem sempre, vazia quando o
    // documento não tem linha nenhuma. Era `[]` fixo até a issue #101 fechar.
    serviceItems: servicos.map(paraDtoDeServico),
    // **Vazia quando o modo não é `group`, e nunca ausente** — o contrato diz,
    // com essas palavras, que ausente e vazia leem igual na tela e diferente na
    // conta.
    groupDiscounts: grupos.map(paraDtoDeGrupo),
    environments: ambientes.map((a) => ({ code: a.code, name: a.name, order: a.sort_order })),
    items: itens.map((item) => ({
      lineNumber: item.line_number,
      environmentCode: item.environment_code,
      variantId: item.variant_id,
      description: item.description,
      finish: item.finish,
      size: item.size,
      // `numeric` chega em string; aqui o contrato quer número.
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
      // O progresso físico (G4). `numeric` chega em string; o contrato quer
      // número, como em `quantity`.
      quantityReleased: Number(item.quantity_released),
      quantityPicked: Number(item.quantity_picked),
      quantityDelivered: Number(item.quantity_delivered),
      scheduledDeliveryAt: item.scheduled_delivery_at,
    })),
  }
}
