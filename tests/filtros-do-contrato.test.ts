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
}

/**
 * As listagens do contrato, com a whitelist que cada descrição declara.
 *
 * "Listagem" = operação `GET` que publica `pageSize`. É o traço que o contrato
 * usa para as treze, e não uma lista de nomes mantida aqui.
 */
function listagensDoContrato(especificacao: string): Listagem[] {
  const spec = JSON.parse(especificacao) as {
    paths: Record<
      string,
      Record<
        string,
        { operationId?: string; parameters?: { name?: string; description?: string }[] }
      >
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
      `UPDATE employee_company SET role = 'owner' WHERE tenant_id = $1 AND employee_id = $2`,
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
 * Operações publicadas no contrato que AINDA não têm handler — respondem 501.
 *
 * Os casos de COMPORTAMENTO deste arquivo perguntam ao servidor como ele recusa,
 * e 501 não é recusa: é ausência. Cobrar `400 filtro-invalido` de um handler que
 * não existe mede o `operationResolver`, não o recurso — e o pior é que a
 * mensagem do 400 varia por acidente: dez destas respondem **400 por `from`/`month`
 * obrigatório ausente** (a validação de querystring roda antes do handler) e
 * `GetStockAgingReport`, que não tem obrigatório, chega ao 501. Três respostas
 * diferentes para a mesma causa única.
 *
 * Quem tem handler continua sendo cobrado por tudo. Esta lista é a mesma dívida
 * que `cobertura-do-contrato.test.ts` e `inventario-de-501.test.ts` já nomeiam,
 * com os mesmos donos — **issue #101** (serviço, web#308) e **issue #111**
 * (relatórios, web#314), as duas herdadas pelo `sync:contract` da api#103.
 *
 * O caso 7 abaixo é o que impede esta lista de envelhecer calada.
 */
const SEM_HANDLER_AINDA: readonly string[] = [
  'CreateService',
  'GetAbcCurveReport',
  'GetBirthdaysReport',
  'GetProductsSoldReport',
  'GetProfessionalRankingReport',
  'GetQuoteVsStockReport',
  'GetSalesComparisonReport',
  'GetSalespersonReport',
  'GetStockAgingReport',
  'GetStockValuationReport',
  'GetSupplierMovementReport',
  'ListServices',
  'UpdateService',
  // Terceira leva herdada nesta PR: o ciclo do documento.
  'ListOrderProfessionalHistory',
]

/**
 * Campos que o contrato publica e o servidor ainda NÃO serve, com o motivo.
 *
 * `workId` e `workName` chegaram com a `web#306` (a obra no documento), nos DOIS
 * documentos e nas DUAS whitelists (`filters` e `sortBy`) — quatro entradas para
 * uma dívida só. E **não há coluna para eles**: nenhuma migração criou
 * `quotes.work_id` nem `orders.work_id`, conferido com `grep -rn work_id
 * migrations/`. Ordenar ou filtrar por um `LEFT JOIN works` que não existe não é
 * ajuste de whitelist — é o trilho da obra no documento inteiro (migração,
 * escrita e leitura).
 *
 * Ficam aqui em vez de virar linha no `MapaDeCampos` de propósito: a linha lá
 * faria `sortBy=workName` responder **200 ordenando por nada**, que é pior que o
 * 400 honesto de hoje — o 400 diz que a promessa não é cumprida; o 200 mente.
 */
const CAMPOS_NAO_SERVIDOS: readonly string[] = [
  'ListOrders.workId',
  'ListOrders.workName',
  'ListQuotes.workId',
  'ListQuotes.workName',
]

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
      const r = await pedir(listagem.caminho, condicao('name'))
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
      const r = await pedir(listagem.caminho, 'joinOperator=or')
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
        const r = await pedir(listagem.caminho, condicao(campo))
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
      const r = await pedir(listagem.caminho, condicao('campoQueNaoExiste'))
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
    ).toBe(29)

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
      // --- os dez RELATÓRIOS (web#314), sem handler: issue #111 ----------------
      //
      // Entram nesta lista porque ela mede o CONTRATO, não o servidor — quem
      // publica whitelist entra, tenha handler ou não. O que eles NÃO fazem é
      // passar pelos casos de comportamento: `servidas()` os tira de lá, porque
      // 501 não é recusa.
      'GetAbcCurveReport',
      'GetBirthdaysReport',
      'GetProductsSoldReport',
      'GetProfessionalRankingReport',
      'GetQuoteVsStockReport',
      'GetSalesComparisonReport',
      'GetSalespersonReport',
      'GetStockAgingReport',
      'GetStockValuationReport',
      'GetSupplierMovementReport',
      // -------------------------------------------------------------------------
      'ListActivities',
      'ListCatalogLookups',
      'ListCrmLostReasons',
      'ListCrmOpportunities',
      'ListCrmPipelines',
      'ListEmployees',
      'ListOrderProfessionalHistory',
      'ListOrders',
      'ListPartnerContacts',
      'ListPartners',
      // A `web#307` trouxe a condição de pagamento, e a whitelist (`name`,
      // `active`, `installmentCount`) foi conferida campo a campo contra o
      // `CAMPOS` de `src/modules/pagamento/consulta.ts` neste PR. `installmentCount`
      // é DERIVADO e ordena assim mesmo — a consulta o materializa antes.
      'ListPaymentTerms',
      'ListProducts',
      'ListQuotes',
      // A `web#292` trouxe a décima quarta, e ela passou por esta trava como as
      // onze da `web#286`: o `sync:contract` reprovou aqui, e a whitelist
      // (`name`, `active`) foi conferida contra `CAMPOS_DE_PAPEL` em
      // `src/modules/papeis/rotas.ts` antes deste número subir.
      'ListRoles',
      // Sem handler: issue #101 (web#308).
      'ListServices',
      'ListStockBalances',
      'ListStockLocations',
      'ListStockMovements',
      'ListWorks',
    ])
  })

  it('quem declara serve TODOS os campos declarados', async () => {
    for (const listagem of servidas(listagens).filter((l) => (l.ordenaveis?.length ?? 0) > 0)) {
      for (const campo of listagem.ordenaveis as string[]) {
        if (CAMPOS_NAO_SERVIDOS.includes(`${listagem.operationId}.${campo}`)) continue
        const r = await pedir(listagem.caminho, `sortBy=${encodeURIComponent(campo)}`)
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
      const r = await pedir(listagem.caminho, 'sortBy=campoQueNenhumRecursoPublica')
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

  it('o servidor não serve NADA ALÉM do que o contrato declara', async () => {
    // O espelho do §3, e o lado que morde mais: servir a mais é o defeito que a
    // #62 achou no `filters` (seis listagens recortavam por campo que o contrato
    // não publica). Aqui a sonda pergunta pelos campos que as OUTRAS listagens
    // declaram — nomes plausíveis, do mesmo vocabulário, que esta não publica.
    const universo = [...new Set(listagens.flatMap((l) => l.ordenaveis ?? []))]
    for (const listagem of servidas(listagens).filter((l) => (l.ordenaveis?.length ?? 0) > 0)) {
      const alheios = universo.filter((c) => !(listagem.ordenaveis as string[]).includes(c))
      for (const campo of alheios) {
        const r = await pedir(listagem.caminho, `sortBy=${encodeURIComponent(campo)}`)
        expect(
          r.statusCode,
          `${listagem.operationId} ordenou por \`${campo}\`, que o contrato NÃO publica nela`,
        ).toBe(400)
      }
    }
  })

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
