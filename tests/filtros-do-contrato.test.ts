/**
 * `filters` E `sortBy` SÓ ONDE O CONTRATO PUBLICA — E COM A WHITELIST QUE ELE ESCREVE.
 *
 * Medido na issue #62, contra a `main` `3af4f01`: **seis das sete listagens que
 * NÃO publicam `filters` serviam o parâmetro assim mesmo** — não ignoravam,
 * executavam. `/api/partners/{partnerId}/contacts` recortava por `name` e por
 * `role`; `/api/variants/{variantId}/stock-movements` recortava por `reason`;
 * `catalog-lookups`, `crm/lost-reasons`, `crm/pipelines` e `activities` também.
 * A suíte inteira ficava verde: 542 casos e nenhum olhava para isso.
 *
 * ## Por que ninguém tinha escrito a regra errada
 *
 * `PlanoDeLista` tinha UM `campos`, entregue ao `sortBy` e ao `sqlDoFiltro`. Todo
 * recurso que quisesse ordenação validada era obrigado a passá-lo, e ao passá-lo
 * ligava o filtro de brinde. A guarda de `filtro.ts` que recusa "este recurso não
 * publica `filters`" existia e era **inalcançável** por esse caminho — só
 * `/api/employees` recusava, com uma checagem escrita à mão antes do `recortar`.
 * Remendo por recurso, não guarda.
 *
 * ## A régua deste arquivo é o CONTRATO, e ele é lido, não copiado
 *
 * Guarda que carrega a própria lista envelhece calada — é o parágrafo do
 * `CLAUDE.md` que nasceu da #58. Então aqui a lista das operações de listagem, o
 * fato de publicarem ou não `filters` e **a whitelist de cada uma** saem de
 * `contracts/openapi-v1.json`, da descrição do parâmetro. Operação nova entra na
 * cobrança sozinha; whitelist que mudar no contrato cobra o servidor no mesmo dia.
 *
 * Mesmo padrão de `papeis.test.ts` (varre o contrato e exige linha na matriz) e
 * de `cobertura-do-contrato.test.ts` (descobre as operações e exige handler).
 *
 * ## `sortBy` entrou depois, e por um defeito que passou por aqui (§6)
 *
 * Este arquivo nasceu medindo só `filters`, e a metade que faltava custou caro: a
 * `web#280` publicou `sortBy=customerName` em `/api/works` e o servidor continuou
 * respondendo 400 com a whitelist velha na mensagem. **Nada ficou vermelho** — a
 * guarda daqui lia a descrição do `filters`, que não tinha mudado. O buraco só
 * apareceu porque alguém tropeçou nele (`api#69`).
 *
 * A assimetria entre as duas metades era do CONTRATO, não deste arquivo: as treze
 * listagens publicam `sortBy` e, até a `web#286`, só duas declaravam a whitelist
 * dele. As outras onze entraram por PR no front (`web#284`), e a trava de
 * CONTAGEM deste arquivo foi o que obrigou a conferência campo a campo no MESMO
 * commit do `sync:contract` — era exatamente para isso que ela existia. Hoje §6
 * cobra as treze: quem declara serve o declarado, nem menos nem mais.
 *
 * A metade que a sonda HTTP não alcança tem arquivo próprio. Campo que o servidor
 * aceita e que NENHUMA operação publica é invisível daqui — o "nada além" de §6
 * só sabe perguntar por nomes que alguém declarou. `ordenaveis-do-contrato.test.ts`
 * lê o `MapaDeCampos` direto e compara por igualdade de conjunto; os dois medem a
 * mesma regra e falham por motivos diferentes.
 *
 * ## A guarda é guardada
 *
 * Leitura que para de casar acha zero e fica verde para sempre. Por isso há piso
 * de leitura (§1) e os modos de reprovar são exercidos contra especificações de
 * mentira (§5), sem depender do contrato de verdade.
 *
 * ## Sondagem em SÉRIE, nunca `Promise.all`
 *
 * Todas as sondas usam o MESMO cookie e a sessão é `rolling`: cada request
 * atualiza a mesma linha de `sessions`, dentro da transação da borda. Em
 * paralelo, os requests disputam essa linha com um pool de 10 conexões e o
 * conjunto trava — quem tem conexão espera o lock, quem tem o lock espera
 * conexão. Medido em `cobertura-do-contrato.test.ts`: passa de 6 minutos e
 * estoura o timeout, contra 434ms em série.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const CONTRATO = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')
/** Uuid que não existe em tabela nenhuma — serve aos caminhos com `{id}`. */
const ID_INEXISTENTE = '00000000-0000-4000-8000-000000000000'

type Listagem = {
  operationId: string
  caminho: string
  /** `undefined` = a operação NÃO publica `filters`. */
  whitelist: string[] | undefined
  /**
   * A whitelist de `sortBy` que a descrição declara — `undefined` quando a
   * operação nem publica o parâmetro, `[]` quando publica e não declara.
   *
   * A distinção importa: TODAS as treze publicam `sortBy`, e hoje só duas
   * declaram (`ListWorks`, `ListPartnerContacts`). `[]` é o caso comum, e é
   * dívida do CONTRATO, que mora no outro repo — ver §6.
   */
  ordenaveis: string[] | undefined
  /**
   * Os parâmetros de query que a operação declara OBRIGATÓRIOS, prontos para a URL.
   *
   * **Sem eles a sonda não alcança o handler, e mede outra coisa.** Os dez
   * relatórios exigem `from`/`to` — ou `month` —, e o glue responde
   * `400 querystring must have required property 'from'` ANTES de qualquer filtro.
   * Enquanto eles estavam em `SEM_HANDLER_AINDA` isso não aparecia; agora que têm
   * handler, ou a sonda manda os obrigatórios, ou ela mede a validação de
   * querystring em dez operações e chama isso de "recusou pelo motivo errado".
   *
   * A recíproca é o que torna isto necessário e não conveniente: no dia em que um
   * relatório passar a SERVIR `filters`, uma sonda sem obrigatórios continuaria
   * vendo o 400 da validação e daria a regressão por corrigida.
   */
  obrigatorios: string
}

/**
 * As listagens do contrato, com a whitelist que cada descrição declara.
 *
 * "Listagem" = operação `GET` que publica `pageSize`. É o traço que o contrato
 * usa para as treze, e não uma lista de nomes mantida aqui.
 */
type ParametroDoContrato = {
  name?: string
  description?: string
  required?: boolean
  schema?: { type?: string | string[]; format?: string; enum?: unknown[]; minimum?: number }
}

/**
 * Um valor VÁLIDO para o parâmetro, escolhido pelo que o contrato DECLARA — nunca
 * por uma tabela de nomes mantida à mão, que envelheceria calada no primeiro
 * parâmetro obrigatório novo.
 */
function valorPlausivel(p: ParametroDoContrato): string {
  const esquema = p.schema ?? {}
  const tipos = Array.isArray(esquema.type) ? esquema.type : [esquema.type]
  if (Array.isArray(esquema.enum) && esquema.enum.length > 0) return String(esquema.enum[0])
  if (esquema.format === 'date') return p.name === 'to' ? '2026-12-31' : '2026-01-01'
  if (esquema.format === 'uuid') return ID_INEXISTENTE
  if (tipos.includes('integer') || tipos.includes('number')) return String(esquema.minimum ?? 1)
  if (tipos.includes('boolean')) return 'false'
  return 'x'
}

function listagensDoContrato(especificacao: string): Listagem[] {
  const spec = JSON.parse(especificacao) as {
    paths: Record<
      string,
      Record<string, { operationId?: string; parameters?: ParametroDoContrato[] }>
    >
  }
  const achadas: Listagem[] = []
  for (const [caminho, item] of Object.entries(spec.paths)) {
    const op = item.get
    if (op === undefined) continue
    const parametros = op.parameters ?? []
    if (!parametros.some((p) => p.name === 'pageSize')) continue
    const filtros = parametros.find((p) => p.name === 'filters')
    const ordem = parametros.find((p) => p.name === 'sortBy')
    achadas.push({
      operationId: op.operationId ?? `GET ${caminho}`,
      caminho,
      whitelist:
        filtros === undefined ? undefined : whitelistDaDescricao(filtros.description ?? ''),
      ordenaveis: ordem === undefined ? undefined : ordenaveisDaDescricao(ordem.description ?? ''),
      obrigatorios: parametros
        .filter((p) => p.required === true && p.name !== undefined)
        .map((p) => `${p.name}=${encodeURIComponent(valorPlausivel(p))}`)
        .join('&'),
    })
  }
  return achadas
}

/**
 * A whitelist escrita na descrição do parâmetro: os nomes em crase logo depois
 * de "Whitelist deste recurso:", até o fim da frase.
 *
 * O corte no travessão ou no ponto NÃO é enfeite: as descrições continuam falando
 * de campos depois de terminar a lista — `/api/crm/opportunities` diz "é a do
 * `sortBy` MENOS `expectedValueCents`", e `/api/quotes` enumera o que **ficou de
 * fora** (`series`, `totalCents`, `discountPercent`). Um parser guloso leria
 * justamente os campos que o contrato está excluindo e cobraria do servidor o
 * contrário do que a frase manda.
 */
/**
 * A whitelist de `sortBy`, escrita na descrição do parâmetro depois de
 * "Whitelist:" — marcador DIFERENTE do de `filters` ("Whitelist deste
 * recurso:"), e é o que deixa os dois conviverem sem se confundir.
 *
 * O corte é o mesmo, e aqui ele não é hipótese: a descrição de `ListWorks`
 * continua por três parágrafos depois de terminar a lista, citando
 * `customerName`, `customerId`, `filters` e `partnerName`. Um parser guloso
 * traria `WorkDto` e `LEFT JOIN partners` como se fossem campos ordenáveis.
 */
function ordenaveisDaDescricao(descricao: string): string[] {
  const texto = descricao.replace(/\s+/g, ' ')
  const inicio = texto.indexOf('Whitelist:')
  if (inicio === -1) return []
  const resto = texto.slice(inicio + 'Whitelist:'.length)
  const fim = resto.search(/—|\.\s|\*\*/)
  return [...(fim === -1 ? resto : resto.slice(0, fim)).matchAll(/`([^`]+)`/g)].map(
    (m) => m[1] as string,
  )
}

function whitelistDaDescricao(descricao: string): string[] {
  const texto = descricao.replace(/\s+/g, ' ')
  const inicio = texto.indexOf('Whitelist deste recurso:')
  if (inicio === -1) return []
  const resto = texto.slice(inicio + 'Whitelist deste recurso:'.length)
  const fim = resto.search(/—|\.\s|\*\*/)
  return [...(fim === -1 ? resto : resto.slice(0, fim)).matchAll(/`([^`]+)`/g)].map(
    (m) => m[1] as string,
  )
}

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string
let listagens: Listagem[]
/** Parceiro DE VERDADE: `ListPartnerContacts` responde 404 antes de olhar o filtro. */
let parceiroId: string

beforeAll(async () => {
  listagens = listagensDoContrato(readFileSync(CONTRATO, 'utf8'))
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  // `owner` pelo mesmo motivo da sonda de cobertura: com papel menor, a listagem
  // de família alheia sairia 403 na BORDA e mascararia o 400 que se procura.
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      `UPDATE employee_company SET role_id = (SELECT id FROM org_roles WHERE slug = 'owner')
        WHERE tenant_id = $1 AND employee_id = $2`,
      [banco.cenario.abacaxi, pessoas.operador.id],
    )
  })
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar()
  const trocou = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: banco.cenario.abacaxi },
  })
  expect(trocou.statusCode, trocou.body).toBe(204)
  parceiroId = await criarParceiro()
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: pessoas.operador.email, password: pessoas.senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

async function criarParceiro(): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/partners',
    headers: { cookie },
    // O corpo INTEIRO, como em `parceiros.test.ts`: o schema do contrato exige
    // as chaves anuláveis presentes, e um 400 aqui apareceria como "a sonda não
    // conseguiu montar cenário", não como defeito de filtro.
    payload: {
      document: '77665544000199',
      legalName: 'Sonda de Filtro LTDA',
      tradeName: 'Sonda de Filtro',
      email: 'sonda@filtro.test',
      isCustomer: true,
      isSupplier: false,
      isProfessional: false,
      code: null,
      paymentTerms: null,
      active: true,
    },
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json().id as string
}

/**
 * O caminho do contrato com os `{param}` preenchidos.
 *
 * Dois deles precisam existir DE VERDADE, e pelo mesmo motivo: a operação
 * responde 404 antes de olhar o filtro, e a sonda mediria o 404 achando que
 * mediu a whitelist. `{partnerId}` é assim desde `ListPartnerContacts`;
 * `{variantId}` entrou com `ListStockBalances`, que confere a variante (do
 * GRUPO desde a `0005`, então a da outra empresa serve) antes de listar. Todo
 * o resto continua inexistente de propósito — é o que prova que a recusa de
 * `sortBy` não depende de o recurso existir.
 */
function url(caminho: string, consulta: string): string {
  const pronto = caminho
    .replace('{partnerId}', parceiroId)
    .replace('{variantId}', banco.cenario.varianteUva)
    .replace(/\{[^}]+\}/g, ID_INEXISTENTE)
  return `${pronto}?${consulta}`
}

/**
 * `isNotEmpty` de propósito: é o único operador que não carrega valor, então a
 * sonda mede a WHITELIST sem esbarrar na variante do campo. `eq` num booleano
 * ou numa data exigiria valor plausível por tipo, e um 400 de valor mal formado
 * se confundiria com o 400 de campo não publicado — os dois têm o mesmo `type`.
 */
function condicao(campo: string): string {
  return `filters=${encodeURIComponent(JSON.stringify([{ field: campo, operator: 'isNotEmpty' }]))}`
}

async function pedir(caminho: string, consulta: string) {
  return app.inject({ method: 'GET', url: url(caminho, consulta), headers: { cookie } })
}

/**
 * A mesma sonda, com os parâmetros OBRIGATÓRIOS da operação junto.
 *
 * Toda medição que precisa CHEGAR ao handler usa esta: sem eles, o glue responde
 * pela validação do schema e a sonda mede a validação em vez do que foi medir.
 */
async function sondar(listagem: Listagem, consulta: string) {
  const inteira = listagem.obrigatorios === '' ? consulta : `${listagem.obrigatorios}&${consulta}`
  return pedir(listagem.caminho, inteira)
}

/**
 * Operações publicadas no contrato que AINDA não têm handler — respondem 501.
 *
 * Os casos de COMPORTAMENTO deste arquivo perguntam ao servidor como ele recusa,
 * e 501 não é recusa: é ausência. Cobrar `400 filtro-invalido` de um handler que
 * não existe mede o `operationResolver`, não o recurso — e o pior é que a
 * mensagem do 400 varia por acidente: quem tem query obrigatório responde **400
 * pela validação de querystring**, que roda antes do handler, e quem não tem chega
 * ao 501 — duas respostas para a mesma causa única.
 *
 * **A metade da armadilha que era dos relatórios sumiu, e por conserto e não por
 * sorte:** eles ganharam handler nesta PR e saíram desta lista, e a sonda passou a
 * mandar os obrigatórios do próprio contrato (`Listagem.obrigatorios`). Não é mais
 * o 501 que os salva de serem medidos errado — é a sonda chegar onde precisa.
 *
 * Quem tem handler continua sendo cobrado por tudo. Esta lista é a mesma dívida
 * que `cobertura-do-contrato.test.ts` e `inventario-de-501.test.ts` já nomeiam,
 * com o mesmo dono: o trilho de COMPRAS (web#316), sem issue aberta no api ainda.
 * **As três de SERVIÇO estavam aqui e saíram** — a api#101 lhes deu handler, e o
 * caso 7 é quem cobrou a remoção da linha.
 *
 * O caso 7 abaixo é o que impede esta lista de envelhecer calada.
 */
const SEM_HANDLER_AINDA: readonly string[] = [
  // COMPRAS (web#316/api#129): fundação presente, handlers ainda em 501.
  'ListPurchaseRequests',
  'ListPurchaseOrders',
  'GetPurchaseArrivalForecast',
  'GetPurchaseStockReplenishment',
  // PERFIL DE CUSTO (web#335), herdado pelo `sync:contract` da `0082`. A TABELA
  // `cost_profiles` entra nessa migração — `price_indexes` aponta para ela —, mas
  // nenhum dos cinco handlers: eles são a metade CUSTO, atrás da decisão do
  // contador (api#114 §4). Dono: web#335 e o trilho de custo, que remove esta
  // linha no mesmo PR em que servir a listagem.
  // RECEBIMENTO (web#343): uma listagem sem handler. Dono: G3, api#122.
  'ListGoodsReceipts',
  // SEPARACAO E ENTREGA (web#342): duas listagens sem handler. Dono: G4, api#120.
  'ListPickingQueue',
  'ListDeliveries',
  // COMISSAO (web#337): sete listagens sem handler. Dono: G8, api#118.
  'ListOrderParticipants',
  'ListEmployeeCommissionTiers',
  'ListPartnerCommissionTiers',
  'ListTechnicalReserves',
  'GetCommissionEarnings',
  'ListCommissionClosings',
  'ListCommissionClosingEntries',
  'ListCostProfiles',
]

/**
 * Campos que o contrato publica e o servidor ainda NÃO serve, com o motivo.
 *
 * **VAZIA desde 2026-08-22, e é assim que ela deve terminar todo dia.** As
 * quatro que moravam aqui eram `workId`/`workName` nos dois documentos: o
 * contrato as publicava desde a `web#306` e não havia coluna para elas. A `0038`
 * criou `quotes.work_id` e `orders.work_id`, com FK COMPOSTA para `works`, e o
 * join entrou nas duas consultas — a promessa passou a ser cumprida, e a lista
 * encolheu, que é o único movimento que ela deve fazer.
 *
 * O critério para voltar a crescer: campo que o contrato publica e o servidor
 * recusa. Ele fica AQUI e não vira linha no `MapaDeCampos`, porque a linha lá
 * faria `sortBy=<campo>` responder **200 ordenando por nada** — pior que o 400
 * honesto: o 400 diz que a promessa não é cumprida; o 200 mente.
 */
// **VAZIA de novo em 2026-08-23:** `ListOrders.type` saiu daqui porque a `0060`
// criou a coluna e a listagem passou a filtrá-la. Promessa publicada virou
// promessa cumprida, que é o único movimento que esta lista deve fazer.
const CAMPOS_NAO_SERVIDOS: readonly string[] = []

describe('1. o contrato é lido de verdade (a guarda se guarda)', () => {
  it('acha as listagens, e quantas publicam `filters`', () => {
    // Piso de leitura: se o formato mudar e a extração parar de casar, ela acha
    // zero e todo o resto do arquivo passa a percorrer lista vazia — verde para
    // sempre, medindo nada. É o defeito que `procedencia.test.ts` já pagou.
    expect(listagens.length, 'nenhuma listagem achada no contrato').toBeGreaterThanOrEqual(13)
    const publicam = listagens.filter((l) => l.whitelist !== undefined)
    expect(publicam.length, 'nenhuma operação publicando filters').toBeGreaterThanOrEqual(6)
    expect(
      listagens.length - publicam.length,
      'nenhuma operação SEM filters',
    ).toBeGreaterThanOrEqual(7)
  })

  it('toda operação que publica `filters` declara a whitelist na descrição', () => {
    // Whitelist vazia aqui não é "recurso sem campos": é a frase do contrato que
    // deixou de ser parseável. Sem este caso, ela viraria "nenhum campo é
    // filtrável" e a sonda cobraria 400 de tudo — vermelho no lugar errado.
    const mudas = listagens
      .filter((l) => l.whitelist !== undefined && l.whitelist.length === 0)
      .map((l) => l.operationId)
    expect(
      mudas,
      'Operação publica `filters` e a descrição não diz a whitelist (ou o texto ' +
        'mudou de forma e a leitura parou de casar "Whitelist deste recurso:").',
    ).toEqual([])
  })

  it('e toda operação que publica `sortBy` também declara a sua', () => {
    // O espelho do caso de cima, e ele só pôde nascer agora: a #73 o deixou de
    // fora de propósito, porque 11 das 13 listagens não declaravam a whitelist de
    // `sortBy` e uma guarda que nasce vermelha por dívida que mora no OUTRO
    // repositório é guarda que alguém desliga. A `web#286` publicou as onze; daqui
    // em diante quem escrever listagem nova no contrato tem de dizer por quais
    // campos ela ordena, e o `sync:contract` cobra.
    const mudas = listagens
      .filter((l) => l.ordenaveis !== undefined && l.ordenaveis.length === 0)
      .map((l) => l.operationId)
    expect(
      mudas,
      'Operação publica `sortBy` e a descrição não diz a whitelist. O valor válido ' +
        'passa a existir só no `MapaDeCampos` daqui e no `ORDENAVEIS` do front — ' +
        'duas cópias que não se conhecem, que é como a de `/api/works` ficou errada.',
    ).toEqual([])
  })
})

/** As listagens que de fato têm handler — as outras respondem 501. */
function servidas(todas: typeof listagens) {
  return todas.filter((l) => !SEM_HANDLER_AINDA.includes(l.operationId))
}

describe('2. quem NÃO publica `filters` recusa em voz alta', () => {
  it('todas recusam com 400, e o corpo diz por quê', async () => {
    // Em série — ver o cabeçalho.
    const servindo: string[] = []
    for (const listagem of servidas(listagens).filter((l) => l.whitelist === undefined)) {
      const r = await sondar(listagem, condicao('name'))
      // **400 não basta, e isto foi medido:** com a regressão reintroduzida à
      // mão, `/api/activities` e `…/stock-movements` respondiam 400 por OUTRO
      // motivo — `name` não está na whitelist de `sortBy` deles, então saía
      // "Campo não filtrável" de um filtro que o recurso nem devia aceitar. Os
      // dois erros têm o MESMO `type`, e uma sonda que olhasse só o status daria
      // as duas por corretas enquanto elas serviam o parâmetro.
      const corpo = r.json()
      const recusouCerto =
        r.statusCode === 400 && String(corpo.detail).includes('não publica o parâmetro filters')
      if (!recusouCerto) {
        servindo.push(
          `${listagem.operationId} ${listagem.caminho} → ${r.statusCode} ${String(corpo.detail).slice(0, 60)}`,
        )
        continue
      }
      expect(corpo, listagem.operationId).toMatchObject({
        type: 'urn:cabinet:erro:filtro-invalido',
      })
    }
    expect(
      servindo.sort(),
      'Operação que o contrato NÃO declara com `filters` e que aceitou o parâmetro. ' +
        'Isso não é permissividade inofensiva: ela EXECUTA uma consulta que o ' +
        'contrato não descreve, e o cliente gerado não sabe pedir.',
    ).toEqual([])
  })

  it('`joinOperator` sozinho também é 400 — a metade sem rastro', async () => {
    // `joinOperator` sem `filters` não muda resposta nenhuma, e é justamente por
    // isso que passaria calado: aceitar um parâmetro não publicado que não altera
    // o corpo é a metade do defeito que nenhuma medição de resultado pega.
    const servindo: string[] = []
    for (const listagem of servidas(listagens).filter((l) => l.whitelist === undefined)) {
      const r = await sondar(listagem, 'joinOperator=or')
      if (r.statusCode !== 400) servindo.push(`${listagem.operationId} → ${r.statusCode}`)
    }
    expect(servindo.sort()).toEqual([])
  })
})

describe('3. quem publica serve EXATAMENTE a whitelist do contrato', () => {
  it('todo campo declarado é aceito', async () => {
    const recusados: string[] = []
    for (const listagem of servidas(listagens).filter((l) => l.whitelist !== undefined)) {
      for (const campo of listagem.whitelist as string[]) {
        if (CAMPOS_NAO_SERVIDOS.includes(`${listagem.operationId}.${campo}`)) continue
        const r = await sondar(listagem, condicao(campo))
        if (r.statusCode !== 200) {
          recusados.push(
            `${listagem.operationId}.${campo} → ${r.statusCode} ${r.body.slice(0, 120)}`,
          )
        }
      }
    }
    expect(
      recusados.sort(),
      'Campo que o contrato promete filtrável e o servidor recusa. A tela manda a ' +
        'condição e recebe 400 — a promessa está publicada e não é cumprida.',
    ).toEqual([])
  })

  it('campo fora dela é 400, com a whitelist na mensagem', async () => {
    for (const listagem of servidas(listagens).filter((l) => l.whitelist !== undefined)) {
      const r = await sondar(listagem, condicao('campoQueNaoExiste'))
      expect(r.statusCode, `${listagem.operationId} aceitou campo inventado`).toBe(400)
      // A mensagem carrega a whitelist porque quem lê o 400 está montando a
      // chamada e precisa saber o que PODE pedir, sem abrir o contrato.
      expect(r.json().detail, listagem.operationId).toContain('Campo não filtrável')
    }
  })
})

describe('4. a subtração que o contrato escreveu, e que o servidor não conseguia obedecer', () => {
  // A prova mais dura da #62. `/api/crm/opportunities` publica
  // `expectedValueCents` em `sortBy` e NÃO em `filters`, com o motivo escrito:
  // dinheiro trafega em centavos e o filtro não converte na borda, então `1000`
  // procuraria R$ 10,00 enquanto quem digitou procurava mil reais.
  //
  // Enquanto as duas whitelists foram o mesmo objeto, essa regra era
  // INEXPRIMÍVEL — não havia onde escrever "ordena por este, não filtra por
  // este". Este bloco é o que impede a subtração de ser desfeita por descuido.
  const OPORTUNIDADES = '/api/crm/opportunities'

  it('o contrato realmente subtrai `expectedValueCents` do filtro', () => {
    const op = listagens.find((l) => l.caminho === OPORTUNIDADES)
    expect(op?.whitelist, 'oportunidades sumiram do contrato').toBeDefined()
    expect(op?.whitelist).not.toContain('expectedValueCents')
  })

  it('ordenar por valor: 200 — ordenação não interpreta o que o operador digita', async () => {
    const r = await pedir(OPORTUNIDADES, 'sortBy=expectedValueCents')
    expect(r.statusCode, r.body).toBe(200)
  })

  it('filtrar por valor: 400 — e é o mesmo campo, na mesma operação', async () => {
    const r = await pedir(OPORTUNIDADES, condicao('expectedValueCents'))
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().detail).toContain('Campo não filtrável')
  })
})

describe('5. a guarda sabe reprovar (falsificada com contratos de mentira)', () => {
  const spec = (parametros: unknown[]) =>
    JSON.stringify({
      paths: { '/api/coisas': { get: { operationId: 'ListCoisas', parameters: parametros } } },
    })

  it('operação sem `pageSize` não é listagem', () => {
    expect(listagensDoContrato(spec([{ name: 'q' }]))).toEqual([])
  })

  it('sem o parâmetro `filters`, a whitelist é `undefined` — que é "não publica"', () => {
    expect(listagensDoContrato(spec([{ name: 'pageSize' }]))[0]?.whitelist).toBeUndefined()
  })

  it('lê a whitelist da descrição, e para no travessão', () => {
    // A forma de `/api/crm/opportunities`: a frase continua citando campos DEPOIS
    // de terminar a lista, e ler além inverteria a regra.
    const descricao =
      'Whitelist deste recurso: `name`, `stageName` — é a do `sortBy` MENOS `expectedValueCents`.'
    expect(whitelistDaDescricao(descricao)).toEqual(['name', 'stageName'])
  })

  it('para no ponto final, e não engole o que ficou de FORA', () => {
    // A forma de `/api/quotes`, que enumera as exclusões na frase seguinte.
    const descricao =
      'Whitelist deste recurso: `number`, `issuedAt`. Ficam de fora `series` e `totalCents`.'
    expect(whitelistDaDescricao(descricao)).toEqual(['number', 'issuedAt'])
  })

  it('descrição sem a frase devolve lista vazia — e o §1 reprova isso', () => {
    expect(whitelistDaDescricao('Proposto. Filtro estruturado da listagem.')).toEqual([])
  })
})

describe('6. a whitelist do `sortBy` — a irmã que faltava', () => {
  /**
   * **Por que este bloco existe, e o defeito que ele teria pego.**
   *
   * A guarda acima lê a whitelist de `filters`. A de `sortBy` não tinha ninguém,
   * e isso custou um defeito de verdade: a `web#280` publicou
   * `sortBy=customerName` em `/api/works` e este servidor continuou respondendo
   * **400** com a whitelist velha na mensagem. Nada ficou vermelho — nem aqui,
   * nem no front. O buraco só apareceu porque alguém tropeçou nele (`api#69`),
   * e "alguém tropeça" não é guarda.
   *
   * A assimetria com o `filters` durou uma semana e acabou: **todas as treze
   * listagens publicam `sortBy`, e desde a `web#286` todas as treze declaram a
   * whitelist**. Enquanto eram duas, este bloco cobrava o que era cobrável deste
   * lado — quem declara serve o que declarou — e travava a CONTAGEM por
   * igualdade. Foi essa trava que reprovou no commit do `sync:contract` e forçou
   * a conferência campo a campo das onze, em vez de deixá-las entrar caladas.
   */

  it('a leitura acha as treze que declaram — e a lista é cobrada por IGUALDADE', () => {
    const declaram = listagens.filter((l) => (l.ordenaveis?.length ?? 0) > 0)
    expect(
      listagens.filter((l) => l.ordenaveis !== undefined).length,
      'listagem sem o parâmetro `sortBy` — o contrato mudou de forma',
      // 29 -> 33 no `sync:contract` desta PR: quatro listagens de COMPRAS
      // (`web#316` — pedido de compra, ordem de compra, previsão de chegada e
      // reposição). O número é cobrado por IGUALDADE de propósito: cobertura que
      // sobe reprova pedindo o número novo no MESMO commit, como o piso da prova
      // negativa. Os dez relatórios já estavam contados aqui — eles entraram no
      // contrato antes desta PR e o que mudou agora é que passaram a ter handler.
      //
      // 33 -> 35 no `sync:contract` da `0082` (G9, preço): DUAS listagens novas,
      // e elas vêm de trilhos diferentes que se encaixam. `ListPriceIndexes` é
      // deste PR e é SERVIDA; `ListCostProfiles` veio da `web#335` e responde
      // 501, declarada em `SEM_HANDLER_AINDA` com dono.
      //
      // `ListVariantTablePrices` NÃO entra na conta, e não é esquecimento: ela
      // não publica `pageSize`, e "listagem" aqui é exatamente isso — a lista de
      // fornecedores de UMA variante é curta e vem inteira, como a de saldos por
      // depósito.
      //
      // 35 -> 42 no mesmo `sync:contract`, com a `web#337`: SETE listagens de
      // COMISSAO (participacao no pedido, faixas do colaborador, faixas do
      // parceiro, reserva tecnica, apuracao, fechamentos e as linhas do
      // fechamento). Nenhuma tem handler — o api tem a REGRA desde a `0044` e
      // nenhuma rota. Dono: G8, api#118.
      //
      // 42 -> 44 no mesmo `sync:contract`, com a `web#342`: a fila de SEPARACAO
      // (`/api/picking-queue`) e a lista de ENTREGAS. Nenhuma tem handler — a
      // `0062` traz tabelas e regra, e as rotas sao do G4, api#120.
      //
      // 44 -> 45 com a `web#343`: a lista de RECEBIMENTOS de compra. Sem
      // handler — a `0047` traz as tabelas e a regra, e as rotas sao do G3,
      // api#122.
    ).toBe(45)

    // IGUALDADE, e não piso: mudou quem declara, alguém confere campo a campo
    // contra o `MapaDeCampos` e atualiza esta lista no MESMO commit. Um piso
    // (`>=`) deixaria whitelist nova entrar sem ninguém olhar, que é exatamente
    // como a de `/api/works` ficou errada por dias.
    //
    // A lista virou AS TREZE em 2026-08-21: a `web#286` publicou as onze que
    // faltavam, e este caso reprovou no `sync:contract` exatamente como foi
    // desenhado para reprovar. As onze foram conferidas uma a uma contra o
    // `MapaDeCampos` do módulo correspondente — os casos abaixo são a
    // conferência, e não a promessa dela.
    //
    // A décima quarta veio da `web#292` (`ListRoles`, whitelist `name`/`active`
    // conferida contra `CAMPOS_DE_PAPEL`), e a trava fez o mesmo trabalho.
    //
    // **DEZESSEIS desde 2026-08-22**, e pela terceira vez o caso reprovou no
    // `sync:contract` em vez de deixar passar: `ListStockLocations` (`code`,
    // `name`, `active`) e `ListStockBalances` (`qty`), conferidas campo a campo
    // contra `CAMPOS_DO_DEPOSITO` e `CAMPOS_DO_SALDO` neste PR.
    expect(
      declaram.map((l) => l.operationId).sort(),
      'mudou quem declara a whitelist de `sortBy` — confira campo a campo contra ' +
        'o `MapaDeCampos` de cada módulo e atualize esta lista no mesmo commit',
    ).toEqual([
      // OS DEZ RELATÓRIOS (`web#314`), que ganharam handler nesta PR. Eles caem
      // nesta guarda por publicarem `pageSize`, e isso é correto: relatório
      // PAGINA, e por paginar precisa dizer por onde ordena — sem `sortBy`
      // declarado, a coluna que a tela desenhar clicável vira 400 no clique. A
      // whitelist de cada um é conferida por IGUALDADE contra o `MapaDeCampos` do
      // módulo, em `tests/ordenaveis-do-contrato.test.ts`.
      'GetAbcCurveReport',
      'GetBirthdaysReport',
      // AS SETE DE COMISSAO (`web#337`), herdadas do mesmo `sync:contract`. Sem
      // handler no api — a REGRA existe desde a `0044` (`src/modules/comissoes/`,
      // funcoes puras) e nenhuma rota. Nomeadas tambem em `SEM_HANDLER_AINDA` e
      // em `AINDA_SEM_WHITELIST`. A whitelist de cada uma sera conferida campo a
      // campo pelo trilho que as servir. Dono: G8, api#118.
      'GetCommissionEarnings',
      'GetProductsSoldReport',
      'GetProfessionalRankingReport',
      // COMPRAS (G2), herdadas do `sync:contract` desta PR (`web#316`). Sem
      // handlers no api, e por isso nomeadas também em `SEM_HANDLER_AINDA`.
      'GetPurchaseArrivalForecast',
      'GetPurchaseStockReplenishment',
      'GetQuoteVsStockReport',
      'GetSalesComparisonReport',
      'GetSalespersonReport',
      'GetStockAgingReport',
      'GetStockValuationReport',
      'GetSupplierMovementReport',
      'ListActivities',
      'ListCatalogLookups',
      'ListCommissionClosingEntries',
      'ListCommissionClosings',
      // PERFIL DE CUSTO (`web#335`), herdado pelo `sync:contract` da `0082`. Sem
      // handler no api — está em `SEM_HANDLER_AINDA` e em `AINDA_SEM_WHITELIST`,
      // com dono. A whitelist que ele declara (`name`, `supplierName`, `active`)
      // será conferida campo a campo pelo trilho de CUSTO, no PR que a servir.
      'ListCostProfiles',
      'ListCrmLostReasons',
      'ListCrmOpportunities',
      'ListCrmPipelines',
      // SEPARACAO E ENTREGA (web#342): a fila de separacao e a lista de entregas.
      // Sem handler — nomeadas tambem em `SEM_HANDLER_AINDA` e `AINDA_SEM_WHITELIST`.
      // Dono: G4, api#120.
      'ListDeliveries',
      'ListEmployeeCommissionTiers',
      'ListEmployees',
      // RECEBIMENTO (web#343): sem handler, nomeada tambem em SEM_HANDLER_AINDA e
      // AINDA_SEM_WHITELIST. Dono: G3, api#122.
      'ListGoodsReceipts',
      'ListOrderParticipants',
      'ListOrderProfessionalHistory',
      'ListOrders',
      'ListPartnerCommissionTiers',
      'ListPartnerContacts',
      'ListPartners',
      'ListPaymentTerms',
      'ListPickingQueue',
      // O ÍNDICE DE VENDA (G9), deste PR e SERVIDO. Whitelist `supplierName`,
      // `indexValue`, `active`, conferida por igualdade contra `CAMPOS_DO_INDICE`
      // em `tests/ordenaveis-do-contrato.test.ts`.
      //
      // `costProfileName` fica FORA nos dois lados de propósito: ele vem de uma
      // junção OPCIONAL (`cost_profile_id` é nulável), e ordenar por ele poria
      // metade das linhas num empate de nulos — o operador leria isso como lista
      // fora de ordem, não como ordem por um campo vazio.
      'ListPriceIndexes',
      'ListProducts',
      'ListPurchaseOrders',
      'ListPurchaseRequests',
      'ListQuotes',
      'ListRoles',
      'ListServices',
      'ListStockBalances',
      'ListStockLocations',
      'ListStockMovements',
      'ListTechnicalReserves',
      'ListWorks',
    ])
  })

  it('quem declara serve TODOS os campos declarados', async () => {
    for (const listagem of servidas(listagens).filter((l) => (l.ordenaveis?.length ?? 0) > 0)) {
      for (const campo of listagem.ordenaveis as string[]) {
        if (CAMPOS_NAO_SERVIDOS.includes(`${listagem.operationId}.${campo}`)) continue
        const r = await sondar(listagem, `sortBy=${encodeURIComponent(campo)}`)
        expect(
          r.statusCode,
          `${listagem.operationId} declara \`${campo}\` no contrato e recusou: ${r.body}`,
        ).toBe(200)
      }
    }
  })

  it('campo fora dela é 400, com a whitelist na mensagem', async () => {
    // A mensagem carrega a lista porque quem lê o 400 está montando a tela e
    // precisa saber por qual campo dá para ordenar — mesma razão do §3.
    for (const listagem of servidas(listagens).filter((l) => (l.ordenaveis?.length ?? 0) > 0)) {
      const r = await sondar(listagem, 'sortBy=campoQueNenhumRecursoPublica')
      expect(r.statusCode, `${listagem.operationId}: ${r.body}`).toBe(400)
      const problema = r.json() as { type?: string; detail?: string }
      expect(problema.type).toBe('urn:cabinet:erro:ordenacao-invalida')
      for (const campo of listagem.ordenaveis as string[]) {
        if (CAMPOS_NAO_SERVIDOS.includes(`${listagem.operationId}.${campo}`)) continue
        expect(problema.detail, `${listagem.operationId} omitiu \`${campo}\` do 400`).toContain(
          campo,
        )
      }
    }
  })

  // **Timeout próprio, e o número tem motivo.** Este caso é QUADRÁTICO: uma sonda
  // para cada par (listagem servida × campo que as outras publicam). Ele levava
  // 58s contra o teto global de 60s, e a listagem de SERVIÇO — uma só, +4 campos
  // no universo — o empurrou por cima. Não é lentidão nova: é a conta crescendo
  // com o contrato, e a próxima listagem faria o mesmo. A folga é declarada aqui,
  // no caso, em vez de subir o teto global — que existe para pegar teste travado.
  it('o servidor não serve NADA ALÉM do que o contrato declara', async () => {
    // O espelho do §3, e o lado que morde mais: servir a mais é o defeito que a
    // #62 achou no `filters` (seis listagens recortavam por campo que o contrato
    // não publica). Aqui a sonda pergunta pelos campos que as OUTRAS listagens
    // declaram — nomes plausíveis, do mesmo vocabulário, que esta não publica.
    const universo = [...new Set(listagens.flatMap((l) => l.ordenaveis ?? []))]
    for (const listagem of servidas(listagens).filter((l) => (l.ordenaveis?.length ?? 0) > 0)) {
      const alheios = universo.filter((c) => !(listagem.ordenaveis as string[]).includes(c))
      for (const campo of alheios) {
        const r = await sondar(listagem, `sortBy=${encodeURIComponent(campo)}`)
        expect(
          r.statusCode,
          `${listagem.operationId} ordenou por \`${campo}\`, que o contrato NÃO publica nela`,
        ).toBe(400)
      }
    }
  }, 180_000)

  it('7. as allowlists não envelhecem caladas', async () => {
    // Duas formas de virarem cobertura de mentira, e as duas são silenciosas.
    //
    // (a) A operação GANHOU handler e ninguém tirou o nome de `SEM_HANDLER_AINDA`
    // — ela sai dos casos de comportamento para sempre.
    //
    // **A sonda mede 200, e não 501, e isso é a própria armadilha documentada em
    // `SEM_HANDLER_AINDA` mordendo aqui:** dez destas nunca chegam ao handler sem
    // `from`/`month`, então respondem 400 de validação e um "≠ 501" as acusaria
    // todas, todo dia. Servida é a que RESPONDE — e sem handler nenhuma responde
    // 200 a pedido nenhum.
    //
    // A medição rigorosa (gerar a querystring mínima do próprio contrato para
    // alcançar o handler) já existe e mora em `tests/inventario-de-501.test.ts`;
    // aqui basta o sinal grosso, porque quem paga a dívida mexe nos dois.
    const jaServidas: string[] = []
    for (const id of SEM_HANDLER_AINDA) {
      const listagem = listagens.find((l) => l.operationId === id)
      // Só as listagens são alcançáveis por esta sonda; `CreateService` e
      // `UpdateService` são escrita e não aparecem em `listagens`.
      if (listagem === undefined) continue
      const r = await pedir(listagem.caminho, 'page=1')
      if (r.statusCode === 200) jaServidas.push(`${id} → ${r.statusCode}`)
    }
    expect(
      jaServidas.sort(),
      'operação em SEM_HANDLER_AINDA que já NÃO responde 501 — a dívida foi paga, remova a linha',
    ).toEqual([])

    // (b) O campo passou a ser servido e a linha ficou. Mesma pergunta, feita ao
    // servidor: se ele aceita ordenar, o `CAMPOS_NAO_SERVIDOS` está mentindo.
    const jaAceitos: string[] = []
    for (const entrada of CAMPOS_NAO_SERVIDOS) {
      const [id, campo] = entrada.split('.')
      const listagem = listagens.find((l) => l.operationId === id)
      if (listagem === undefined) continue
      const r = await pedir(listagem.caminho, `sortBy=${encodeURIComponent(campo as string)}`)
      if (r.statusCode === 200) jaAceitos.push(entrada)
    }
    expect(
      jaAceitos.sort(),
      'campo em CAMPOS_NAO_SERVIDOS que o servidor JÁ serve — remova a linha',
    ).toEqual([])
  })

  it('a leitura do `sortBy` sabe reprovar (falsificada com descrições de mentira)', () => {
    // O marcador é outro, então o primeiro caso é o que garante que os dois
    // parsers não se atropelam: a frase do `filters` não pode virar `sortBy`.
    expect(ordenaveisDaDescricao('Whitelist deste recurso: `a`, `b`. Campo fora é 400.')).toEqual(
      [],
    )
    expect(ordenaveisDaDescricao('Whitelist: `name`, `role`, `active`.')).toEqual([
      'name',
      'role',
      'active',
    ])
    // A forma de `/api/works`: a descrição segue por parágrafos citando campos
    // DEPOIS de a lista acabar. Ler além traria `WorkDto` e `partnerName`.
    expect(
      ordenaveisDaDescricao(
        'Whitelist: `customerId`, `active` e `customerName`. Campo fora dela é 400.\n\n' +
          '`customerName` ordena pela razão social, e o `WorkDto` diz por quê. Ver `partnerName`.',
      ),
    ).toEqual(['customerId', 'active', 'customerName'])
    expect(ordenaveisDaDescricao('Proposto. Ordenação da listagem.')).toEqual([])
  })
})
