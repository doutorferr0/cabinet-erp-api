/**
 * A ESCRITA das listas de apoio — `criarLookup`/`atualizarLookup`.
 *
 * Os blocos 1 a 3 batem DIRETO nas funções, sem HTTP — herança de terem entrado
 * antes de o contrato declarar as rotas, e que ficou de propósito: é o que
 * carrega risco e não depende do contrato (o vocabulário fechado de `kind`, a
 * normalização do nome — a MESMA da busca `q` —, o 409 que espelha o índice
 * parcial da `0022`, `kind` imutável na edição, e que a garantia do nome único é
 * do BANCO e não deste arquivo). Com o Postgres de verdade e com a identidade de
 * RUNTIME, que é a que a aplicação usa.
 *
 * A última fatia ERA a fiação que faltava — um caso que ficava vermelho no dia em
 * que o contrato ganhasse as operações. Ele cumpriu o papel: reprovou no
 * `sync:contract` do `cabinet-erp-web#252`, e no lugar dele nasceu o bloco 4, que
 * exercita as duas rotas por HTTP. A regra continua fora do handler, e é por isso
 * que os blocos 1 a 3 não precisaram mudar de forma.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { protegerSenha } from '../src/core/auth/senha.ts'
import type { ErroHttp } from '../src/core/http/problema.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import {
  atualizarLookup,
  type CorpoDeLookup,
  criarLookup,
  KINDS,
  rotasDeLookups,
} from '../src/modules/catalogo/lookups.ts'
import { type Banco, subirBanco, vincular } from './apoio/banco.ts'

let banco: Banco
/**
 * Um cliente do pool de RUNTIME, fora de transação e sem `app.current_tenant`.
 * Legítimo aqui: `catalog_lookups` é da ORGANIZAÇÃO — não tem `tenant_id`, não
 * tem política, não há empresa a declarar. Em produção estas funções rodam
 * dentro da transação que a borda abriu; o que muda é o cerco em volta, não o
 * comportamento delas.
 */
let cliente: PoolClient

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SENHA = 'senha-de-teste-123'

let app: FastifyInstance
/**
 * `operator-full` — o papel que a matriz exige para escrever em
 * `/api/catalog-lookups` desde a issue #66. Era `admin`, e era herança: a linha
 * nasceu fechada sem escrita no contrato e ninguém a abriu quando a escrita
 * chegou. Lista de apoio é do GRUPO (tabela sem `tenant_id`), que é o critério
 * de `operator-full`, o mesmo de produto e variante.
 */
let cookieEscritor: string
/** `operator-sales`, o degrau imediatamente abaixo. É a recusa que interessa. */
let cookieAbaixo: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  cliente = await banco.runtime.connect()
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  const hash = await protegerSenha(SENHA)
  const pessoa = async (papel: string): Promise<string> => {
    const { rows } = await banco.dono.query<{ id: string; email: string }>(
      `INSERT INTO employees (email, name, password_hash, must_change_password)
       VALUES ($1, $2, $3, false) RETURNING id, email`,
      [`${papel}-${randomUUID().slice(0, 8)}@cabinet.test`, `Pessoa ${papel}`, hash],
    )
    const nova = rows[0]
    if (!nova) throw new Error(`seed não devolveu ${papel}`)
    const empresa = banco.cenario.abacaxi
    await comEmpresa(banco.dono, empresa, async (c) => {
      await vincular(c, empresa, nova.id, papel)
    })
    return entrar(nova.email)
  }
  cookieEscritor = await pessoa('operator-full')
  cookieAbaixo = await pessoa('operator-sales')
  await trocarPara(cookieEscritor, banco.cenario.abacaxi)
  await trocarPara(cookieAbaixo, banco.cenario.abacaxi)
}, 120_000)

afterAll(async () => {
  await app?.close()
  cliente?.release()
  await banco?.encerrar()
})

async function entrar(email: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: SENHA },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

async function trocarPara(cookie: string, empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

/** Nome irrepetível por caso: o índice único é global, e a bateria não se atrapalha. */
let contador = 0
function nomeNovo(base = 'Alumini'): string {
  contador += 1
  return `${base} ${contador}`
}

async function criar(corpo: CorpoDeLookup): Promise<Record<string, unknown>> {
  return criarLookup(cliente, corpo)
}

/** A recusa que se espera, como objeto — `expect().rejects` esconde o `status`. */
async function recusa(acao: Promise<unknown>): Promise<ErroHttp> {
  try {
    await acao
  } catch (erro) {
    return erro as ErroHttp
  }
  throw new Error('a escrita passou, e devia ter sido recusada')
}

describe('1. o que a inclusão aceita', () => {
  it('grava e devolve o DTO do contrato — e `code` fica nulo, porque é do legado', async () => {
    const nome = nomeNovo('Müller Iluminação')
    const criada = await criar({ kind: 'MARCA', name: nome, active: true })

    expect(criada).toMatchObject({ kind: 'MARCA', name: nome, active: true })
    expect(criada.id).toEqual(expect.any(String))
    // Os quatro campos do `CatalogLookupDto`, e nada além: `sort_order` e `code`
    // existem na tabela e não no DTO.
    expect(Object.keys(criada).sort()).toEqual(['active', 'id', 'kind', 'name'])

    const { rows } = await cliente.query<{ code: string | null }>(
      'SELECT code FROM catalog_lookups WHERE id = $1',
      [criada.id],
    )
    expect(rows[0]?.code).toBeNull()
  })

  it('espaço em volta do nome não vira dado — o combo não mostra o que não se vê', async () => {
    const criada = await criar({ kind: 'MARCA', name: `  ${nomeNovo()}  `, active: true })
    expect(criada.name).toBe((criada.name as string).trim())
  })

  it('`kind` fora do vocabulário é 400 no campo `kind`, não lista paralela', async () => {
    const erro = await recusa(criar({ kind: 'MARCAS', name: nomeNovo(), active: true }))
    expect(erro.status).toBe(400)
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual(['kind'])
  })

  it('os três kinds da fase 1 do legado são aceitos', async () => {
    for (const kind of ['CATEGORIA_CLIENTE', 'ORGAO_REGISTRO', 'CATEGORIA_PROFISSIONAL']) {
      expect(KINDS).toContain(kind)
      const criada = await criar({ kind, name: nomeNovo(kind), active: true })
      expect(criada.kind).toBe(kind)
    }
  })

  // `MOTIVO_DEVOLUCAO` é a ÚNICA parte do ciclo pós-entrega (G5) que existe hoje:
  // o contrato não tem rota, schema nem URN de devolução, e o status que ela
  // mexeria é o que o G4 ainda não publicou (issue #116). Um caso PRÓPRIO, e não
  // mais um item no laço acima, porque o que se mede aqui é diferente — lá é
  // "a fase 1 dos Cadastros entrou inteira"; aqui é "a porta dos fundos da
  // ADR-011 continua aberta". No dia em que este kind sumir do vocabulário, a
  // devolução volta a não ter NENHUM ponto de apoio no servidor, e o sintoma
  // seria um combo de motivos respondendo 200 vazio para sempre.
  it('`MOTIVO_DEVOLUCAO` entrou sem contrato — a devolução tem por onde começar', async () => {
    expect(KINDS).toContain('MOTIVO_DEVOLUCAO')
    const criada = await criar({
      kind: 'MOTIVO_DEVOLUCAO',
      name: nomeNovo('MOTIVO_DEVOLUCAO'),
      active: true,
    })
    expect(criada.kind).toBe('MOTIVO_DEVOLUCAO')
  })

  // `GRUPO_PRODUTO` é a chave que faltava ao `PaymentTermDto.groupAdjustments`
  // (api#161, trilho G1). O contrato publicou o ajuste por grupo na condição de
  // pagamento e a `0080` criou a tabela, mas o grupo NÃO era cadastrável: o kind
  // ficou fora deste vocabulário, e `criarLookup` recusava com 400. O efeito era
  // uma feature inteira inalcançável pela tela — `gruposDeProdutoValidos` exige
  // `kind = 'GRUPO_PRODUTO'` ATIVO, e nenhuma linha desse kind podia nascer.
  //
  // Medido no legado antes de portar (`GrupoProduto` da `bdprincipal`): 12 linhas
  // vivas e ONZE tabelas com FK para ele — `VendaDesconto`, `FornecedorGrupProd`,
  // `Forma_PagamentoGrupProd` (169 linhas), `TipoPeca`, `MetaVendaGrupProd`, as
  // três de comissão. Não é lista que alguém desenhou e ninguém usou.
  //
  // Caso PRÓPRIO, como o do motivo: o que se mede aqui não é "mais um item do
  // vocabulário", é que a única porta pela qual um `productGroupId` pode existir
  // continua aberta. No dia em que este kind sumir, `groupAdjustments`,
  // `groupDiscounts` e `SupplierGroupMinimumDto` voltam a apontar para ids que
  // ninguém consegue criar, e o sintoma é 400 num campo de corpo que a tela
  // preencheu com o que o próprio combo ofereceu.
  it('`GRUPO_PRODUTO` é cadastrável — sem ele o ajuste por grupo é inalcançável', async () => {
    expect(KINDS).toContain('GRUPO_PRODUTO')
    const criada = await criar({
      kind: 'GRUPO_PRODUTO',
      name: nomeNovo('GRUPO_PRODUTO'),
      active: true,
    })
    expect(criada.kind).toBe('GRUPO_PRODUTO')
  })

  it('nome em branco e `active` ausente são 400, cada um com o SEU campo', async () => {
    const erro = await recusa(criar({ kind: 'MARCA', name: '   ' }))
    expect(erro.status).toBe(400)
    // Os dois erros juntos, e não o primeiro: o formulário destaca os dois
    // controles de uma vez em vez de devolver a pessoa ao mesmo `PUT` duas vezes.
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual(['name', 'active'])
  })
})

describe('2. o nome é único DENTRO da lista', () => {
  it('mesmo nome no mesmo kind é 409', async () => {
    const nome = nomeNovo()
    await criar({ kind: 'MARCA', name: nome, active: true })
    const erro = await recusa(criar({ kind: 'MARCA', name: nome, active: true }))
    expect(erro.status).toBe(409)
    expect(erro.message).toContain(nome)
  })

  it('acento e caixa não criam duas listas — a mesma normalização da busca `q`', async () => {
    const nome = nomeNovo('Müller')
    await criar({ kind: 'MARCA', name: nome, active: true })
    const erro = await recusa(
      criar({ kind: 'MARCA', name: nome.replace('ü', 'u').toUpperCase(), active: true }),
    )
    expect(erro.status).toBe(409)
  })

  it('o mesmo nome em OUTRA lista passa — "Comercial" é setor e é categoria', async () => {
    const nome = nomeNovo('Comercial')
    await criar({ kind: 'SETOR', name: nome, active: true })
    const outra = await criar({ kind: 'CATEGORIA_CLIENTE', name: nome, active: true })
    expect(outra.name).toBe(nome)
  })

  it('homônima INATIVA não barra: aposentar e recadastrar é operação legítima', async () => {
    const nome = nomeNovo('Aposentada')
    await criar({ kind: 'MARCA', name: nome, active: false })
    const viva = await criar({ kind: 'MARCA', name: nome, active: true })
    expect(viva.active).toBe(true)

    // E duas inativas com o mesmo nome convivem — histórico não disputa nome.
    const outraInativa = await criar({ kind: 'MARCA', name: nome, active: false })
    expect(outraInativa.active).toBe(false)
  })

  it('a promessa é do BANCO: o INSERT que não passa pela regra esbarra no índice', async () => {
    // Sem esta prova, a garantia seria "o `SELECT` do módulo confere" — e duas
    // inclusões simultâneas passariam as duas por ele antes de qualquer gravar.
    const nome = nomeNovo('Concorrida')
    await criar({ kind: 'MARCA', name: nome, active: true })
    await expect(
      banco.dono.query('INSERT INTO catalog_lookups (kind, name, active) VALUES ($1,$2,true)', [
        'MARCA',
        nome.toUpperCase(),
      ]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'uq_catalog_lookups_kind_nome' })
  })
})

describe('3. a edição', () => {
  it('troca o nome e desativa — `PUT` substitui o registro inteiro', async () => {
    const criada = await criar({ kind: 'MARCA', name: nomeNovo(), active: true })
    const novo = nomeNovo('Renomeada')
    const depois = await atualizarLookup(cliente, criada.id as string, {
      name: novo,
      active: false,
    })
    expect(depois).toMatchObject({ id: criada.id, kind: 'MARCA', name: novo, active: false })
  })

  it('`kind` ausente é aceito: o contrato manda `{ name, active }` no PUT', async () => {
    const criada = await criar({ kind: 'SETOR', name: nomeNovo('Setor'), active: true })
    const depois = await atualizarLookup(cliente, criada.id as string, {
      name: nomeNovo('Setor'),
      active: true,
    })
    expect(depois.kind).toBe('SETOR')
  })

  it('`kind` DIFERENTE é 400 — mudar de lista mudaria o sentido de quem já aponta', async () => {
    const criada = await criar({ kind: 'MARCA', name: nomeNovo(), active: true })
    const erro = await recusa(
      atualizarLookup(cliente, criada.id as string, {
        kind: 'SETOR',
        name: nomeNovo(),
        active: true,
      }),
    )
    expect(erro.status).toBe(400)
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual(['kind'])
  })

  it('reativar sobre nome já ocupado é 409, e não silêncio', async () => {
    const nome = nomeNovo('Disputada')
    const dormindo = await criar({ kind: 'MARCA', name: nome, active: false })
    await criar({ kind: 'MARCA', name: nome, active: true })

    const erro = await recusa(
      atualizarLookup(cliente, dormindo.id as string, { name: nome, active: true }),
    )
    expect(erro.status).toBe(409)
  })

  it('id que não existe é 404', async () => {
    const erro = await recusa(
      atualizarLookup(cliente, '00000000-0000-0000-0000-000000000000', {
        name: nomeNovo(),
        active: true,
      }),
    )
    expect(erro.status).toBe(404)
  })
})

describe('4. a rota, agora que o contrato a declara', () => {
  // O caso-tripwire que vivia aqui reprovou no `sync:contract` do
  // `cabinet-erp-web#252`, como foi desenhado para fazer. Estes casos são o que
  // ele cobrava: a mesma regra dos blocos 1 a 3, agora alcançada por HTTP, mais
  // o que só existe no caminho completo — papel, empresa ativa e a validação de
  // schema do próprio contrato.

  async function criarPeloHttp(
    corpo: Record<string, unknown>,
    cookie = cookieEscritor,
  ): Promise<ReturnType<FastifyInstance['inject']>> {
    return app.inject({
      method: 'POST',
      url: '/api/catalog-lookups',
      headers: { cookie },
      payload: corpo,
    })
  }

  it('os dois handlers estão no mapa, e a rota nasceu do contrato', () => {
    expect(Object.keys(rotasDeLookups())).toEqual(
      expect.arrayContaining(['CreateCatalogLookup', 'UpdateCatalogLookup']),
    )
  })

  it('`POST` devolve 201 com o DTO do contrato', async () => {
    const nome = nomeNovo('Via HTTP')
    const r = await criarPeloHttp({ kind: 'MARCA', name: nome, active: true })
    expect(r.statusCode, r.body).toBe(201)
    // As quatro chaves do `CatalogLookupDto`, e nada além: o serializador do
    // Fastify apaga em silêncio o que o contrato não declara, então uma quinta
    // que o handler mandasse não chegaria aqui de qualquer forma.
    expect(Object.keys(r.json()).sort()).toEqual(['active', 'id', 'kind', 'name'])
    expect(r.json().kind).toBe('MARCA')
    expect(r.json().name).toBe(nome)
  })

  it('nome repetido entre os ATIVOS do mesmo kind é 409, e não silêncio', async () => {
    const nome = nomeNovo('Repetida HTTP')
    expect((await criarPeloHttp({ kind: 'MARCA', name: nome, active: true })).statusCode).toBe(201)
    const r = await criarPeloHttp({ kind: 'MARCA', name: nome, active: true })
    // Espelha o índice parcial da `0022`: quem repete precisa saber que o item já
    // existe, senão cadastra um segundo e a lista passa a ter duas linhas iguais.
    expect(r.statusCode, r.body).toBe(409)
  })

  it('kind fora do vocabulário é 400 com o campo apontado', async () => {
    const r = await criarPeloHttp({ kind: 'LISTA_INVENTADA', name: nomeNovo(), active: true })
    // O vocabulário é DAQUI, não do contrato — ele declara `kind` como string
    // livre de propósito. É por isso que esta recusa tem de existir no servidor.
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields.map((f: { path: string }) => f.path)).toContain('kind')
  })

  it('`PUT` renomeia e devolve 200; id que não existe é 404', async () => {
    const criado = await criarPeloHttp({ kind: 'MARCA', name: nomeNovo('Antes'), active: true })
    expect(criado.statusCode, criado.body).toBe(201)
    const depois = nomeNovo('Depois')
    const r = await app.inject({
      method: 'PUT',
      url: `/api/catalog-lookups/${criado.json().id}`,
      headers: { cookie: cookieEscritor },
      payload: { name: depois, active: true },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().name).toBe(depois)
    // `kind` não viaja no corpo do `PUT` e o item continua na mesma lista.
    expect(r.json().kind).toBe('MARCA')

    const ausente = await app.inject({
      method: 'PUT',
      url: `/api/catalog-lookups/${randomUUID()}`,
      headers: { cookie: cookieEscritor },
      payload: { name: nomeNovo(), active: true },
    })
    expect(ausente.statusCode, ausente.body).toBe(404)
  })

  it('papel abaixo de `operator-full` é 403 com a URN própria', async () => {
    const r = await criarPeloHttp(
      { kind: 'MARCA', name: nomeNovo('Do Vendedor'), active: true },
      cookieAbaixo,
    )
    // `operator-sales` é o degrau imediatamente abaixo: escreve parceiro, obra e
    // orçamento, e para aqui. A recusa é sobre a lista de apoio valer para o
    // grupo inteiro — `catalog_lookups` não tem `tenant_id`, então o item errado
    // não fica na empresa de quem o incluiu.
    //
    // Este par de casos é o que mede a decisão da #66 nos DOIS sentidos: o de
    // cima escreve, este é recusado. Um só não bastaria — com apenas a recusa,
    // devolver a linha para `admin` continuaria verde.
    expect(r.statusCode, r.body).toBe(403)
    expect(r.json().type).toBe('urn:cabinet:erro:papel-insuficiente')
  })

  it('sem empresa ativa a ESCRITA é 409, mesmo a tabela sendo da organização', async () => {
    // A leitura desta mesma rota devolve `{rows:[],total:0}` sem empresa — e não
    // é incoerência: sem vínculo a pessoa não tem por que ESCREVER na lista que o
    // grupo inteiro lê, e a borda nem abre transação, então `req.db` é `undefined`.
    const sozinha = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: (await semVinculoNova()).email, password: SENHA },
    })
    expect(sozinha.statusCode, sozinha.body).toBe(200)
    const c = sozinha.cookies.find((x) => x.name === 'cabinet_sessao')
    const r = await criarPeloHttp(
      { kind: 'MARCA', name: nomeNovo('Sem Empresa'), active: true },
      `${c?.name}=${c?.value}`,
    )
    // 409 e `sem-empresa-ativa`, NÃO 403 de vínculo: a borda confere empresa ativa
    // ANTES do vínculo, e quem nunca escolheu empresa nem chega à pergunta sobre
    // papel. É o código que o contrato reserva para "este recurso exige empresa".
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().type).toBe('urn:cabinet:erro:sem-empresa-ativa')
  })

  it('o contrato EXIGE `kind`, `name` e `active` — a recusa vem antes do handler', async () => {
    // O item (3) que o tripwire cobrava: o corpo declarado e `CorpoDeLookup` NÃO
    // são a mesma forma. `CorpoDeLookup` tem os três opcionais e anuláveis, e o
    // handler sabe recusar `kind` vazio com `fields`; só que pelo HTTP essa
    // recusa é inalcançável, porque o schema do contrato reprova antes. Os dois
    // caminhos continuam certos — o do módulo é exercitado nos blocos 1 a 3 —,
    // mas quem afirmar "kind ausente devolve `fields`" pelo HTTP está errado.
    const contrato = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../contracts/openapi-v1.json'), 'utf8'),
    ) as { components: { schemas: Record<string, { required?: string[] }> } }
    expect(contrato.components.schemas.CatalogLookupCreateRequest?.required?.sort()).toEqual([
      'active',
      'kind',
      'name',
    ])

    const r = await criarPeloHttp({ name: nomeNovo('Sem Kind'), active: true })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields).toBeUndefined()
  })
})

/** Uma pessoa cadastrada e sem vínculo nenhum — estado legítimo, não erro. */
async function semVinculoNova(): Promise<{ email: string }> {
  const { rows } = await banco.dono.query<{ email: string }>(
    `INSERT INTO employees (email, name, password_hash, must_change_password)
     VALUES ($1, $2, $3, false) RETURNING email`,
    [
      `sem-vinculo-${randomUUID().slice(0, 8)}@cabinet.test`,
      'Pessoa Sem Vínculo',
      await protegerSenha(SENHA),
    ],
  )
  const pessoa = rows[0]
  if (!pessoa) throw new Error('seed não devolveu a pessoa sem vínculo')
  return pessoa
}
