/**
 * OPERAÇÃO DO CONTRATO SEM HANDLER RESPONDE 501 — E NADA REPROVAVA.
 *
 * `fastify-openapi-glue` registra TODA operação do contrato. A que não acha
 * handler no mapa de `src/core/http/servidor.ts` cai no `operationResolver` e
 * responde **501**. Isso é melhor que 404 (o caminho existe no contrato, o
 * backend é que não chegou nele) — mas até aqui era MUDO: nenhum caso da bateria
 * afirmava nada sobre a cobertura, e a suíte inteira ficava verde com rota morta.
 *
 * Medido em 2026-08-20: as três rotas de contato de parceiro
 * (`/api/partners/{partnerId}/contacts`) ficaram em 501 entre o `sync:contract`
 * do bloco 2 e a #49, com 519 casos passando. O tripwire que devia ter cobrado
 * afirmava a AUSÊNCIA de uma forma específica (`contacts` dentro dos schemas
 * `Partner*`); o contrato publicou a mesma capacidade como sub-recurso, a
 * afirmação seguiu verdadeira, e a dívida ficou calada.
 *
 * **Guarda que afirma ausência só pega a mudança que ela antecipou.** O que não
 * falha é o padrão que este repo já usa duas vezes — DESCOBRIR a lista e cobrar
 * cobertura de cada item achado: `tests/papeis.test.ts` varre o contrato e exige
 * linha na matriz; o caso de RLS em `tests/isolamento.test.ts` descobre as
 * tabelas no catálogo do Postgres e exige o pacote. Aqui a lista é o próprio
 * `contracts/openapi-v1.json`.
 *
 * ## DUAS medições, e elas se guardam uma à outra
 *
 * 1. **O mapa × o contrato** (`operacoesSemHandler`): as chaves dos `rotasDe*()`
 *    contra os `operationId` do contrato. É DADO, não texto — casar `operationId`
 *    por expressão regular sobre `servidor.ts` teria o defeito de presença que
 *    `tests/procedencia.test.ts` documenta: no dia em que a expressão parasse de
 *    casar, ela acharia zero handler e sairia verde para sempre.
 * 2. **A sonda HTTP**: cada operação do contrato é batida DE VERDADE, e nenhuma
 *    pode responder 501 fora da allowlist.
 *
 * O mapa deste arquivo é montado a partir das MESMAS funções que o
 * `servidor.ts` usa, mas a lista de funções é uma segunda cópia — e é a sonda
 * que impede essa cópia de mentir, nos dois sentidos:
 *
 *   módulo que entre no `servidor.ts` e não aqui → a medição 1 acusa "sem
 *   handler" e fica VERMELHA (é preciso vir editar este arquivo);
 *   módulo que entre aqui e não no `servidor.ts` → a medição 1 fica satisfeita,
 *   mas a rota responde 501 de verdade e a medição 2 fica VERMELHA.
 *
 * Nenhuma das duas pode ser apagada por parecer redundante: **a medição 1 é a
 * principal**, porque a validação de schema do contrato responde 400 ANTES do
 * handler — uma operação de escrita sem handler pode sair 400 na sonda e não
 * 501. A sonda não substitui o diff; ela prova que o mapa corresponde às rotas
 * que o glue registrou.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rotasDeAutenticacao } from '../src/core/auth/rotas.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { rotasDeAtividades } from '../src/modules/atividades/rotas.ts'
import { rotasDeLookups } from '../src/modules/catalogo/lookups.ts'
import { rotasDeCatalogo } from '../src/modules/catalogo/rotas.ts'
import { rotasDeComissoes } from '../src/modules/comissoes/rotas.ts'
import { rotasDeCompras } from '../src/modules/compras/rotas.ts'
import { rotasDeOportunidades } from '../src/modules/crm/oportunidades.ts'
import { rotasDePerdas } from '../src/modules/crm/perdas.ts'
import { rotasDeCrm } from '../src/modules/crm/rotas.ts'
import { rotasDeDashboard } from '../src/modules/dashboard/rotas.ts'
import { rotasDeEntrega } from '../src/modules/entrega/rotas.ts'
import { rotasDeDepositos } from '../src/modules/estoque/depositos.ts'
import { rotasDeEstoque } from '../src/modules/estoque/rotas.ts'
import { rotasDeSaldos } from '../src/modules/estoque/saldos.ts'
import { rotasDeImpressao } from '../src/modules/impressao/rotas.ts'
import { rotasDeObras } from '../src/modules/obras/rotas.ts'
import { rotasDeOrcamento } from '../src/modules/orcamento/rotas.ts'
import { rotasDePagamento } from '../src/modules/pagamento/rotas.ts'
import { rotasDePapeis } from '../src/modules/papeis/rotas.ts'
import { rotasDeParceiros } from '../src/modules/parceiros/rotas.ts'
import { rotasDePessoas } from '../src/modules/pessoas/rotas.ts'
import { rotasDePlanner } from '../src/modules/planner/rotas.ts'
import { rotasDePerfisDeCusto } from '../src/modules/precos/perfis.ts'
import { rotasDePrecos } from '../src/modules/precos/rotas.ts'
import { rotasDeRelatorios } from '../src/modules/relatorios/rotas.ts'
import { rotasDeSaude } from '../src/modules/saude/rotas.ts'
import { rotasDeServicos } from '../src/modules/servicos/rotas.ts'
import { rotasDeTarefas } from '../src/modules/tarefas/rotas.ts'
import { rotasDeVendas } from '../src/modules/vendas/rotas.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

/**
 * As operações que este servidor AINDA NÃO implementa, de propósito e com dono.
 *
 * A lista contém apenas dívidas nomeadas — hoje as de recebimento, comissões e
 * perfil de custo, herdadas pelo `sync:contract` da FASE A do G4. **As 14 de
 * COMPRAS saíram na api#162**, que lhes deu handler.
 * Ela deve **encolher, nunca crescer em silêncio**. Nome só entra aqui
 * com o porquê e o número da issue no commit que o acrescenta — a lista existe
 * para tornar a dívida NOMEADA, não para calar a guarda.
 *
 * Os dois sentidos são conferidos: nome que não existe no contrato reprova
 * (lixo de renomeação), e nome JÁ implementado reprova pedindo que saia daqui.
 * Implementar a rota e esquecer de tirar o nome é vermelho — que é o ponto.
 *
 * Repare no que NÃO justifica entrada aqui: a entrada "por baixo" (regra e
 * migração antes da rota) é padrão declarado do repo, mas naquele caso o
 * contrato ainda não publicou a operação, e o que não está publicado não aparece
 * nesta varredura. Operação publicada e sem handler é sempre dívida.
 */
const AINDA_SEM_HANDLER: readonly string[] = [
  // IMPRESSÃO e ETIQUETAS, herdadas pelo `sync:contract` desta PR: o contrato é
  // CÓPIA e não se escolhe aos pedaços, e sincronizá-lo para destravar o
  // `check:contract` trouxe a família inteira. Nenhuma tem módulo nem tabela no
  // api, e as oito respondem 501. Dono: o trilho que as publicou no front.
  'ListLabelLayouts',
  'CreateLabelLayout',
  'GetLabelLayout',
  'UpdateLabelLayout',
  'PrintProductLabels',
  // COMISSÕES (web#337) e PERFIL DE CUSTO (web#335), herdadas pelo
  // `sync:contract` da FASE A do G4. O contrato é cópia e não se escolhe aos
  // pedaços: trazer a entrega trouxe as duas famílias junto. Nenhuma tem
  // módulo ou tabela no api.
  // HERDADAS do `sync:contract` da FASE A do G4 (api#186). Quatro trilhos:
  // recebimento (web#343), perfil de custo (web#335), comissoes (web#337) e
  // indice de preco (web#338). O contrato e COPIA e nao se escolhe aos
  // pedacos: trazer a entrega trouxe as quatro junto. Nenhuma tem modulo nem
  // tabela no api, e todas respondem 501.
  'CheckGoodsReceipt',
  'CreateGoodsReceipt',
  'GetGoodsReceipt',
  'ListGoodsReceipts',
  'PostGoodsReceipt',
  'UpdateGoodsReceipt',
  // HERDADAS do `sync:contract` da FASE C do G10 (api#163) — **25 operações de
  // DOIS trilhos**, e é a quarta vez que esta lista cresce pelo mesmo motivo: o
  // contrato é CÓPIA e não se escolhe aos pedaços. Sincronizá-lo para publicar
  // `PrintOrder` e as duas do timbre trouxe a família inteira das outras duas.
  //
  // CICLO DE CREDENCIAL e SUPORTE DA PLATAFORMA (`web#366`). Sem módulo e sem
  // tabela: varredura em `schema.gerado.ts` não acha `grant`/`support`/
  // `credential`/`token`. Dono: o trilho de acesso.
  'AuthForgotPassword',
  'AuthCredentialToken',
  'AuthSetPassword',
  'InviteEmployee',
  'ListSupportGrants',
  'OpenSupportGrant',
  'GetSupportGrant',
  'RevokeSupportGrant',
  'ListSupportGrantAudit',
  // FINANCEIRO e CAIXA (G7, `web#340`/`web#358`). **Estas TÊM tabela** — a fase
  // A do G7 criou `financial_titles`, `financial_installments`,
  // `financial_settlements`, `cash_movements`, `cash_transfers`,
  // `bank_accounts`, `cash_registers` e `payment_modes`. O que falta é o módulo,
  // e é por isso que elas ganharam linha em `ENTIDADES` e em `classificacao.ts`
  // enquanto as de suporte, sem tabela, não ganharam. Dono: issue #110/#112.
  'ListFinancialTitles',
  'CreateFinancialTitle',
  'GetFinancialTitle',
  'UpdateFinancialTitle',
  'CancelFinancialTitle',
  'ListFinancialInstallments',
  'SettleInstallment',
  'SettleBatch',
  'ListCashMovements',
  'CreateCashMovement',
  'ReconcileCashMovement',
  'CreateCashTransfer',
  'ListBankAccounts',
  'ListCashRegisters',
  'ListPaymentModes',
  // MULTIEMPRESA, VÍNCULOS e o REAGENDAR DO GANTT, herdados pelo `sync:contract`
  // desta PR (`web#374`, `#395`). `/api/tenants` é o CRUD da empresa e
  // `ListEmployeeLinks` a leitura dos vínculos dela — as duas famílias mexem em
  // tabelas que JÁ existem (`tenants`, `employee_company`), e o que falta é a
  // porta. `ReschedulePlanItem` é a PRIMEIRA escrita do planner, que até aqui só
  // publicava leitura.
  //
  // `ResetEmployeePassword` SAIU desta lista neste commit: o handler chegou, e
  // nome já servido que fica aqui é cobertura de mentira — a guarda logo abaixo
  // cobra que a allowlist encolha.
  'CreateTenant',
  'GetTenant',
  'ListEmployeeLinks',
  'ListTenants',
  'ReschedulePlanItem',
  'UpdateTenant',
]

const CONTRATO = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')

/** Um id que não existe, para as operações com `{param}` no caminho. */
const ID_INEXISTENTE = '00000000-0000-0000-0000-000000000000'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

type Operacao = {
  operationId: string
  metodo: string
  caminho: string
  /** Os parâmetros de QUERY obrigatórios — ver `queryDaSonda`. */
  queryObrigatoria?: ParametroDeQuery[]
}

type ParametroDeQuery = {
  nome: string
  tipo?: string | undefined
  formato?: string | undefined
  enumerado?: string[] | undefined
}

const METODOS = ['get', 'post', 'put', 'patch', 'delete'] as const

/** Toda operação declarada — `/api`, `/auth` e `/health`, sem exceção. */
function operacoesDoContrato(especificacao: string): Operacao[] {
  const spec = JSON.parse(especificacao) as {
    paths: Record<
      string,
      Record<
        string,
        {
          operationId?: string
          parameters?: Array<{
            name: string
            in: string
            required?: boolean
            schema?: { type?: string; format?: string; enum?: string[] }
          }>
        }
      >
    >
  }
  return Object.entries(spec.paths).flatMap(([caminho, item]) =>
    METODOS.filter((metodo) => item[metodo]).map((metodo) => ({
      caminho,
      metodo,
      operationId: item[metodo]?.operationId ?? `${metodo.toUpperCase()} ${caminho}`,
      queryObrigatoria: (item[metodo]?.parameters ?? [])
        .filter((p) => p.in === 'query' && p.required === true)
        .map((p) => ({
          nome: p.name,
          tipo: p.schema?.type,
          formato: p.schema?.format,
          enumerado: p.schema?.enum,
        })),
    })),
  )
}

/**
 * A REGRA, sobre dados — não sobre o disco nem sobre o servidor de verdade, para
 * que os modos de reprovar sejam exercíveis com mapas de mentira.
 */
function operacoesSemHandler(
  operacoes: readonly Operacao[],
  mapa: ReadonlySet<string>,
  allowlist: readonly string[] = [],
): string[] {
  return operacoes
    .map((o) => o.operationId)
    .filter((id) => !mapa.has(id) && !allowlist.includes(id))
    .sort()
}

/** Nome na allowlist que o contrato não declara — lixo de renomeação. */
function allowlistForaDoContrato(
  operacoes: readonly Operacao[],
  allowlist: readonly string[],
): string[] {
  const declaradas = new Set(operacoes.map((o) => o.operationId))
  return allowlist.filter((id) => !declaradas.has(id)).sort()
}

/** Nome na allowlist que JÁ tem handler — a lista tem de encolher. */
function allowlistJaImplementada(
  mapa: ReadonlySet<string>,
  allowlist: readonly string[],
): string[] {
  return allowlist.filter((id) => mapa.has(id)).sort()
}

/**
 * O mesmo mapa que `construirServidor` monta, a partir das MESMAS funções.
 *
 * O `pool` só é capturado pelos closures — nenhuma função abre conexão para
 * devolver as próprias chaves —, então esta parte roda sem banco. Quem prova
 * que esta cópia não divergiu do `servidor.ts` é a sonda HTTP.
 */
function mapaDeHandlers(pool: Pool): Set<string> {
  return new Set(
    Object.keys({
      ...rotasDeSaude(pool),
      ...rotasDeRelatorios(),
      ...rotasDePagamento(),
      ...rotasDeAutenticacao(pool),
      ...rotasDeCatalogo(),
      ...rotasDeLookups(),
      ...rotasDeEstoque(),
      ...rotasDePapeis(),
      ...rotasDeDepositos(),
      ...rotasDeSaldos(),
      ...rotasDeServicos(),
      ...rotasDePrecos(),
      ...rotasDePerfisDeCusto(),
      ...rotasDeParceiros(),
      ...rotasDeObras(),
      ...rotasDeImpressao(),
      ...rotasDeOrcamento(),
      ...rotasDeTarefas(),
      ...rotasDeCrm(),
      ...rotasDeOportunidades(),
      ...rotasDePerdas(),
      ...rotasDePessoas(pool),
      ...rotasDePlanner(),
      ...rotasDeVendas(),
      ...rotasDeEntrega(),
      ...rotasDeCompras(),
      ...rotasDeComissoes(),
      ...rotasDeAtividades(),
      ...rotasDeDashboard(),
    }),
  )
}

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string
let operacoes: Operacao[]
let mapa: Set<string>

beforeAll(async () => {
  operacoes = operacoesDoContrato(readFileSync(CONTRATO, 'utf8'))
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  mapa = mapaDeHandlers(banco.runtime)
  // A sonda entra como `owner`, e isso não é conforto: com `admin`, uma escrita
  // em família de papel `owner` (`/api/projects`, `/api/dashboard`) sairia 403 na
  // BORDA, antes do handler, e mascararia exatamente o 501 que se procura.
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

describe('1. toda operação do contrato tem handler', () => {
  it('nenhuma operação fica sem handler — a que ficar é NOMEADA aqui', () => {
    const orfas = operacoesSemHandler(operacoes, mapa, AINDA_SEM_HANDLER)
    expect(
      orfas,
      `Operação publicada no contrato e sem handler no mapa de \`src/core/http/servidor.ts\`. ` +
        `Ela responde 501 e nenhuma outra parte da bateria percebe. Ou implemente o handler, ` +
        `ou acrescente o nome a AINDA_SEM_HANDLER neste arquivo, no MESMO commit, com a issue ` +
        `no texto do commit — a allowlist existe para dar dono à dívida, não para calá-la.`,
    ).toEqual([])
  })

  it('a varredura leu o contrato de verdade — 78 operações, não zero', () => {
    // Sem este piso, o dia em que `paths` mudar de forma a guarda acha zero
    // operação, "nenhuma órfã" fica verde para sempre, e ninguém descobre. É o
    // modo de falha que `tests/procedencia.test.ts` já pagou uma vez.
    expect(operacoes.length).toBeGreaterThanOrEqual(70)
    expect(mapa.size).toBeGreaterThanOrEqual(70)
    // `/auth` e `/health` NÃO são exceção: as oito passam pelo mesmo mapa
    // (`rotasDeAutenticacao` e `rotasDeSaude` são espalhados em `manipuladores`),
    // então não há lista de exclusão a manter — e rota de sessão nova entra na
    // cobrança como qualquer outra.
    for (const id of ['AuthLogin', 'AuthLogout', 'Health', 'HealthDb']) {
      expect(mapa.has(id), `${id} devia estar no mapa`).toBe(true)
    }
  })
})

describe('2. a allowlist encolhe, nunca cresce em silêncio', () => {
  it('só nomeia operação que o contrato declara', () => {
    expect(
      allowlistForaDoContrato(operacoes, AINDA_SEM_HANDLER),
      'Nome em AINDA_SEM_HANDLER que não existe no contrato — sobra de renomeação. ' +
        'Allowlist com nome morto silencia a operação NOVA que herdar aquele nome.',
    ).toEqual([])
  })

  it('não guarda operação que já foi implementada', () => {
    expect(
      allowlistJaImplementada(mapa, AINDA_SEM_HANDLER),
      'A operação ganhou handler e o nome continua em AINDA_SEM_HANDLER. Tire-o no ' +
        'mesmo commit: enquanto ele estiver aí, a operação pode voltar a ficar sem ' +
        'handler e a guarda não vai reclamar.',
    ).toEqual([])
  })
})

describe('3. a sonda: cada operação é batida de verdade', () => {
  it('nenhuma responde 501 fora da allowlist', async () => {
    // SEQUENCIAL, e não `Promise.all`: todas as sondas usam o MESMO cookie, e a
    // sessão é `rolling` — cada request atualiza a mesma linha de `sessions`,
    // dentro da transação que a borda abre. Em paralelo, 78 requests disputam
    // essa linha com um pool de 10 conexões e o conjunto trava: quem tem conexão
    // espera o lock, quem tem o lock espera conexão. Medido: passa de 6 minutos e
    // estoura o timeout. Em série a bateria inteira leva segundos.
    const mudas: string[] = []
    for (const op of operacoes) {
      const status = await sondar(op)
      if (status === 501 && !AINDA_SEM_HANDLER.includes(op.operationId)) {
        mudas.push(`${op.metodo.toUpperCase()} ${op.caminho} (${op.operationId}) → ${status}`)
      }
    }
    mudas.sort()

    expect(
      mudas,
      'Operação registrada pelo glue e sem handler: ela responde 501 ao cliente. ' +
        'Se a medição 1 (mapa × contrato) passou e esta falhou, a lista de módulos ' +
        'DESTE arquivo divergiu da de `src/core/http/servidor.ts`.',
    ).toEqual([])
  })

  it('cada nome da allowlist ainda NÃO é servido', async () => {
    // Sem isto, a allowlist viraria depósito: nome que não corresponde mais a uma
    // rota muda ficaria lá para sempre, e o próximo a ler acharia que há dívida
    // onde não há.
    //
    // **Aceita 501 OU 4xx, e a frouxidão é medida, não preguiça.** Esta sonda bate
    // sem querystring, e o 501 do `operationResolver` só existe DEPOIS da
    // validação: dez das treze operações desta lista (os relatórios da web#314)
    // exigem `from`/`month` e respondem **400 antes de chegar ao handler**. Cobrar
    // 501 delas acusaria as dez todo dia, por um motivo que não é o desta guarda.
    //
    // É a mesma cegueira que `tests/inventario-de-501.test.ts` existe para cobrir:
    // lá a querystring mínima é GERADA do próprio contrato e calibrada contra um
    // espelho (87/87 alcançam o handler), e é lá que "responde 501 de verdade" é
    // medido com rigor. Aqui basta o sinal grosso: **2xx significa servida**, e
    // servida é o que esta lista não pode conter.
    for (const id of AINDA_SEM_HANDLER) {
      const op = operacoes.find((o) => o.operationId === id)
      expect(op, `${id} não está no contrato`).toBeDefined()
      const status = await sondar(op as Operacao)
      expect(
        status,
        `${id} JÁ É SERVIDA (${status}) — a dívida foi paga, remova a linha`,
      ).toBeGreaterThanOrEqual(400)
    }
  })
})

describe('4. a guarda sabe reprovar (falsificada com mapas de mentira)', () => {
  const inventadas: Operacao[] = [
    { operationId: 'ListWorks', metodo: 'get', caminho: '/api/works' },
    { operationId: 'CreateWork', metodo: 'post', caminho: '/api/works' },
  ]

  it('acusa a operação sem handler, pelo NOME', () => {
    expect(operacoesSemHandler(inventadas, new Set(['ListWorks']))).toEqual(['CreateWork'])
  })

  it('a allowlist cala aquele nome, e SÓ aquele', () => {
    expect(operacoesSemHandler(inventadas, new Set(), ['CreateWork'])).toEqual(['ListWorks'])
  })

  it('acusa nome de allowlist que o contrato não declara', () => {
    expect(allowlistForaDoContrato(inventadas, ['RotaQueSumiu', 'ListWorks'])).toEqual([
      'RotaQueSumiu',
    ])
  })

  it('acusa nome de allowlist que já tem handler', () => {
    expect(allowlistJaImplementada(new Set(['ListWorks']), ['ListWorks', 'CreateWork'])).toEqual([
      'ListWorks',
    ])
  })

  it('o coletor lê método E caminho, não só o nome', () => {
    const spec = JSON.stringify({
      paths: {
        '/api/coisas': { get: { operationId: 'ListCoisas' }, post: { operationId: 'CreateCoisa' } },
        // `parameters` no nível do caminho não é operação, e entrar como uma
        // faria a guarda cobrar handler para algo que não é rota.
        '/api/coisas/{id}': { parameters: [], put: { operationId: 'UpdateCoisa' } },
      },
    })
    // `queryObrigatoria` vazia nas três: nenhuma declara parâmetro `required`.
    // A lista vem SEMPRE, e não `undefined` quando vazia — ausência e vazio
    // leriam igual aqui e diferente no `queryDaSonda`.
    expect(operacoesDoContrato(spec)).toEqual([
      { caminho: '/api/coisas', metodo: 'get', operationId: 'ListCoisas', queryObrigatoria: [] },
      { caminho: '/api/coisas', metodo: 'post', operationId: 'CreateCoisa', queryObrigatoria: [] },
      {
        caminho: '/api/coisas/{id}',
        metodo: 'put',
        operationId: 'UpdateCoisa',
        queryObrigatoria: [],
      },
    ])
  })
})

/**
 * Um valor qualquer que PASSA no schema do parâmetro.
 *
 * Não precisa fazer sentido de negócio: a sonda não mede resposta, mede se a
 * requisição CHEGA ao handler. Precisa só passar pela validação.
 */
function valorDaSonda(p: ParametroDeQuery): string {
  if (p.enumerado?.[0] !== undefined) return p.enumerado[0]
  if (p.tipo === 'integer' || p.tipo === 'number') return '1'
  if (p.tipo === 'boolean') return 'false'
  if (p.formato === 'date') return '2026-01-01'
  if (p.formato === 'date-time') return '2026-01-01T00:00:00Z'
  if (p.formato === 'uuid') return ID_INEXISTENTE
  return 'x'
}

/** A query mínima que faz a requisição atravessar a validação de schema. */
function queryDaSonda(op: Operacao): string {
  const obrigatorios = op.queryObrigatoria ?? []
  if (obrigatorios.length === 0) return ''
  return `?${obrigatorios.map((p) => `${p.nome}=${encodeURIComponent(valorDaSonda(p))}`).join('&')}`
}

/**
 * Bate na operação e devolve o status.
 *
 * Sem corpo: escrita com corpo obrigatório sai **400** na validação do contrato,
 * antes do handler — e é por isso que a sonda não substitui o diff do mapa. O
 * que ela mede sem ambiguidade é o 501, que só existe quando o glue não achou
 * handler.
 *
 * **A QUERY obrigatória vai junto, e isso fechou um buraco medido.** Enquanto a
 * sonda mandava só o caminho, operação com parâmetro `required` em query saía
 * **400 na validação, antes do handler** — e um 400 é indistinguível de "chegou
 * ao handler e foi recusado". Os dez relatórios (web#310) entraram exatamente
 * assim: `from` e `to` obrigatórios, 400 na sonda, e a guarda não conseguia
 * provar o 501 que a allowlist afirma. O corpo continua fora de propósito: ali o
 * 400 é do schema do CORPO, e inventar corpo válido para toda escrita seria
 * reimplementar a validação dentro do teste.
 *
 * `AuthLogout` ganha sessão PRÓPRIA: sondado com o cookie compartilhado, ele
 * destruiria a sessão e todas as operações seguintes responderiam 401 — 501
 * mascarado por 401, que é o oposto do que este arquivo existe para medir.
 */
async function sondar(op: Operacao): Promise<number> {
  const url = op.caminho.replace(/\{[^}]+\}/g, ID_INEXISTENTE) + queryDaSonda(op)
  const cabecalho = op.operationId === 'AuthLogout' ? await entrar() : cookie
  const r = await app.inject({
    method: op.metodo.toUpperCase() as 'GET',
    url,
    headers: { cookie: cabecalho },
  })
  return r.statusCode
}
