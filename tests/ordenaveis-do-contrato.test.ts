/**
 * O `MapaDeCampos` DE CADA MÓDULO É IGUAL À WHITELIST QUE O CONTRATO PUBLICA.
 *
 * ## Por que este arquivo existe, se §6 de `filtros-do-contrato.test.ts` já sonda
 *
 * A sonda de lá pergunta ao servidor, por HTTP, campo a campo — e é o que prova
 * que a promessa do contrato vira 200 de verdade. Mas ela só consegue perguntar
 * por nomes que ALGUÉM declarou: o "não serve nada além" percorre o universo dos
 * campos declarados nas OUTRAS listagens. Campo que o servidor aceita e que
 * nenhuma operação publica é invisível para ela — não há como enumerar por HTTP
 * o que um servidor aceita; só dá para perguntar por candidatos.
 *
 * Aqui a régua é outra: o mapa do servidor é lido DIRETO, e o teste é de
 * IGUALDADE DE CONJUNTO contra a whitelist do contrato. Chave a mais reprova
 * mesmo sendo um nome que ninguém mais usa (`id`, `tenantId`, `createdAt`);
 * chave a menos reprova sem precisar subir banco. Os dois arquivos medem a mesma
 * regra por caminhos que falham por motivos diferentes — e esta metade roda em
 * milissegundos, sem Testcontainers.
 *
 * ## A régua é o contrato, e ele é LIDO, não copiado
 *
 * A lista de operações, o fato de publicarem `sortBy` e a whitelist de cada uma
 * saem de `contracts/openapi-v1.json`. Nenhuma lista de campos mora neste
 * arquivo — guarda que carrega a própria cópia envelhece calada, que é o
 * parágrafo do `CLAUDE.md` nascido da #58.
 *
 * O ÚNICO dado escrito aqui é o índice `operationId → mapa`, e ele não é
 * derivável: o vínculo entre a operação do contrato e a constante do módulo não
 * está escrito em lugar nenhum que dê para ler. Por isso ele tem guarda própria
 * (§1): operação de listagem que apareça no contrato sem entrada no índice
 * reprova, em vez de sair da cobrança em silêncio — que é exatamente como
 * `/api/works` ficou com a whitelist velha por dias (`api#69`).
 *
 * ## O que este arquivo NÃO cobra
 *
 * `filters`. A whitelist do filtro tem marcador próprio no contrato
 * ("Whitelist deste recurso:"), mora em `plano.filtraveis` e já é cobrada em
 * `filtros-do-contrato.test.ts` §2–§4. Misturar as duas aqui reintroduziria, no
 * teste, a confusão que a issue #62 desfez no código.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { MapaDeCampos } from '../src/core/listagem/campos.ts'
import { CAMPOS as ATIVIDADES } from '../src/modules/atividades/rotas.ts'
import { CAMPOS as LOOKUPS } from '../src/modules/catalogo/lookups.ts'
import { CAMPOS as PRODUTOS } from '../src/modules/catalogo/rotas.ts'
import {
  CAMPOS_DA_FAIXA as FAIXAS_DE_COMISSAO,
  CAMPOS_DO_FECHAMENTO as FECHAMENTOS,
  CAMPOS_DO_GANHO as GANHOS,
  CAMPOS_DA_LINHA as LINHAS_DO_FECHAMENTO,
  CAMPOS_DO_PARTICIPANTE as PARTICIPANTES,
  CAMPOS_DA_RESERVA as RESERVAS_TECNICAS,
} from '../src/modules/comissoes/consulta.ts'
import {
  CAMPOS_DA_ORDEM as ORDENS_DE_COMPRA,
  CAMPOS_DO_PEDIDO as PEDIDOS_DE_COMPRA,
  CAMPOS_DA_PREVISAO as PREVISAO_DE_CHEGADA,
  CAMPOS_DA_REPOSICAO as REPOSICAO,
} from '../src/modules/compras/consulta.ts'
import { CAMPOS as OPORTUNIDADES } from '../src/modules/crm/oportunidades.ts'
import { CAMPOS as PERDAS } from '../src/modules/crm/perdas.ts'
import { CAMPOS as PIPELINES } from '../src/modules/crm/rotas.ts'
import {
  CAMPOS_DA_ENTREGA as ENTREGAS,
  CAMPOS_DA_FILA as FILA_DE_SEPARACAO,
} from '../src/modules/entrega/consulta.ts'
import { CAMPOS_DO_DEPOSITO as DEPOSITOS } from '../src/modules/estoque/depositos.ts'
import { CAMPOS as MOVIMENTOS } from '../src/modules/estoque/rotas.ts'
import { CAMPOS_DO_SALDO as SALDOS } from '../src/modules/estoque/saldos.ts'
import { ORDENAVEIS as OBRAS } from '../src/modules/obras/rotas.ts'
import { CAMPOS as ORCAMENTOS } from '../src/modules/orcamento/consulta.ts'
import { CAMPOS as CONDICOES_DE_PAGAMENTO } from '../src/modules/pagamento/consulta.ts'
import { CAMPOS_DE_PAPEL as PAPEIS_CRUD } from '../src/modules/papeis/rotas.ts'
import { CAMPOS as PARCEIROS } from '../src/modules/parceiros/consulta.ts'
import { CAMPOS as CONTATOS } from '../src/modules/parceiros/contatos.ts'
import { CAMPOS as PESSOAS } from '../src/modules/pessoas/rotas.ts'
import { CAMPOS_DO_PERFIL } from '../src/modules/precos/perfis.ts'
import { CAMPOS_DO_INDICE } from '../src/modules/precos/rotas.ts'
import { CAMPOS_DE_ESTOQUE } from '../src/modules/relatorios/estoque.ts'
import { CAMPOS_DE_VENDA } from '../src/modules/relatorios/vendas.ts'
import { CAMPOS_DO_SERVICO as SERVICOS } from '../src/modules/servicos/rotas.ts'
import { CAMPOS as PEDIDOS } from '../src/modules/vendas/consulta.ts'
import { CAMPOS_DA_TRILHA as TRILHA } from '../src/modules/vendas/indicacao.ts'

const CONTRATO = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')

/**
 * Qual constante o `PlanoDeLista` de cada operação entrega em `campos`.
 *
 * É o mapa do `sortBy` — não o de `filters`. Onde os dois coincidem, o módulo
 * passa a mesma constante duas vezes; onde não (`/api/crm/opportunities`,
 * `/api/works`), é `campos` que manda aqui.
 */
const MAPA_DO_SERVIDOR: Record<string, MapaDeCampos> = {
  ListActivities: ATIVIDADES,
  ListCatalogLookups: LOOKUPS,
  // COMISSÕES (api#118, FASE B do G8). `GetCommissionEarnings` cai nesta guarda
  // como os dez relatórios: ele PAGINA, e quem pagina diz por onde ordena. O
  // mapa dele é o único do projeto que não vira SQL — a apuração é do motor em
  // TypeScript —, e ele existe assim mesmo para que a fronteira continue sendo
  // uma só. Ver `CAMPOS_DO_GANHO`.
  GetCommissionEarnings: GANHOS,
  ListCommissionClosingEntries: LINHAS_DO_FECHAMENTO,
  ListCommissionClosings: FECHAMENTOS,
  // As duas portas do perfil compartilham o mapa porque compartilham a tabela:
  // o que muda entre colaborador e profissional é a coluna do dono, não o que
  // se ordena.
  ListEmployeeCommissionTiers: FAIXAS_DE_COMISSAO,
  ListPartnerCommissionTiers: FAIXAS_DE_COMISSAO,
  ListOrderParticipants: PARTICIPANTES,
  ListTechnicalReserves: RESERVAS_TECNICAS,
  ListCostProfiles: CAMPOS_DO_PERFIL,
  ListDeliveries: ENTREGAS,
  ListCrmLostReasons: PERDAS,
  ListCrmOpportunities: OPORTUNIDADES,
  ListCrmPipelines: PIPELINES,
  ListEmployees: PESSOAS,
  ListOrders: PEDIDOS,
  ListPartnerContacts: CONTATOS,
  ListPickingQueue: FILA_DE_SEPARACAO,
  // COMPRAS (api#162). As duas consultas caem aqui pelo mesmo motivo dos
  // relatórios: publicam `pageSize`, então paginam, então têm de dizer por onde
  // ordenam.
  ListPurchaseRequests: PEDIDOS_DE_COMPRA,
  ListPurchaseOrders: ORDENS_DE_COMPRA,
  GetPurchaseArrivalForecast: PREVISAO_DE_CHEGADA,
  GetPurchaseStockReplenishment: REPOSICAO,
  ListPaymentTerms: CONDICOES_DE_PAGAMENTO,
  ListPartners: PARCEIROS,
  ListProducts: PRODUTOS,
  ListQuotes: ORCAMENTOS,
  ListRoles: PAPEIS_CRUD,
  ListServices: SERVICOS,
  ListStockBalances: SALDOS,
  ListStockLocations: DEPOSITOS,
  ListStockMovements: MOVIMENTOS,
  ListWorks: OBRAS,
  // OS DEZ RELATÓRIOS. Eles caem nesta guarda por publicarem `pageSize`, e isso é
  // correto e não acidente: relatório PAGINA, e por paginar precisa dizer por
  // onde ordena — sem `sortBy` declarado, a coluna que a tela desenhar clicável
  // vira 400 no primeiro clique. A whitelist do contrato é conferida contra o
  // `MapaDeCampos` de cada um, por IGUALDADE, como em toda listagem.
  GetAbcCurveReport: CAMPOS_DE_VENDA.abc,
  GetProductsSoldReport: CAMPOS_DE_VENDA.vendidos,
  GetSalesComparisonReport: CAMPOS_DE_VENDA.comparativo,
  GetSalespersonReport: CAMPOS_DE_VENDA.atendente,
  GetProfessionalRankingReport: CAMPOS_DE_VENDA.profissional,
  GetSupplierMovementReport: CAMPOS_DE_VENDA.fornecedor,
  GetStockValuationReport: CAMPOS_DE_ESTOQUE.valorizado,
  GetStockAgingReport: CAMPOS_DE_ESTOQUE.parado,
  GetQuoteVsStockReport: CAMPOS_DE_ESTOQUE.orcado,
  GetBirthdaysReport: CAMPOS_DE_ESTOQUE.aniversario,
  // A trilha de indicação do pedido (G13): whitelist própria, em `indicacao.ts`.
  ListOrderProfessionalHistory: TRILHA,
  // O indice de venda (G9). `ListCostProfiles` NAO entra aqui: ela segue em
  // `AINDA_SEM_WHITELIST`, porque sem handler nao ha `PlanoDeLista` a apontar.
  ListPriceIndexes: CAMPOS_DO_INDICE,
}

/**
 * Listagens do contrato cuja whitelist ainda não tem dono no servidor.
 *
 * Hoje são COMISSÕES (web#337), PERFIL DE CUSTO (web#335) e RECEBIMENTO
 * (web#343), herdadas pelo `sync:contract` — o contrato é copiado inteiro, e
 * quem sincroniza herda o que o front publicou desde o último sync. Todas
 * publicam `sortBy` e `pageSize`, então esta guarda as cobra como qualquer
 * listagem; nenhuma tem handler (estão em `AINDA_SEM_HANDLER`), e sem handler
 * não há `PlanoDeLista` a apontar.
 *
 * **Os dez RELATÓRIOS DE GESTÃO da `web#314` moravam aqui e SAÍRAM** — a #111
 * lhes deu handler e whitelist. O texto acima os descrevia muito depois disso,
 * e ninguém percebeu: cabeçalho de allowlist não é conferido por caso nenhum, e
 * a lista embaixo já falava outra coisa. **Quem esvaziar uma linha daqui reescreve
 * este parágrafo no mesmo PR** — dono nomeado numa lista que não o contém mais é
 * pior que dono nenhum.
 *
 * Quem fechar a dívida remove as linhas no mesmo PR — a allowlist existe para
 * dar dono à dívida, não para calá-la. Enquanto ela vive, o caso 1 abaixo
 * continua cobrando TODA listagem que não esteja aqui.
 */
const AINDA_SEM_WHITELIST: readonly string[] = [
  // IMPRESSÃO e ETIQUETAS, herdadas pelo `sync:contract` desta PR — o contrato é
  // CÓPIA e sincronizá-lo para destravar o `check:contract` traz a família
  // inteira. Sem módulo no api, todas em 501. Dono: o trilho do front.
  'ListLabelLayouts',
  // Comissões (web#337) e perfil de custo (web#335), herdadas pelo
  // `sync:contract` da FASE A do G4: sem módulo no api, todas em 501.
  // HERDADAS do `sync:contract` da FASE A do G4 (api#186). Quatro trilhos:
  // recebimento (web#343), perfil de custo (web#335), comissoes (web#337) e
  // indice de preco (web#338). O contrato e COPIA e nao se escolhe aos
  // pedacos: trazer a entrega trouxe as quatro junto. Nenhuma tem modulo nem
  // tabela no api, e todas respondem 501.
  'ListGoodsReceipts',
  // `ListPriceIndexes` SAIU desta lista neste PR: o modulo `precos` chegou, e a
  // dividade dela foi paga. A guarda logo abaixo cobra que a allowlist encolha —
  // nome ja servido que fica aqui e cobertura de mentira.
  //
  // HERDADAS do `sync:contract` da FASE C do G10 (api#163). Dois trilhos:
  // suporte da plataforma (`web#366`) e financeiro/caixa (G7, `web#340`/
  // `web#358`). São as OITO listagens das 25 operações que vieram junto — sem
  // módulo no api e sem `PlanoDeLista`, todas em 501. Dono: o trilho de acesso
  // e a issue #110/#112.
  'ListSupportGrants',
  'ListSupportGrantAudit',
  'ListFinancialTitles',
  'ListFinancialInstallments',
  'ListCashMovements',
  'ListBankAccounts',
  'ListCashRegisters',
  'ListPaymentModes',
]

/**
 * Campos que o contrato publica na whitelist e o servidor ainda NÃO serve.
 *
 * **VAZIA, e é assim que ela deve terminar todo dia.** Quem morava aqui era
 * `workName`, nas duas listagens de documento: o contrato o publicava desde a
 * `web#306` (a obra no documento) e não havia coluna para ele. A
 * `0055_obra_no_documento.sql` criou `quotes.work_id` e `orders.work_id` com FK
 * COMPOSTA para `works`, o `LEFT JOIN works` entrou nas duas consultas e a linha
 * entrou nos dois `MapaDeCampos` — a promessa passou a ser cumprida, e a lista
 * encolheu, que é o único movimento que ela deve fazer.
 *
 * O critério para voltar a crescer: campo que o contrato publica e o servidor
 * recusa. Ele fica AQUI e não vira linha no `MapaDeCampos`, porque a linha lá
 * faria `sortBy=<campo>` responder **200 ordenando por nada** — pior que o 400
 * honesto: o 400 diz que a promessa não é cumprida; o 200 mente.
 *
 * **O texto que estava aqui afirmava a ausência** ("nenhuma migração criou
 * `quotes.work_id`", com o `grep` junto) e sobreviveu à própria quitação: a
 * lista já estava vazia embaixo dele. Descrição de dívida envelhece calada — quem
 * ler o motivo sem conferir a lista conclui que há trilho a abrir, e reabre o que
 * já entrou. Ao esvaziar esta lista, o motivo sai junto.
 *
 * `tests/filtros-do-contrato.test.ts` carrega a lista irmã (`filters` além de
 * `sortBy`), com o mesmo critério.
 */
const CAMPOS_NAO_SERVIDOS: readonly string[] = []

type Listagem = { operationId: string; ordenaveis: string[] }

/**
 * As listagens do contrato com a whitelist de `sortBy` que cada descrição
 * declara. "Listagem" = `GET` que publica `pageSize`, o mesmo traço que
 * `filtros-do-contrato.test.ts` usa — e não uma lista de nomes mantida à mão.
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
    const ordem = parametros.find((p) => p.name === 'sortBy')
    if (ordem === undefined) continue
    achadas.push({
      operationId: op.operationId ?? `GET ${caminho}`,
      ordenaveis: ordenaveisDaDescricao(ordem.description ?? ''),
    })
  }
  return achadas
}

/**
 * A whitelist escrita depois de "Whitelist:" — os nomes em crase até o fim da
 * frase.
 *
 * Mesma leitura de `filtros-do-contrato.test.ts`, e o corte no travessão, no
 * ponto ou no `**` não é enfeite: as descrições SEGUEM falando de campos depois
 * de a lista acabar. A de `/api/crm/opportunities` explica que
 * `expectedValueCents` ordena e não filtra; a de `/api/works` cita `WorkDto` e
 * `partnerName` por três parágrafos. Um parser guloso cobraria do servidor
 * justamente os nomes que a frase está EXCLUINDO.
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

const listagens = listagensDoContrato(readFileSync(CONTRATO, 'utf8'))

describe('1. a guarda alcança TODAS as listagens (a guarda se guarda)', () => {
  it('acha as treze listagens do contrato', () => {
    // Piso de leitura: se o formato mudar e a extração parar de casar, ela acha
    // zero, o `it.each` abaixo não roda caso nenhum e o arquivo fica verde para
    // sempre medindo nada. É o defeito que `procedencia.test.ts` já pagou.
    expect(listagens.length, 'nenhuma listagem achada no contrato').toBeGreaterThanOrEqual(13)
  })

  it('toda listagem do contrato tem entrada no índice deste arquivo', () => {
    // Sem este caso, operação de listagem nova entra no contrato e sai da
    // cobrança sem ninguém notar — o mapa dela nunca é comparado com nada.
    const fora = listagens
      .map((l) => l.operationId)
      .filter((id) => MAPA_DO_SERVIDOR[id] === undefined)
      .filter((id) => !AINDA_SEM_WHITELIST.includes(id))
      .sort()
    expect(
      fora,
      'Listagem no contrato sem entrada em `MAPA_DO_SERVIDOR`. Aponte a operação ' +
        'para a constante que o `PlanoDeLista` dela entrega em `campos`.',
    ).toEqual([])
  })

  it('a allowlist não guarda dívida já paga nem operação que sumiu', () => {
    // Duas formas de a allowlist envelhecer calada, e as duas fazem cobertura de
    // mentira: a operação ganhou whitelist e ninguém tirou a linha daqui (e aí
    // ela deixou de ser conferida sem que nada reprovasse), ou o caminho saiu do
    // contrato e a entrada virou órfã.
    const conhecidas = new Set(listagens.map((l) => l.operationId))
    const paga = AINDA_SEM_WHITELIST.filter((id) => MAPA_DO_SERVIDOR[id] !== undefined)
    expect(paga, 'entrada em AINDA_SEM_WHITELIST que JÁ tem mapa — remova a linha').toEqual([])

    const orfas = AINDA_SEM_WHITELIST.filter((id) => !conhecidas.has(id))
    expect(orfas, 'entrada em AINDA_SEM_WHITELIST para operação que sumiu do contrato').toEqual([])
  })

  it('o índice não guarda operação que o contrato não conhece mais', () => {
    // O espelho: caminho removido do contrato deixa entrada órfã aqui, e uma
    // entrada órfã é uma comparação que nunca reprova — cobertura de mentira.
    const conhecidas = new Set(listagens.map((l) => l.operationId))
    const orfas = Object.keys(MAPA_DO_SERVIDOR)
      .filter((id) => !conhecidas.has(id))
      .sort()
    expect(orfas, 'entrada no índice para operação que sumiu do contrato').toEqual([])
  })

  it('toda listagem declara a whitelist na descrição', () => {
    // Lista vazia aqui não é "recurso sem campos ordenáveis": é a frase do
    // contrato que deixou de ser parseável, ou uma operação que voltou a
    // publicar `sortBy` sem dizer por qual campo dá para ordenar. Sem este caso,
    // a comparação de §2 exigiria mapa VAZIO do servidor — vermelho no lugar
    // errado, culpando o módulo por um buraco do contrato.
    const mudas = listagens.filter((l) => l.ordenaveis.length === 0).map((l) => l.operationId)
    expect(
      mudas,
      'Operação publica `sortBy` e a descrição não diz a whitelist (ou o texto ' +
        'mudou de forma e a leitura parou de casar "Whitelist:"). Isso é PR no ' +
        '`cabinet-erp-web` — o contrato é dono da frase.',
    ).toEqual([])
  })
})

describe('2. mapa do servidor = whitelist do contrato, nos DOIS sentidos', () => {
  it.each(listagens.filter((l) => MAPA_DO_SERVIDOR[l.operationId] !== undefined))(
    '$operationId',
    ({ operationId, ordenaveis }) => {
      const servidos = Object.keys(MAPA_DO_SERVIDOR[operationId] as MapaDeCampos).sort()
      const publicados = [...ordenaveis].sort()

      // As duas metades separadas, e não um `toEqual` só, porque elas falham por
      // motivos opostos e o consertos é em repositórios diferentes:
      //
      // - servido e NÃO publicado → a tela não sabe pedir, e o campo entra na
      //   consulta sem estar no contrato. Conserto: tirar do `MapaDeCampos`
      //   daqui, ou publicar por PR no front.
      // - publicado e NÃO servido → é o defeito da `web#280`/`api#69`: o
      //   contrato promete `sortBy=customerName` e o servidor responde 400 com a
      //   whitelist velha na mensagem. Conserto: neste repositório, no mapa.
      const aMais = servidos.filter((c) => !publicados.includes(c))
      const aMenos = publicados
        .filter((c) => !servidos.includes(c))
        .filter((c) => !CAMPOS_NAO_SERVIDOS.includes(`${operationId}.${c}`))

      expect(
        aMais,
        `${operationId}: o servidor ordena por campo que o contrato NÃO publica. ` +
          'A tela não tem como saber que ele existe, e ele já entra na consulta.',
      ).toEqual([])
      expect(
        aMenos,
        `${operationId}: o contrato promete ordenar por campo que o servidor recusa ` +
          'com 400. A promessa está publicada e não é cumprida.',
      ).toEqual([])
    },
  )
})

describe('3. a leitura sabe reprovar (falsificada com contratos de mentira)', () => {
  const spec = (parametros: unknown[]) =>
    JSON.stringify({
      paths: { '/api/coisas': { get: { operationId: 'ListCoisas', parameters: parametros } } },
    })

  it('operação sem `pageSize` não é listagem', () => {
    expect(listagensDoContrato(spec([{ name: 'sortBy', description: 'Whitelist: `a`.' }]))).toEqual(
      [],
    )
  })

  it('listagem sem `sortBy` fica de fora — não há whitelist a comparar', () => {
    expect(listagensDoContrato(spec([{ name: 'pageSize' }]))).toEqual([])
  })

  it('lê a whitelist e para no travessão, no ponto e no `**`', () => {
    expect(
      ordenaveisDaDescricao('Whitelist: `name`, `sort` — `active` fica de fora por ora.'),
    ).toEqual(['name', 'sort'])
    expect(
      ordenaveisDaDescricao('Whitelist: `code`, `active`. Ficam de fora `brandName`.'),
    ).toEqual(['code', 'active'])
    expect(
      ordenaveisDaDescricao('Whitelist: `dueDate`, `kind`. **NÃO é a mesma de `filters`.**'),
    ).toEqual(['dueDate', 'kind'])
  })

  it('não confunde a frase do `filters` com a do `sortBy`', () => {
    // Marcadores diferentes de propósito ("Whitelist deste recurso:" é do
    // filtro). Se esta leitura casasse com a do filtro, `/api/works` passaria a
    // ser cobrado pela lista errada — e as duas divergem lá por decisão escrita.
    expect(ordenaveisDaDescricao('Whitelist deste recurso: `a`, `b`. Campo fora é 400.')).toEqual(
      [],
    )
  })

  it('descrição sem a frase devolve lista vazia — e §1 reprova isso', () => {
    expect(ordenaveisDaDescricao('Proposto. Ordenação da listagem.')).toEqual([])
  })
})
