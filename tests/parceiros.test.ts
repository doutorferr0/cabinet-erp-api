/**
 * `/api/partners` de ponta a ponta — HTTP real sobre Postgres real.
 *
 * Dois eixos que só este recurso tem, e que o resto da suíte não cobre:
 *
 * 1. **Dois níveis.** Cadastro do GRUPO × vínculo com a EMPRESA. Quase todo caso
 *    aqui existe para provar que os dois não se confundem — o mesmo CNPJ visto de
 *    duas empresas, `active` desligado numa e ligado na outra, o 409 que oferece
 *    o cadastro existente em vez de deixar duplicar.
 * 2. **Filtro estruturado.** O contrato publica `filters`, e publicar sem aplicar
 *    é pior que não ter: a lista viria inteira com a tela mostrando a condição.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(email: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: pessoas.senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

async function trocarPara(empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

let seq = 0
/** Documento único por caso: `document` é UNIQUE no grupo e os casos compartilham banco. */
function documento(): string {
  seq += 1
  return String(10_000_000_000_000 + seq).padStart(14, '0')
}

async function criar(corpo: Record<string, unknown>): Promise<Record<string, never>> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/partners',
    headers: { cookie },
    payload: corpo,
  })
  expect(r.statusCode, r.body).toBe(201)
  return r.json()
}

function base(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    document: documento(),
    legalName: 'Fornecedor Teste LTDA',
    tradeName: 'Fornecedor Teste',
    email: 'contato@fornecedor.test',
    isCustomer: false,
    isSupplier: true,
    isProfessional: false,
    code: null,
    paymentTerms: null,
    active: true,
    ...extra,
  }
}

describe('0. campos de compras não somem enquanto a api#129 não tem handlers', () => {
  it('recusa criar fornecedor com configuração que ainda não grava', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({
        deliveryDays: 15,
        minimumBillingCents: 300_000,
        buyingCompanies: [
          { tenantId: banco.cenario.abacaxi, validFrom: '2026-08-22', validTo: null },
        ],
        // Um grupo de produto de VERDADE, e não o uuid de um PRODUTO com o nome
        // certo. Enquanto a resposta é 501 a FK nem é consultada, e por isso o
        // id do produto passava — mas passava por acidente: o kind
        // `GRUPO_PRODUTO` existe desde a api#191, e no dia em que o handler
        // gravar, `partner_group_minimum.product_group_id` aponta para
        // `catalog_lookups` e o produto seria recusado por integridade, num caso
        // que não fala de integridade nenhuma.
        groupMinimums: [
          {
            productGroupId: await criarLookup('GRUPO_PRODUTO', 'Perfis de LED'),
            minimumBillingCents: 100_000,
          },
        ],
      }),
    })
    expect(r.statusCode, r.body).toBe(501)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:nao-implementado', status: 501 })
  })

  /**
   * O 501 é por VALOR, não por presença — e este caso é o que a revisão do #135
   * achou. O contrato manda o `PUT` mandar o registro INTEIRO, então editar
   * qualquer campo de um parceiro que nem é fornecedor manda os quatro campos de
   * compras vazios. Recusar isso fazia a tela de cadastro parar de gravar com um
   * "não implementado" que não tinha nada a ver com o que o operador mudou.
   */
  it('aceita PUT com os campos de compras vazios em parceiro sem configuração', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({ legalName: 'Cliente Comum LTDA', isSupplier: false, isCustomer: true }),
    )
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: {
        ...corpoDe(criado),
        tradeName: 'Cliente Comum',
        deliveryDays: null,
        minimumBillingCents: null,
        buyingCompanies: [],
        groupMinimums: [],
      },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ tradeName: 'Cliente Comum' })
  })

  /**
   * A outra metade: quem TEM configuração gravada continua recusado, porque o
   * `PUT` prometeria substituí-la e este servidor não sabe. Aceitar em silêncio
   * deixaria a linha gravada valendo enquanto a tela mostra os campos vazios que
   * acabou de mandar.
   *
   * A configuração entra por SQL de propósito: não há rota que a grave — é
   * exatamente o que o 501 diz.
   */
  it('recusa PUT que tentaria limpar configuração já gravada', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Fornecedor com Regra LTDA' }))
    await banco.dono.query('UPDATE partners SET delivery_days = 15 WHERE id = $1', [criado.id])

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: {
        ...corpoDe(criado),
        deliveryDays: null,
        minimumBillingCents: null,
        buyingCompanies: [],
        groupMinimums: [],
      },
    })
    expect(r.statusCode, r.body).toBe(501)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:nao-implementado', status: 501 })
  })
})

// --- 1. os dois níveis --------------------------------------------------------

describe('1. cadastro do grupo × vínculo com a empresa', () => {
  it('nasce vinculado só à empresa ativa', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Só da Abacaxi LTDA' }))

    const daAbacaxi = await app.inject({ method: 'GET', url: '/api/partners', headers: { cookie } })
    expect(nomes(daAbacaxi)).toContain('Só da Abacaxi LTDA')

    // A UVA não enxerga: o cadastro existe no grupo, o VÍNCULO não existe lá.
    await trocarPara(banco.cenario.uva)
    const daUva = await app.inject({ method: 'GET', url: '/api/partners', headers: { cookie } })
    expect(nomes(daUva)).not.toContain('Só da Abacaxi LTDA')

    // E o detalhe por id responde 404, não "existe mas não é sua" — dizer isso
    // confirmaria a existência de um cadastro da vizinha.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode).toBe(404)
  })

  it('link traz o cadastro existente para a outra empresa, sem duplicar CNPJ', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Compartilhado LTDA', code: 'ABA-01' }))

    await trocarPara(banco.cenario.uva)
    const vinculo = await app.inject({
      method: 'POST',
      url: `/api/partners/${criado.id}/link`,
      headers: { cookie },
      payload: { code: 'UVA-01', paymentTerms: '30/60', active: true },
    })
    expect(vinculo.statusCode, vinculo.body).toBe(201)
    // MESMO id de cadastro, código DIFERENTE: o código é do vínculo.
    expect(vinculo.json().id).toBe(criado.id)
    expect(vinculo.json().code).toBe('UVA-01')

    await trocarPara(banco.cenario.abacaxi)
    const naAbacaxi = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(naAbacaxi.json().code).toBe('ABA-01')
  })

  it('desativar o vínculo numa empresa não desativa na outra', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Dois Vínculos LTDA' }))
    await trocarPara(banco.cenario.uva)
    await app.inject({
      method: 'POST',
      url: `/api/partners/${criado.id}/link`,
      headers: { cookie },
      payload: { code: null, paymentTerms: null, active: true },
    })

    // O `Excluir` da barra de ações nunca apaga: desativa o VÍNCULO (padrão 8).
    const desativa = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), active: false },
    })
    expect(desativa.statusCode, desativa.body).toBe(200)
    expect(desativa.json().active).toBe(false)
    // O cadastro do GRUPO continua ativo — são dois booleanos por um motivo.
    expect(desativa.json().registrationActive).toBe(true)

    await trocarPara(banco.cenario.abacaxi)
    const naAbacaxi = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(naAbacaxi.json().active).toBe(true)
  })

  it('documento repetido é 409 e carrega existingPartnerId', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const doc = documento()
    const primeiro = await criar(base({ document: doc, legalName: 'Primeiro LTDA' }))

    const segundo = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ document: doc, legalName: 'Segundo LTDA' }),
    })
    expect(segundo.statusCode).toBe(409)
    // Sem este membro de extensão o 409 vira beco sem saída: o operador lê "já
    // cadastrado" e não tem como chegar ao cadastro que já existe.
    expect(segundo.json()).toMatchObject({
      status: 409,
      type: 'urn:cabinet:erro:documento-ja-cadastrado',
      existingPartnerId: primeiro.id,
    })
  })
})

// --- 2. papéis ----------------------------------------------------------------

describe('2. um cadastro, três papéis', () => {
  it('role recorta a listagem e o mesmo cadastro pode ter dois papéis', async () => {
    await trocarPara(banco.cenario.abacaxi)
    await criar(base({ legalName: 'Só Cliente LTDA', isCustomer: true, isSupplier: false }))
    await criar(
      base({ legalName: 'Cliente e Fornecedor LTDA', isCustomer: true, isSupplier: true }),
    )

    const clientes = await app.inject({
      method: 'GET',
      url: '/api/partners?role=customer',
      headers: { cookie },
    })
    const fornecedores = await app.inject({
      method: 'GET',
      url: '/api/partners?role=supplier',
      headers: { cookie },
    })

    expect(nomes(clientes)).toContain('Só Cliente LTDA')
    expect(nomes(clientes)).toContain('Cliente e Fornecedor LTDA')
    expect(nomes(fornecedores)).not.toContain('Só Cliente LTDA')
    expect(nomes(fornecedores)).toContain('Cliente e Fornecedor LTDA')
  })

  it('role desconhecido é 400, nunca filtro ignorado', async () => {
    // Ignorar faria a tela de Fornecedores mostrar clientes, e ninguém
    // desconfiaria de uma lista cheia.
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?role=arquiteto',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:papel-invalido' })
  })

  it('cadastro sem papel nenhum é 400 com o campo apontado', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ isCustomer: false, isSupplier: false, isProfessional: false }),
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().fields).toContainEqual({
      path: 'isCustomer',
      message: 'O parceiro precisa de ao menos um papel.',
    })
  })

  it('razão social vazia vira `fields`, não frase solta no topo', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ legalName: '   ' }),
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toBe('Confira os campos destacados.')
    expect(r.json().fields).toContainEqual({
      path: 'legalName',
      message: 'Informe a razão social.',
    })
  })
})

// --- 3. filtro estruturado -----------------------------------------------------

describe('3. filters — publicado no contrato, aplicado de verdade', () => {
  const filtro = (condicoes: unknown[], juncao?: string) =>
    `/api/partners?filters=${encodeURIComponent(JSON.stringify(condicoes))}${
      juncao ? `&joinOperator=${juncao}` : ''
    }`

  it('iLike ignora caixa E acento', async () => {
    await trocarPara(banco.cenario.abacaxi)
    await criar(base({ legalName: 'LUMINÁRIAS PIRAMBU LTDA' }))

    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'legalName', operator: 'iLike', value: 'luminarias' }]),
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    // Sem `unaccent`, procurar `luminarias` não acharia `LUMINÁRIAS` e o
    // operador concluiria que o cadastro sumiu.
    expect(nomes(r)).toContain('LUMINÁRIAS PIRAMBU LTDA')
  })

  it('`%` digitado é texto procurado, não curinga', async () => {
    // Sem escape, a condição casaria com TUDO e a lista viria inteira com a tela
    // mostrando o filtro aplicado — resultado errado, em silêncio.
    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'legalName', operator: 'iLike', value: '%' }]),
      headers: { cookie },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().total).toBe(0)
  })

  it('eq em booleano compara booleano, não texto', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Desativado LTDA' }))
    await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), active: false },
    })

    const inativos = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'active', operator: 'eq', value: 'false' }]),
      headers: { cookie },
    })
    expect(nomes(inativos)).toContain('Desativado LTDA')

    const ativos = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'active', operator: 'eq', value: 'true' }]),
      headers: { cookie },
    })
    expect(nomes(ativos)).not.toContain('Desativado LTDA')
  })

  it('joinOperator=or soma as condições com OU', async () => {
    await trocarPara(banco.cenario.abacaxi)
    await criar(base({ legalName: 'Alfa Um LTDA' }))
    await criar(base({ legalName: 'Beta Dois LTDA' }))

    const r = await app.inject({
      method: 'GET',
      url: filtro(
        [
          { field: 'legalName', operator: 'iLike', value: 'Alfa Um' },
          { field: 'legalName', operator: 'iLike', value: 'Beta Dois' },
        ],
        'or',
      ),
      headers: { cookie },
    })
    expect(nomes(r)).toEqual(expect.arrayContaining(['Alfa Um LTDA', 'Beta Dois LTDA']))
  })

  it('campo fora da whitelist é 400 com a whitelist na mensagem', async () => {
    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'email', operator: 'iLike', value: 'x' }]),
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toContain('Campo não filtrável: email.')
    expect(r.json().detail).toContain('code, legalName, tradeName, document, active, parentId')
  })

  it('operador fora do vocabulário é 400', async () => {
    // `contains` em vez de `iLike` não recortaria nada, e a listagem devolveria
    // TUDO com a tela mostrando a condição.
    const r = await app.inject({
      method: 'GET',
      url: filtro([{ field: 'legalName', operator: 'contains', value: 'x' }]),
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toContain('Operador inválido: contains.')
  })

  it('filters que não é JSON é 400', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?filters=nao-e-json',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().detail).toBe('filters não é JSON válido.')
  })
})

// --- 4. hierarquia pai/filho ---------------------------------------------------

describe('4. hierarquia', () => {
  it('parentId traz parentName junto, e os filhos saem por filters', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const escritorio = await criar(base({ legalName: 'Escritório Arq LTDA', isProfessional: true }))
    const filho = await criar(
      base({ legalName: 'Arquiteta Fulana', isProfessional: true, parentId: escritorio.id }),
    )

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${filho.id}`,
      headers: { cookie },
    })
    // O par id+nome viaja junto para a tela mostrar o vínculo sem uma segunda
    // consulta — e os dois são nulos juntos quando não há pai.
    expect(detalhe.json().parentId).toBe(escritorio.id)
    expect(detalhe.json().parentName).toBe('Escritório Arq LTDA')

    const filhos = await app.inject({
      method: 'GET',
      url: `/api/partners?filters=${encodeURIComponent(
        JSON.stringify([{ field: 'parentId', operator: 'eq', value: escritorio.id }]),
      )}`,
      headers: { cookie },
    })
    expect(nomes(filhos)).toEqual(['Arquiteta Fulana'])
  })

  it('ser pai de si mesmo é 400', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const p = await criar(base({ legalName: 'Sozinho LTDA' }))
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${p.id}`,
      headers: { cookie },
      payload: { ...corpoDe(p), parentId: p.id },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:hierarquia-em-laco' })
  })

  it('laço de três níveis (A→B→C→A) é 400 — o front não consegue ver este', async () => {
    // A tela conhece um nível para baixo e nenhum para cima, então A→B→C→A
    // escapa dela por construção. Esta é a única checagem que existe.
    await trocarPara(banco.cenario.abacaxi)
    const a = await criar(base({ legalName: 'Nó A LTDA' }))
    const b = await criar(base({ legalName: 'Nó B LTDA', parentId: a.id }))
    const c = await criar(base({ legalName: 'Nó C LTDA', parentId: b.id }))

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${a.id}`,
      headers: { cookie },
      payload: { ...corpoDe(a), parentId: c.id },
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:hierarquia-em-laco' })
  })
})

// --- 5. PUT substitui o registro inteiro ---------------------------------------

describe('5. PUT substitui o registro inteiro', () => {
  it('campo omitido é campo APAGADO — não merge', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({
        legalName: 'Com Registro LTDA',
        isProfessional: true,
        registration: 'CAU-12345',
        payoutBankInfo: {
          bankNumber: '341',
          bankName: 'Itaú',
          branchNumber: '0001',
          accountNumber: '12345-6',
        },
      }),
    )
    expect(criado.registration).toBe('CAU-12345')
    expect(criado.payoutBankInfo).toMatchObject({ bankNumber: '341' })

    // O corpo abaixo NÃO manda `registration` nem `payoutBankInfo`. O contrato é
    // explícito: omitir apaga. É por isso que o front devolve como veio tudo o
    // que a tela não mostra — se aqui fizéssemos merge, aquela regra do front
    // viraria zelo inútil e apagar um dado passaria a ser impossível.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: {
        document: criado.document,
        legalName: criado.legalName,
        tradeName: criado.tradeName,
        email: criado.email,
        isCustomer: false,
        isSupplier: false,
        isProfessional: true,
        code: criado.code,
        paymentTerms: criado.paymentTerms,
        active: true,
      },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().registration).toBeNull()
    expect(r.json().payoutBankInfo).toBeNull()
  })

  it('conta bancária ausente vem como UM null, não quatro', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Sem Conta LTDA' }))
    // Quatro nulos obrigariam a tela a recombinar para descobrir que não há conta.
    expect(criado.payoutBankInfo).toBeNull()
  })
})

// --- 6. paginação e recusa ------------------------------------------------------

describe('6. paginação recusa em voz alta', () => {
  it('pageSize acima do teto é 400, não aparado em silêncio', async () => {
    // Quem pediu 500 e recebeu 100 sem aviso conclui que só existem 100 registros.
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?pageSize=500',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:paginacao-invalida' })
  })

  it('page zero é 400', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/partners?page=0', headers: { cookie } })
    expect(r.statusCode).toBe(400)
  })

  it('sortBy fora da whitelist é 400', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners?sortBy=email',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:ordenacao-invalida' })
  })
})

// --- 7. empresa ativa -----------------------------------------------------------

describe('7. sem empresa ativa: lista vazia, detalhe 409', () => {
  it('a listagem devolve vazio e o detalhe recusa com 409', async () => {
    const semEmpresa = await entrar(pessoas.semVinculo.email)

    const lista = await app.inject({
      method: 'GET',
      url: '/api/partners',
      headers: { cookie: semEmpresa },
    })
    expect(lista.statusCode).toBe(200)
    expect(lista.json()).toEqual({ rows: [], total: 0 })

    // 409 e não 404: dizer "não encontrado" a quem apenas não escolheu empresa
    // mandaria o operador procurar um registro que está lá.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${crypto.randomUUID()}`,
      headers: { cookie: semEmpresa },
    })
    expect(detalhe.statusCode).toBe(409)
    expect(detalhe.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })

  it('gravar sem empresa ativa é 409, e a borda para antes do handler', async () => {
    // 409 e não 400: o corpo está bem formado, e o front trata como pendência de
    // AÇÃO (escolher empresa). Um 400 mandaria o operador procurar o campo errado.
    const semEmpresa = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie: semEmpresa },
      payload: base({ legalName: 'Não Deveria Gravar LTDA' }),
    })
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-empresa-ativa' })
  })
})

// --- apoio ------------------------------------------------------------------------

function nomes(resposta: { json: () => { rows: Array<{ legalName: string }> } }): string[] {
  return resposta.json().rows.map((l) => l.legalName)
}

// --- 8. contato e endereço ------------------------------------------------------

/**
 * O defeito que trouxe estes campos: o operador preencheu `Celular` no cadastro
 * de cliente, gravou, e o valor não voltou. A tela desenha o bloco de Endereço
 * inteiro e um Celular obrigatório desde o mockup aprovado; o contrato não
 * publicava nenhum dos dois e esta tabela não tinha onde guardá-los, então o
 * campo era descartado no caminho — em silêncio, que é o que o torna caro.
 */
describe('8. contato e endereço', () => {
  const ENDERECO_CHEIO = {
    zipCode: '13010100',
    street: 'Rua Barão de Jaguara',
    number: '1481',
    complement: 'Sala 12',
    district: 'Centro',
    city: 'Campinas',
    state: 'SP',
  }

  it('os quatro telefones e as sete partes do endereço voltam campo a campo', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({
        legalName: 'Com Contato LTDA',
        mobilePhone: '19 99999-1111',
        businessPhone: '19 3200-2222',
        homePhone: '19 3300-3333',
        fax: '19 3400-4444',
        address: ENDERECO_CHEIO,
      }),
    )

    // Valor DISTINTO por campo de propósito: dois campos com o mesmo valor
    // esconderiam uma troca de posição no INSERT — onze marcadores em sequência
    // é exatamente onde isso passa despercebido.
    expect(criado.mobilePhone).toBe('19 99999-1111')
    expect(criado.businessPhone).toBe('19 3200-2222')
    expect(criado.homePhone).toBe('19 3300-3333')
    expect(criado.fax).toBe('19 3400-4444')
    expect(criado.address).toEqual(ENDERECO_CHEIO)

    // E voltam pelos dois caminhos de leitura, não só na resposta do POST: o
    // detalhe por id e a LINHA da listagem são o mesmo DTO, e é da linha que o
    // formulário do front se alimenta.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode, detalhe.body).toBe(200)
    expect(detalhe.json().address).toEqual(ENDERECO_CHEIO)
    expect(detalhe.json().mobilePhone).toBe('19 99999-1111')

    const lista = await app.inject({
      method: 'GET',
      url: `/api/partners?q=${encodeURIComponent(String(criado.document))}`,
      headers: { cookie },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json().rows[0].address).toEqual(ENDERECO_CHEIO)
    expect(lista.json().rows[0].mobilePhone).toBe('19 99999-1111')
  })

  it('endereço parcial é endereço — só cidade e UF continuam voltando', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // É o que o legado traz na maioria das linhas: cidade e UF, mais nada.
    //
    // As SETE chaves viajam, cinco delas em `null` — `PartnerAddress` põe todas
    // em `required`, como `PartnerPayoutBankInfo` já fazia, e `required` sobre
    // tipo anulável exige a CHAVE, não o valor. Omitir cinco é 400 na validação
    // de schema, antes de qualquer handler; foi medido aqui. Não é atrito à toa:
    // com `PUT` integral, chave ausente e chave nula precisariam significar a
    // mesma coisa, e a que o cliente esqueceu passaria por "apague este campo".
    const parcial = {
      zipCode: null,
      street: null,
      number: null,
      complement: null,
      district: null,
      city: 'Valinhos',
      state: 'SP',
    }
    const criado = await criar(base({ legalName: 'Só Cidade LTDA', address: parcial }))
    // O objeto NÃO colapsa para `null` por faltarem cinco partes: `null` porque
    // falta o complemento apagaria da tela o pouco que se sabe.
    expect(criado.address).toEqual(parcial)
  })

  it('endereço ausente vem como UM null, não sete', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Sem Endereço LTDA' }))
    // Mesma economia da conta bancária: sete nulos obrigariam a tela a
    // recombinar para descobrir que não há endereço nenhum.
    expect(criado.address).toBeNull()
    expect(criado.mobilePhone).toBeNull()
  })

  it('gravar sem tocar no endereço NÃO apaga o endereço', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({
        legalName: 'Muda o Nome LTDA',
        mobilePhone: '19 98888-0000',
        address: ENDERECO_CHEIO,
      }),
    )

    // O front devolve a linha inteira e muda uma coisa só. É a armadilha que já
    // mordeu em `environments` do orçamento: quem edita a razão social não pediu
    // para apagar o endereço, e só descobriria na próxima vez que abrisse a ficha.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), legalName: 'Mudou o Nome LTDA' },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().legalName).toBe('Mudou o Nome LTDA')
    expect(r.json().address).toEqual(ENDERECO_CHEIO)
    expect(r.json().mobilePhone).toBe('19 98888-0000')
  })

  it('endereço OMITIDO é endereço apagado — o PUT é integral aqui também', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({ legalName: 'Perde o Endereço LTDA', address: ENDERECO_CHEIO }),
    )

    // O outro lado da mesma regra, e é o que torna a rede do front necessária:
    // fazer merge aqui deixaria "apagar o endereço" impossível. O contrato diz
    // que o PUT substitui o registro inteiro, e isto o prova para o campo novo.
    const semEndereco = corpoDe(criado)
    delete semEndereco.address
    delete semEndereco.mobilePhone
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: semEndereco,
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().address).toBeNull()
  })

  it('campo em branco vira null, não string vazia', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // O formulário manda `''` no campo que o operador limpou. Guardar `''` faria
    // "endereço vazio" e "sem endereço" serem estados diferentes com a mesma
    // cara na tela — e o objeto voltaria preenchido de nada.
    const criado = await criar(
      base({
        legalName: 'Tudo Em Branco LTDA',
        mobilePhone: '   ',
        address: {
          zipCode: '',
          street: '  ',
          number: '',
          complement: '',
          district: '',
          city: '',
          state: '',
        },
      }),
    )
    expect(criado.mobilePhone).toBeNull()
    expect(criado.address).toBeNull()
  })
})

// --- 9. fase 1: IE, categoria, especificador, observação, redes -----------------

describe('9. os seis campos da fase 1', () => {
  // Valor DISTINTO por campo de propósito, como no bloco 8: sete marcadores
  // novos entram numa sequência que já tinha vinte e quatro, e é exatamente aí
  // que uma troca de posição no INSERT passa despercebida. Dois campos com o
  // mesmo texto esconderiam a IE gravada na coluna do produtor rural.
  const FASE_1 = {
    stateRegistration: '110.042.490.114',
    ruralProducerRegistration: 'PR-98765432',
    notes: 'Cliente prefere entrega pela manhã; portão da obra fecha às 16h.',
    facebook: 'https://facebook.com/marcenaria.horizonte',
    instagram: '@marcenaria.horizonte',
  }

  async function categoria(nome: string): Promise<string> {
    return criarLookup('CATEGORIA_CLIENTE', nome)
  }

  /** Um profissional do GRUPO para servir de especificador. */
  async function profissional(nome: string): Promise<Record<string, never>> {
    return criar(base({ legalName: nome, isSupplier: false, isProfessional: true }))
  }

  it('os seis voltam campo a campo, pelos três caminhos de leitura', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const categoriaId = await categoria('Arquiteto')
    const especificador = await profissional('Arq. Marina Salles')

    const criado = await criar(
      base({
        legalName: 'Com Ficha Cheia LTDA',
        categoryId: categoriaId,
        specifierId: especificador.id,
        ...FASE_1,
      }),
    )

    expect(criado.stateRegistration).toBe(FASE_1.stateRegistration)
    expect(criado.ruralProducerRegistration).toBe(FASE_1.ruralProducerRegistration)
    expect(criado.notes).toBe(FASE_1.notes)
    expect(criado.facebook).toBe(FASE_1.facebook)
    expect(criado.instagram).toBe(FASE_1.instagram)
    // O par `id`+`name`: o id é para escrever, o nome é o que a tela lê sem uma
    // segunda consulta. Quem produz o nome é o JOIN, não o corpo do pedido.
    expect(criado.categoryId).toBe(categoriaId)
    expect(criado.categoryName).toBe('Arquiteto')
    expect(criado.specifierId).toBe(especificador.id)
    expect(criado.specifierName).toBe('Arq. Marina Salles')

    // Os três caminhos, não só a resposta do POST: o detalhe por id e a LINHA da
    // listagem são o mesmo DTO, e é da linha que o formulário se alimenta.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode, detalhe.body).toBe(200)
    expect(detalhe.json().stateRegistration).toBe(FASE_1.stateRegistration)
    expect(detalhe.json().categoryName).toBe('Arquiteto')
    expect(detalhe.json().specifierName).toBe('Arq. Marina Salles')

    const lista = await app.inject({
      method: 'GET',
      url: `/api/partners?q=${encodeURIComponent(String(criado.document))}`,
      headers: { cookie },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json().rows[0].notes).toBe(FASE_1.notes)
    expect(lista.json().rows[0].categoryName).toBe('Arquiteto')
    expect(lista.json().rows[0].specifierName).toBe('Arq. Marina Salles')
  })

  it('sem categoria e sem especificador, id e nome são nulos JUNTOS', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Ficha Magra LTDA' }))
    // Nome sem id (ou id sem nome) faria a tela mostrar rótulo de um vínculo que
    // não existe — é o mesmo contrato de `parentId`/`parentName`.
    expect(criado.categoryId).toBeNull()
    expect(criado.categoryName).toBeNull()
    expect(criado.specifierId).toBeNull()
    expect(criado.specifierName).toBeNull()
    expect(criado.stateRegistration).toBeNull()
    expect(criado.notes).toBeNull()
  })

  it('categoryId de outro `kind` é 400 — a FK não distingue MARCA de categoria', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // A FK da `0023` aceitaria: é uuid, e existe em `catalog_lookups`. Sem a
    // conferência de `kind`, a ficha do cliente exibiria "Alumini" como categoria.
    const marca = await criarLookup('MARCA', 'Alumini')
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ legalName: 'Categoria Errada LTDA', categoryId: marca }),
    })
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields.map((f: { path: string }) => f.path)).toContain('categoryId')
  })

  it('especificador inexistente é 400 com o campo, não 500 da FK', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({
        legalName: 'Indicado Por Ninguém LTDA',
        specifierId: '00000000-0000-4000-8000-000000000000',
      }),
    })
    // Deixar a FK recusar devolveria 500, e o operador não saberia QUAL campo
    // errou — que é a única informação capaz de desfazer o problema na tela.
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields.map((f: { path: string }) => f.path)).toContain('specifierId')
  })

  it('ser o próprio especificador é 400, não 500 do CHECK', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Auto Indicada LTDA' }))
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), specifierId: criado.id },
    })
    // `ck_partners_especificador_nao_e_ele_mesmo` também recusa — mas como 500.
    expect(r.statusCode, r.body).toBe(400)
    expect(r.json().fields.map((f: { path: string }) => f.path)).toContain('specifierId')
  })

  it('especificador NÃO é pai: os dois coexistem na mesma linha', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const escritorio = await criar(base({ legalName: 'Escritório Norte Arquitetura' }))
    const especificador = await profissional('Arq. Tomás Rangel')

    // O caso que a issue nomeia: colapsar os dois pagaria comissão de indicação
    // a um escritório que nunca especificou nada. Quatro valores distintos, para
    // que trocar um pelo outro apareça.
    const criado = await criar(
      base({
        legalName: 'Cliente Com Os Dois LTDA',
        parentId: escritorio.id,
        specifierId: especificador.id,
      }),
    )
    expect(criado.parentId).toBe(escritorio.id)
    expect(criado.parentName).toBe('Escritório Norte Arquitetura')
    expect(criado.specifierId).toBe(especificador.id)
    expect(criado.specifierName).toBe('Arq. Tomás Rangel')
  })

  it('gravar sem tocar nos seis NÃO apaga nenhum deles', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const categoriaId = await categoria('Revenda')
    const especificador = await profissional('Arq. Célia Prado')
    const criado = await criar(
      base({
        legalName: 'Muda Só o Nome LTDA',
        categoryId: categoriaId,
        specifierId: especificador.id,
        ...FASE_1,
      }),
    )

    // O front devolve a linha inteira e muda uma coisa só — mesma armadilha do
    // endereço no bloco 8, agora com sete campos a mais para esquecer.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), legalName: 'Mudou Só o Nome LTDA' },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().legalName).toBe('Mudou Só o Nome LTDA')
    expect(r.json().stateRegistration).toBe(FASE_1.stateRegistration)
    expect(r.json().ruralProducerRegistration).toBe(FASE_1.ruralProducerRegistration)
    expect(r.json().notes).toBe(FASE_1.notes)
    expect(r.json().facebook).toBe(FASE_1.facebook)
    expect(r.json().instagram).toBe(FASE_1.instagram)
    expect(r.json().categoryId).toBe(categoriaId)
    expect(r.json().specifierId).toBe(especificador.id)
  })

  it('omitido é apagado — o PUT é integral nos seis também', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const categoriaId = await categoria('Consumidor Final')
    const criado = await criar(
      base({ legalName: 'Perde a Ficha LTDA', categoryId: categoriaId, ...FASE_1 }),
    )
    expect(criado.categoryId).toBe(categoriaId)

    // O outro lado da mesma regra: fazer merge aqui deixaria "limpar a
    // observação" impossível, e o combo de categoria não teria como voltar a
    // vazio depois de escolhido uma vez.
    const magro = corpoDe(criado)
    for (const campo of [
      'stateRegistration',
      'ruralProducerRegistration',
      'categoryId',
      'notes',
      'facebook',
      'instagram',
    ]) {
      delete magro[campo]
    }
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: magro,
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().stateRegistration).toBeNull()
    expect(r.json().ruralProducerRegistration).toBeNull()
    expect(r.json().categoryId).toBeNull()
    expect(r.json().categoryName).toBeNull()
    expect(r.json().notes).toBeNull()
    expect(r.json().facebook).toBeNull()
    expect(r.json().instagram).toBeNull()
  })

  it('texto em branco vira null, não string vazia', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // O formulário manda `''` no campo que o operador limpou. Guardar `''` faria
    // "observação vazia" e "sem observação" serem estados diferentes com a mesma
    // cara na tela.
    const criado = await criar(
      base({
        legalName: 'Tudo Limpo LTDA',
        stateRegistration: '   ',
        ruralProducerRegistration: '',
        notes: '  ',
        facebook: '',
        instagram: '   ',
      }),
    )
    expect(criado.stateRegistration).toBeNull()
    expect(criado.ruralProducerRegistration).toBeNull()
    expect(criado.notes).toBeNull()
    expect(criado.facebook).toBeNull()
    expect(criado.instagram).toBeNull()
  })

  it("o combo limpo manda `null`; `''` é 400 no schema, antes do handler", async () => {
    await trocarPara(banco.cenario.abacaxi)
    // Medido aqui, e é o que decidiu a forma do handler: o `format: uuid` do
    // contrato é APLICADO, então `''` nunca chega ao `valoresDoCadastro` — ele
    // vira 400 na validação. Por isso os dois uuid vão com `?? null` e não por
    // `vazioVira`: defender de `''` seria defender de caso impossível, e
    // esconderia que quem recusa é o contrato, um passo antes.
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ legalName: 'Combo Vazio LTDA', categoryId: '' }),
    })
    expect(r.statusCode, r.body).toBe(400)

    // `null` é o que a tela manda ao limpar o combo, e ele PASSA — senão
    // "escolhi uma categoria por engano" não teria desfazer.
    const criado = await criar(
      base({ legalName: 'Combo Nulo LTDA', categoryId: null, specifierId: null }),
    )
    expect(criado.categoryId).toBeNull()
    expect(criado.specifierId).toBeNull()
  })
})

// --- 10. bloco 2: cobrança, comercial e o vínculo de trabalho ------------------

describe('10. os três endereços e a empregadora', () => {
  // Valor DISTINTO em cada uma das VINTE E UMA partes: os três endereços têm as
  // mesmas sete chaves, e é exatamente aí que um prefixo trocado grava o CEP da
  // cobrança na rua do comercial sem o banco reclamar. O INSERT passou de 31 para
  // 49 marcadores neste commit — este caso é o que torna isso seguro de afirmar.
  const CADASTRO = {
    zipCode: '13010001',
    street: 'Rua do Cadastro',
    number: '11',
    complement: 'Casa',
    district: 'Centro',
    city: 'Campinas',
    state: 'SP',
  }
  const COBRANCA = {
    zipCode: '13020002',
    street: 'Rua da Cobrança',
    number: '22',
    complement: 'Bloco B',
    district: 'Cambuí',
    city: 'Valinhos',
    state: 'RJ',
  }
  const COMERCIAL = {
    zipCode: '13030003',
    street: 'Rua do Comercial',
    number: '33',
    complement: 'Andar 3',
    district: 'Taquaral',
    city: 'Vinhedo',
    state: 'MG',
  }
  const EMPREGADORA = {
    businessName: 'Metalúrgica Andrade S.A.',
    businessRole: 'Diretora de Compras',
    businessDocument: '99888777000166',
    foundedOn: '1998-03-17',
  }

  it('os três endereços voltam SEPARADOS, parte a parte, pelos três caminhos', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({
        legalName: 'Três Endereços LTDA',
        address: CADASTRO,
        billingAddress: COBRANCA,
        businessAddress: COMERCIAL,
      }),
    )

    expect(criado.address).toEqual(CADASTRO)
    expect(criado.billingAddress).toEqual(COBRANCA)
    expect(criado.businessAddress).toEqual(COMERCIAL)

    // Os três caminhos de leitura, não só a resposta do POST: o detalhe e a
    // LINHA da listagem são o mesmo DTO, e é da linha que o formulário se
    // alimenta.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode, detalhe.body).toBe(200)
    expect(detalhe.json().billingAddress).toEqual(COBRANCA)
    expect(detalhe.json().businessAddress).toEqual(COMERCIAL)

    const lista = await app.inject({
      method: 'GET',
      url: `/api/partners?q=${encodeURIComponent(String(criado.document))}`,
      headers: { cookie },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json().rows[0].billingAddress).toEqual(COBRANCA)
    expect(lista.json().rows[0].businessAddress).toEqual(COMERCIAL)
  })

  it('cobrança `null` é o caso COMUM, e não arrasta os outros dois', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // `null` na cobrança significa "é o mesmo endereço do cadastro" — o contrato
    // diz isso, e é por isso que o servidor NÃO copia o principal para cá:
    // repetir obrigaria a tela a manter os dois em sincronia e a errar na
    // primeira mudança de um só.
    const criado = await criar(
      base({ legalName: 'Só Cobrança Nula LTDA', address: CADASTRO, businessAddress: COMERCIAL }),
    )
    expect(criado.address).toEqual(CADASTRO)
    expect(criado.billingAddress).toBeNull()
    expect(criado.businessAddress).toEqual(COMERCIAL)
  })

  it('os quatro da empregadora voltam, e NÃO colapsam com o endereço comercial', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // Eles descrevem o mesmo vínculo de trabalho, mas são campos SOLTOS no
    // contrato — quem sabe onde a pessoa trabalha sem saber o endereço continua
    // sabendo. Colocá-los dentro de `businessAddress` faria a empregadora sumir
    // junto com o endereço em branco.
    const criado = await criar(base({ legalName: 'Empregadora Sem Endereço LTDA', ...EMPREGADORA }))
    expect(criado.businessAddress).toBeNull()
    expect(criado.businessName).toBe(EMPREGADORA.businessName)
    expect(criado.businessRole).toBe(EMPREGADORA.businessRole)
    expect(criado.businessDocument).toBe(EMPREGADORA.businessDocument)
    expect(criado.foundedOn).toBe(EMPREGADORA.foundedOn)
  })

  it('`foundedOn` volta como `YYYY-MM-DD`, sem deslocar o dia', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // A coluna é `date` e o driver entregaria um `Date` do JS, que serializado
    // passa pelo fuso: a oeste de Greenwich `1998-03-17` viraria `1998-03-16`.
    // O `::text` da consulta é o que impede isso, e este caso é o que prova.
    const criado = await criar(base({ legalName: 'Data Exata LTDA', foundedOn: '1998-03-17' }))
    expect(criado.foundedOn).toBe('1998-03-17')
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.json().foundedOn).toBe('1998-03-17')
  })

  it('`foundedOn` que não é data é 400 no schema, antes do handler', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // Medido, e é o que decide a forma do handler: se o `format: date` do
    // contrato NÃO fosse aplicado, `'abacaxi'` chegaria ao `INSERT` e viraria
    // `22007` — 500 no lugar de um campo recusado. Como é aplicado, `foundedOn`
    // vai com `?? null` e não precisa de guarda própria.
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ legalName: 'Data Torta LTDA', foundedOn: 'abacaxi' }),
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('duas pessoas da MESMA empregadora convivem — `businessDocument` não é `document`', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // `document` é UNIQUE no grupo. Se o CNPJ comercial tivesse sido gravado lá,
    // o segundo funcionário da mesma empresa levaria um 409 sobre um campo que a
    // tela nem mostra — e o primeiro teria a identidade trocada pela da
    // empregadora.
    const primeira = await criar(
      base({ legalName: 'Funcionária Um LTDA', businessDocument: '11222333000144' }),
    )
    const segunda = await criar(
      base({ legalName: 'Funcionário Dois LTDA', businessDocument: '11222333000144' }),
    )
    expect(primeira.businessDocument).toBe('11222333000144')
    expect(segunda.businessDocument).toBe('11222333000144')
    expect(primeira.document).not.toBe(segunda.document)
  })

  it('gravar sem tocar nos dezoito NÃO apaga nenhum deles', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({
        legalName: 'Muda Só a Razão LTDA',
        address: CADASTRO,
        billingAddress: COBRANCA,
        businessAddress: COMERCIAL,
        ...EMPREGADORA,
      }),
    )

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), legalName: 'Mudou Só a Razão LTDA' },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().legalName).toBe('Mudou Só a Razão LTDA')
    expect(r.json().address).toEqual(CADASTRO)
    expect(r.json().billingAddress).toEqual(COBRANCA)
    expect(r.json().businessAddress).toEqual(COMERCIAL)
    expect(r.json().businessName).toBe(EMPREGADORA.businessName)
    expect(r.json().foundedOn).toBe(EMPREGADORA.foundedOn)
  })

  it('omitidos são apagados — o PUT é integral no bloco 2 também', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(
      base({
        legalName: 'Perde os Dois LTDA',
        address: CADASTRO,
        billingAddress: COBRANCA,
        businessAddress: COMERCIAL,
        ...EMPREGADORA,
      }),
    )

    // O outro lado da mesma regra: sem isto, "o cliente mudou de emprego e agora
    // não tem empregadora" seria impossível de gravar. O endereço do CADASTRO
    // continua, porque este pedido o manda — é o teste de que os três são
    // independentes na escrita, e não só na leitura.
    const magro = corpoDe(criado)
    for (const campo of [
      'billingAddress',
      'businessAddress',
      'businessName',
      'businessRole',
      'businessDocument',
      'foundedOn',
    ]) {
      delete magro[campo]
    }
    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: magro,
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().address).toEqual(CADASTRO)
    expect(r.json().billingAddress).toBeNull()
    expect(r.json().businessAddress).toBeNull()
    expect(r.json().businessName).toBeNull()
    expect(r.json().businessRole).toBeNull()
    expect(r.json().businessDocument).toBeNull()
    expect(r.json().foundedOn).toBeNull()
  })

  it('branco vira null nas três formas de endereço e na empregadora', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const emBranco = {
      zipCode: '',
      street: '  ',
      number: '',
      complement: '',
      district: '',
      city: '',
      state: '',
    }
    const criado = await criar(
      base({
        legalName: 'Bloco 2 Em Branco LTDA',
        billingAddress: emBranco,
        businessAddress: emBranco,
        businessName: '   ',
        businessRole: '',
        businessDocument: '  ',
      }),
    )
    expect(criado.billingAddress).toBeNull()
    expect(criado.businessAddress).toBeNull()
    expect(criado.businessName).toBeNull()
    expect(criado.businessRole).toBeNull()
    expect(criado.businessDocument).toBeNull()
  })
})

/** Uma linha de apoio no `kind` pedido. Vai pelo DONO: `catalog_lookups` é da
 * ORGANIZAÇÃO, e este arquivo não exercita a escrita dela. */
// --- 11. a pessoa: tipo, RG, sexo e nascimento -------------------------------

describe('11. os seis campos do bloco 3', () => {
  // Valor DISTINTO por campo, pela terceira vez e pelo mesmo motivo: seis
  // marcadores novos entram num INSERT que já tinha quarenta e nove, e é aí que
  // uma troca de posição grava o sexo na coluna do órgão expedidor sem o banco
  // reclamar. `identityIssuer` e `identityIssuerState` são o par mais fácil de
  // trocar — os dois descrevem o mesmo órgão. Falsificado à mão: trocando os
  // dois no mapeador, este bloco reprova com `expected 'MG' to be 'SSP'`.
  const PESSOA = {
    personType: 'individual',
    identityDocument: '289456123',
    identityIssuer: 'SSP',
    identityIssuerState: 'MG',
    gender: 'Feminino',
    birthDate: '1979-11-04',
  }

  it('os seis voltam campo a campo, pelos três caminhos de leitura', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Pessoa Inteira LTDA', ...PESSOA }))

    expect(criado.personType).toBe(PESSOA.personType)
    expect(criado.identityDocument).toBe(PESSOA.identityDocument)
    expect(criado.identityIssuer).toBe(PESSOA.identityIssuer)
    expect(criado.identityIssuerState).toBe(PESSOA.identityIssuerState)
    expect(criado.gender).toBe(PESSOA.gender)
    expect(criado.birthDate).toBe(PESSOA.birthDate)

    // Os três caminhos, não só a resposta do POST — e aqui isso tem uma razão a
    // mais que nos blocos anteriores: o serializador do Fastify PODA o que o
    // response schema não declara. Campo com nome trocado no mapeador não
    // explode, ele SOME, e some igual nos três. Só o teste por HTTP pega isso;
    // `paraDto` devolve `Record<string, unknown>` e o `tsc` fica verde.
    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.statusCode, detalhe.body).toBe(200)
    expect(detalhe.json().identityDocument).toBe(PESSOA.identityDocument)
    expect(detalhe.json().identityIssuer).toBe(PESSOA.identityIssuer)
    expect(detalhe.json().identityIssuerState).toBe(PESSOA.identityIssuerState)
    expect(detalhe.json().gender).toBe(PESSOA.gender)

    const lista = await app.inject({
      method: 'GET',
      url: `/api/partners?q=${encodeURIComponent(String(criado.document))}`,
      headers: { cookie },
    })
    expect(lista.statusCode, lista.body).toBe(200)
    expect(lista.json().rows[0].personType).toBe(PESSOA.personType)
    expect(lista.json().rows[0].birthDate).toBe(PESSOA.birthDate)
  })

  it('`birthDate` e `foundedOn` convivem na mesma linha e não se confundem', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // O ponto do bloco inteiro. `foundedOn` é a fundação da EMPRESA onde a
    // pessoa trabalha (bloco 2); `birthDate` é o nascimento da PESSOA. Reusar
    // uma pela outra pareceria economia e apagaria um dos dois — a arquiteta
    // nasceu em 1979 e a empregadora dela foi fundada em 1998.
    const criado = await criar(
      base({
        legalName: 'Duas Datas LTDA',
        birthDate: '1979-11-04',
        foundedOn: '1998-03-17',
        businessName: 'Metalúrgica Andrade S.A.',
      }),
    )
    expect(criado.birthDate).toBe('1979-11-04')
    expect(criado.foundedOn).toBe('1998-03-17')
  })

  it('`birthDate` volta como `YYYY-MM-DD`', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // Este caso guarda o FORMATO de saída, e é honesto dizer o que ele NÃO
    // guarda. O `::text` da consulta segue `founded_on` e `hired_at`, mas o
    // deslocamento de fuso que ele evita **não é observável por aqui**: medido
    // nesta branch, sem o `::text` a resposta sai `1979-11-04` tanto em `-03`
    // quanto em `TZ=Asia/Tokyo`, porque o serializador do Fastify formata a
    // `Date` por componentes LOCAIS.
    //
    // O risco existe uma camada abaixo e foi medido: o driver entrega
    // `date` como `Date` à meia-noite LOCAL, e `JSON.stringify` puro sobre ela
    // dá `1979-11-03T15:00:00.000Z` em Tóquio — dia anterior. É a LESTE de
    // Greenwich, não a oeste como diz o comentário herdado de `consulta.ts`.
    // Quem depender de `JSON.stringify` em vez do serializador do schema perde
    // o dia; o `::text` é o que torna isso impossível de acontecer.
    const criado = await criar(base({ legalName: 'Dia Exato LTDA', birthDate: '1979-11-04' }))
    expect(criado.birthDate).toBe('1979-11-04')

    const detalhe = await app.inject({
      method: 'GET',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
    })
    expect(detalhe.json().birthDate).toBe('1979-11-04')
  })

  it('`birthDate` que não é data é 400 no schema, antes do handler', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // Sem o `format: date` aplicado, `'abacaxi'` chegaria ao INSERT e o Postgres
    // responderia `22007` — 500 no lugar de um campo recusado.
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ legalName: 'Data Torta LTDA', birthDate: 'abacaxi' }),
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('`personType` fora do vocabulário é 400 no schema, não 500 do CHECK', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // O contrato fecha o vocabulário (`individual`/`company`) e o `CHECK` da
    // `0029` o guarda no banco. Quem tem de responder é o SCHEMA, com 400: se o
    // `enum` não fosse aplicado, o `CHECK` reprovaria com `23514` e a tela
    // receberia 500 por um combo mal preenchido. O contraste com o caso de cima
    // é o que prova que o 400 vem do vocabulário e não do corpo inteiro —
    // `individual` passa e grava.
    const r = await app.inject({
      method: 'POST',
      url: '/api/partners',
      headers: { cookie },
      payload: base({ legalName: 'Terceiro Tipo LTDA', personType: 'juridica' }),
    })
    expect(r.statusCode, r.body).toBe(400)
  })

  it('a UF do RG é separada da UF do endereço — as duas divergem na mesma linha', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // Quem tirou o RG em Minas e mora em São Paulo. Reusar `address.state`
    // apagaria uma das duas, e o operador não teria como perceber: a tela
    // mostraria `SP` nos dois combos e pareceria certo.
    const criado = await criar(
      base({
        legalName: 'Mudou de Estado LTDA',
        identityIssuerState: 'MG',
        address: {
          zipCode: '01310100',
          street: 'Av. Paulista',
          number: '1000',
          complement: null,
          district: 'Bela Vista',
          city: 'São Paulo',
          state: 'SP',
        },
      }),
    )
    expect(criado.identityIssuerState).toBe('MG')
    expect((criado.address as unknown as { state: string }).state).toBe('SP')
  })

  it('gravar sem tocar nos seis NÃO apaga nenhum deles', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Mantém a Pessoa LTDA', ...PESSOA }))

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: { ...corpoDe(criado), legalName: 'Manteve a Pessoa LTDA' },
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().legalName).toBe('Manteve a Pessoa LTDA')
    expect(r.json().personType).toBe(PESSOA.personType)
    expect(r.json().identityDocument).toBe(PESSOA.identityDocument)
    expect(r.json().identityIssuer).toBe(PESSOA.identityIssuer)
    expect(r.json().identityIssuerState).toBe(PESSOA.identityIssuerState)
    expect(r.json().gender).toBe(PESSOA.gender)
    expect(r.json().birthDate).toBe(PESSOA.birthDate)
  })

  it('omitidos são apagados — o PUT é integral no bloco 3 também', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const criado = await criar(base({ legalName: 'Perde a Pessoa LTDA', ...PESSOA }))

    const corpo = corpoDe(criado)
    for (const campo of [
      'personType',
      'identityDocument',
      'identityIssuer',
      'identityIssuerState',
      'gender',
      'birthDate',
    ]) {
      delete corpo[campo]
    }

    const r = await app.inject({
      method: 'PUT',
      url: `/api/partners/${criado.id}`,
      headers: { cookie },
      payload: corpo,
    })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().personType).toBeNull()
    expect(r.json().identityDocument).toBeNull()
    expect(r.json().identityIssuer).toBeNull()
    expect(r.json().identityIssuerState).toBeNull()
    expect(r.json().gender).toBeNull()
    expect(r.json().birthDate).toBeNull()
  })

  it('texto em branco vira null, não string vazia', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // Campo limpo pelo operador chega como `''`. Gravado como string vazia, ele
    // deixa de ser "em branco" para toda consulta que testa `IS NULL` — e no
    // `person_type` seria pior: `''` não está no `CHECK`, e o INSERT viraria
    // `23514`, ou seja 500 por um combo limpo.
    const criado = await criar(
      base({
        legalName: 'Tudo em Branco LTDA',
        identityDocument: '',
        identityIssuer: '',
        identityIssuerState: '',
        gender: '',
      }),
    )
    expect(criado.identityDocument).toBeNull()
    expect(criado.identityIssuer).toBeNull()
    expect(criado.gender).toBeNull()
  })

  it('nenhum dos seis é ordenável nem filtrável — publicar dado não é publicar consulta', async () => {
    await trocarPara(banco.cenario.abacaxi)
    // A decisão está escrita na `0029` (sem índice) e na whitelist de
    // `consulta.ts`. Sem este caso, "não entra em sortBy" é comentário; com ele,
    // acrescentar `birthDate` à whitelist sem querer fica vermelho. E a recusa é
    // em VOZ ALTA: devolver a lista inteira com a tela mostrando o filtro
    // aplicado seria pior que 400.
    const ordenada = await app.inject({
      method: 'GET',
      url: '/api/partners?sortBy=birthDate',
      headers: { cookie },
    })
    expect(ordenada.statusCode, ordenada.body).toBe(400)

    const filtros = encodeURIComponent(
      JSON.stringify([{ id: 'identityDocument', operator: 'iLike', value: '289' }]),
    )
    const filtrada = await app.inject({
      method: 'GET',
      url: `/api/partners?filters=${filtros}`,
      headers: { cookie },
    })
    expect(filtrada.statusCode, filtrada.body).toBe(400)
  })
})

async function criarLookup(kind: string, nome: string): Promise<string> {
  // `code` é UNIQUE por `kind` (`uq_catalog_lookups_kind_code`) e os casos
  // dividem o mesmo banco: dois "Arquiteto" colidiriam no segundo caso.
  seqLookup += 1
  const { rows } = await banco.dono.query<{ id: string }>(
    'INSERT INTO catalog_lookups (kind, code, name) VALUES ($1,$2,$3) RETURNING id',
    [kind, `${kind}-${seqLookup}`, nome],
  )
  return rows[0]?.id as string
}

let seqLookup = 0

/** A linha inteira de volta como corpo de `PUT` — é o que o front faz. */
function corpoDe(linha: Record<string, unknown>): Record<string, unknown> {
  return {
    document: linha.document,
    legalName: linha.legalName,
    tradeName: linha.tradeName,
    email: linha.email,
    isCustomer: linha.isCustomer,
    isSupplier: linha.isSupplier,
    isProfessional: linha.isProfessional,
    code: linha.code,
    paymentTerms: linha.paymentTerms,
    active: linha.active,
    registration: linha.registration ?? null,
    payoutBankInfo: linha.payoutBankInfo ?? null,
    mobilePhone: linha.mobilePhone ?? null,
    businessPhone: linha.businessPhone ?? null,
    homePhone: linha.homePhone ?? null,
    fax: linha.fax ?? null,
    address: linha.address ?? null,
    // Bloco 2: o front devolve os três endereços como vieram, e é isso que faz
    // o caso de "gravar sem tocar" medir o corpo que a tela realmente manda.
    billingAddress: linha.billingAddress ?? null,
    businessAddress: linha.businessAddress ?? null,
    businessName: linha.businessName ?? null,
    businessRole: linha.businessRole ?? null,
    businessDocument: linha.businessDocument ?? null,
    foundedOn: linha.foundedOn ?? null,
    // Bloco 3: a pessoa. Mesma razão dos de cima — a tela devolve a linha
    // inteira, e sem eles o caso de "gravar sem tocar" mediria um corpo que
    // nenhum formulário manda.
    personType: linha.personType ?? null,
    identityDocument: linha.identityDocument ?? null,
    identityIssuer: linha.identityIssuer ?? null,
    identityIssuerState: linha.identityIssuerState ?? null,
    gender: linha.gender ?? null,
    birthDate: linha.birthDate ?? null,
    // Os seis da fase 1 entram aqui porque é isto que o front faz: devolve a
    // linha inteira e muda uma coisa só. Sem eles, o caso de "gravar sem tocar"
    // testaria um corpo que nenhuma tela manda.
    stateRegistration: linha.stateRegistration ?? null,
    ruralProducerRegistration: linha.ruralProducerRegistration ?? null,
    categoryId: linha.categoryId ?? null,
    specifierId: linha.specifierId ?? null,
    notes: linha.notes ?? null,
    facebook: linha.facebook ?? null,
    instagram: linha.instagram ?? null,
    parentId: linha.parentId ?? null,
  }
}
