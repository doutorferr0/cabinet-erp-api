/**
 * O PONTO ÚNICO onde uma escrita de domínio vira linha em `audit_log`.
 *
 * `audit_log` nasceu na migração `0001` com o pacote de isolamento inteiro e
 * ficou vazia por cinco semanas (achado 1 da issue #95: 0 linhas depois de ~40
 * escritas persistidas). Auditoria é a dívida que encarece com o TEMPO de
 * espera, não com o tamanho — o que não foi gravado não se reconstrói depois.
 *
 * ## Por que aqui, e não um `INSERT` em cada handler
 *
 * O contrato tem 45 caminhos de mutação de domínio. Rastro escrito à mão em 45
 * lugares é rastro que falta em alguns deles, e a falta é INVISÍVEL: o handler
 * responde 201, o cliente vê o registro criado, e só quem for procurar quem fez
 * o quê descobre — meses depois, quando o log já não pode ser refeito. Aqui a
 * pergunta se inverte: toda mutação de domínio que COMMITA grava, e o handler só
 * é chamado a falar quando sabe algo que o caminho não diz.
 *
 * ## Por que DENTRO da transação do request
 *
 * `gravarRastros` roda no `onSend` da borda, no mesmo `PoolClient`, antes do
 * COMMIT. As duas alternativas erram em direções opostas:
 *
 *   - **conexão à parte**: mutação que der ROLLBACK deixa rastro FANTASMA — o log
 *     diz que o pedido foi cancelado e o pedido está lá, aberto.
 *   - **depois do COMMIT**: queda entre os dois perde o rastro, e a perda é
 *     silenciosa exatamente no minuto em que o sistema estava com problema.
 *
 * Dentro da transação as duas coisas são a mesma escrita: ou vão juntas, ou não
 * vai nenhuma. E é isso que faz `gravarRastros` poder DERRUBAR o pedido: rastro
 * que não entrou desfaz a mutação, com 500, em vez de deixá-la passar calada.
 * Auditoria que pode ser pulada quando dá erro não é auditoria — é registro de
 * dias bons.
 *
 * ## O que NÃO vai no `payload`
 *
 * O corpo do pedido não vai. `audit_log` recebeu `GRANT SELECT, INSERT` e mais
 * nada (`0002`): é append-only por privilégio, não por convenção, e por isso
 * **nada escrito aqui pode ser corrigido ou apagado depois** — nem pela
 * aplicação, nem por credencial de runtime vazada. Essa é a virtude da tabela e
 * é também o que a torna o pior lugar possível para dado pessoal: um CPF que
 * entrasse no `payload` ficaria fora do alcance de qualquer pedido de exclusão.
 * O `payload` carrega só o que descreve a OPERAÇÃO — operação, método, caminho,
 * status —, e o handler pode acrescentar identificadores, nunca conteúdo.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify'
import fp from 'fastify-plugin'
import type { PoolClient } from 'pg'
import { entidadeDoCaminho } from './entidades.ts'
import './tipos.ts'

/**
 * O que o handler tem a acrescentar sobre a escrita que acabou de fazer.
 *
 * Todo campo é opcional porque todo campo tem um padrão derivado do caminho e do
 * método. `auditar(req, {})` é uma declaração válida: quer dizer "há uma escrita
 * aqui, o padrão descreve bem".
 */
export type Rastro = {
  /** A tabela mexida, quando não é a que `ENTIDADES` associa ao caminho. */
  tabela?: string
  /**
   * A linha mexida. `undefined` = deduzir; `null` = declarar que não há uma linha
   * só (escrita em lote), e isso é diferente de esquecer.
   */
  linhaId?: string | null
  /** O verbo, quando `create`/`update`/`delete` não descreve o que houve. */
  acao?: string
  /** Identificadores que ajudam a reconstituir o quê. NUNCA conteúdo de campo. */
  detalhe?: Record<string, unknown>
}

/** Métodos que só leem. Não geram rastro — quem tem vínculo lê, e ler não muda nada. */
const SO_LEITURA = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * O verbo padrão, tirado do método. `varchar(20)` na coluna, e o vocabulário
 * derivado cabe folgado; verbo de domínio (`cancel`, `convert`) vem do handler.
 */
const ACAO_PADRAO: Record<string, string> = {
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
}

/**
 * Declara uma escrita. NÃO toca no banco.
 *
 * Chamar isto de dentro de um handler é registrar intenção numa lista do
 * request; o `INSERT` acontece uma vez só, no fim, neste arquivo. É o que
 * mantém `src/modules/` sem SQL de auditoria — e o teste de arquitetura cobra.
 *
 * Chamar duas vezes grava duas linhas: é o caso da escrita que mexe em dois
 * cadastros de uma vez. Não chamar nenhuma vez grava UMA linha, toda derivada —
 * o padrão é o que garante que handler novo nasça auditado.
 */
export function auditar(req: FastifyRequest, rastro: Rastro = {}): void {
  const lista = req.rastros ?? []
  lista.push(rastro)
  req.rastros = lista
}

/**
 * Escreve os rastros do request. O ÚNICO `INSERT INTO audit_log` do código.
 *
 * Devolve quantas linhas gravou — 0 quando não havia o que gravar (leitura, rota
 * fora do domínio, resposta de erro). Quem chama é a borda, e só ela: o cliente
 * tem de ser o da transação do request, com a empresa já declarada, senão a
 * política de `WITH CHECK` recusa a linha — e recusar é o certo, porque rastro
 * gravado na empresa errada é pior que rastro nenhum.
 */
export async function gravarRastros(
  req: FastifyRequest,
  cliente: PoolClient,
  status: number,
): Promise<number> {
  // Só o que PERSISTIU vira rastro. A resposta de erro leva ROLLBACK junto, e
  // registrar tentativa recusada aqui encheria o log append-only de coisas que
  // não aconteceram — quem quiser tentativas tem o log de acesso, que expira.
  if (status >= 400) return 0
  // Leitura não gera rastro DERIVADO — quem tem vínculo lê, e ler não muda nada.
  // Mas leitura com rastro EXPLÍCITO grava, e a distinção é a decisão do user de
  // 2026-08-24 (ADR-014 §6.2): **imprimir não é ler.**
  //
  // No legado, `SisPermissao` tem cinco ações e `Consultar` e `Imprimir` são
  // duas delas, separadas, em 875 linhas de permissão real. Ver na tela é olhar;
  // imprimir produz o papel que sai da empresa e vai assinado para a mão do
  // cliente, e "quem imprimiu a via, e quando" é pergunta de negócio.
  //
  // A condição é sobre o rastro, não sobre o caminho: quem quiser que um GET
  // deixe rastro chama `auditar(req, ...)` no handler, como
  // `PrintQuote` faz. Nenhuma outra leitura muda de comportamento, porque
  // nenhuma outra chama.
  if (SO_LEITURA.has(req.method) && (req.rastros?.length ?? 0) === 0) return 0

  const empresa = req.empresaAtiva
  const ator = req.session?.employeeId
  // Sem empresa não há linha possível: `tenant_id` é `NOT NULL` e a política
  // compara com o GUC. Não é buraco de auditoria — a borda já barrou a escrita
  // sem empresa com 409, então não há mutação a registrar.
  if (empresa === null || empresa === undefined || ator === undefined) return 0

  const url = req.routeOptions.url ?? req.url
  const padrao = entidadeDoCaminho(url)
  const operacao = operacaoDoRequest(req)
  const linhaDaResposta = req.idDaResposta ?? ultimoParametro(req)

  const rastros = req.rastros ?? [{}]
  const valores: unknown[] = []
  const tuplas = rastros.map((rastro) => {
    const detalhe = {
      op: operacao,
      method: req.method,
      path: url,
      status,
      // A PONTE entre a tabela e o log. `audit_log` guarda o que mudou e quem
      // mudou, para sempre; o log guarda o que aconteceu em volta — a duração,
      // o erro anterior, a rota que o mesmo operador chamou antes —, e ele
      // expira na rotação. Sem esta linha as duas metades existem e não se
      // encontram: dá para achar a mutação e não dá para achar o pedido que a
      // fez, nem o contrário.
      //
      // É IDENTIFICADOR, não conteúdo de campo — o que a regra desta tabela
      // permite. Ele nasce no servidor (`observabilidade/identificador.ts`) e
      // não vem do cliente, então nada escrito por terceiro entra aqui.
      requestId: req.id,
      // A marca do improviso viaja no rastro, não só no nome da tabela: quem
      // varrer o log procurando o que ficou sem linha em `ENTIDADES` acha por
      // igualdade, sem depender de reconhecer o `?` do prefixo.
      ...(padrao.declarada ? {} : { entidadeNaoDeclarada: true }),
      ...rastro.detalhe,
    }
    const base = valores.length
    valores.push(
      empresa,
      ator,
      rastro.tabela ?? padrao.tabela,
      rastro.linhaId === undefined ? linhaDaResposta : rastro.linhaId,
      rastro.acao ?? ACAO_PADRAO[req.method] ?? req.method.toLowerCase(),
      JSON.stringify(detalhe),
    )
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`
  })

  await cliente.query(
    `INSERT INTO audit_log (tenant_id, employee_id, table_name, row_id, action, payload)
     VALUES ${tuplas.join(', ')}`,
    valores,
  )
  return tuplas.length
}

/**
 * Liga a captura do id da resposta.
 *
 * Registrado ANTES da borda em `servidor.ts`, mas a ordem não importa aqui: este
 * plugin não tem `onSend`, e quem fecha a transação é a borda.
 */
async function plugin(app: FastifyInstance): Promise<void> {
  // `null` e não `[]`: `decorateRequest` com valor de referência compartilharia o
  // MESMO array entre todos os requests, e o rastro de um pedido apareceria no
  // seguinte. O Fastify v5 recusa o valor de referência justamente por isso.
  app.decorateRequest('rastros', null)
  app.decorateRequest('idDaResposta', null)

  /**
   * De onde sai `row_id` quando o handler não o declara.
   *
   * O id da linha criada não está no caminho — `POST /api/partners` não tem
   * parâmetro nenhum —, mas está na RESPOSTA, porque o contrato manda devolver o
   * recurso criado. Ler daqui cobre os 22 caminhos de criação sem uma linha em
   * cada handler.
   *
   * `preSerialization` e não `onSend`: aqui o corpo ainda é objeto. No `onSend`
   * ele já é string, e voltar dele por `JSON.parse` seria pagar a serialização
   * duas vezes para reaver o que se tinha de graça.
   *
   * Corpo de erro não tem `id` (o `ProblemDetails` do contrato é fechado em
   * `type`/`title`/`status`/`detail`/`instance` + duas extensões declaradas),
   * então não há como um 409 emprestar id para um rastro — e o rastro de status
   * >= 400 nem chega a ser escrito.
   */
  app.addHook('preSerialization', async (req, _reply, payload) => {
    const id = (payload as { id?: unknown } | null)?.id
    if (typeof id === 'string') req.idDaResposta = id
    return payload
  })
}

/** O `operationId` do contrato, que o glue pendura no schema da rota. */
function operacaoDoRequest(req: FastifyRequest): string | null {
  const schema = req.routeOptions.schema as { operationId?: unknown } | undefined
  return typeof schema?.operationId === 'string' ? schema.operationId : null
}

/**
 * O ÚLTIMO parâmetro do caminho, que é o recurso de que a rota fala.
 *
 * `/api/partners/:partnerId/contacts/:contactId` fala do contato, não do
 * parceiro; `/api/quotes/:id/cancel` fala do orçamento. Pegar o primeiro daria o
 * pai nos sub-recursos, e o pai não é a linha que mudou.
 */
function ultimoParametro(req: FastifyRequest): string | null {
  const nomes = (req.routeOptions.url ?? '')
    .split('/')
    .filter((t) => t.startsWith(':'))
    .map((t) => t.slice(1))
  const ultimo = nomes.at(-1)
  if (ultimo === undefined) return null
  const valor = (req.params as Record<string, unknown> | undefined)?.[ultimo]
  return typeof valor === 'string' ? valor : null
}

export const auditoria = fp(plugin, { name: 'cabinet-auditoria' })
