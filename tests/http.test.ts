/**
 * A borda HTTP, contra Postgres real e com o servidor montado a partir do
 * CONTRATO — não de rotas escritas à mão para o teste.
 *
 * O que estes testes protegem, em uma frase: **o RLS confia no GUC, e o GUC não
 * pode confiar no cliente.** A política do Postgres é impecável e continuaria
 * impecável protegendo um recorte escolhido por quem chama. A ordem 401 → 400 →
 * 403 é o que fecha isso, e é o que a maior parte do arquivo mede.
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

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

/** Loga e devolve o cookie de sessão, que é o único estado que o cliente tem. */
async function entrar(email: string, senha = pessoas.senha): Promise<string> {
  const resposta = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: senha },
  })
  expect(resposta.statusCode, resposta.body).toBe(200)
  const cookie = resposta.cookies.find((c) => c.name === 'cabinet_sessao')
  if (!cookie) throw new Error('login não devolveu cookie de sessão')
  return `${cookie.name}=${cookie.value}`
}

// --- prova de vida -------------------------------------------------------------

describe('saúde', () => {
  it('/health responde sem sessão, e carimba a identidade do binário', async () => {
    const r = await app.inject({ method: 'GET', url: '/health' })
    expect(r.statusCode).toBe(200)
    // `version` e `commit` chegaram OBRIGATÓRIOS pelo `sync:contract` da fase C
    // do G10, e derrubavam esta rota com 500. Sem carimbo no ambiente os dois
    // saem `desconhecido` — LITERAL, nunca vazio nem ausente: o contrato
    // distingue "imagem mal construída" de "servidor velho", e campo ausente
    // confundiria os dois.
    expect(r.json()).toEqual({ status: 'ok', version: 'desconhecido', commit: 'desconhecido' })
  })

  it('com carimbo no ambiente, `/health` devolve o carimbo', async () => {
    // O caso que impede o `desconhecido` de virar constante: sem ele, alguém
    // podendo trocar a leitura do ambiente por um literal não reprovaria nada, e
    // a rota que existe para dizer QUAL CÓDIGO ESTÁ NO AR passaria a dizer
    // sempre a mesma coisa.
    const antes = { v: process.env.APP_VERSION, c: process.env.APP_COMMIT }
    process.env.APP_VERSION = 'v0.3.1-12-g844b360'
    process.env.APP_COMMIT = '844b360'
    try {
      const r = await app.inject({ method: 'GET', url: '/health' })
      expect(r.json()).toEqual({
        status: 'ok',
        version: 'v0.3.1-12-g844b360',
        commit: '844b360',
      })
    } finally {
      if (antes.v === undefined) delete process.env.APP_VERSION
      else process.env.APP_VERSION = antes.v
      if (antes.c === undefined) delete process.env.APP_COMMIT
      else process.env.APP_COMMIT = antes.c
    }
  })

  it('/health/db diz que o schema está em dia', async () => {
    const r = await app.inject({ method: 'GET', url: '/health/db' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ status: 'ok', pendingMigrations: 0 })
  })
})

// --- 1. sem sessão → 401 -------------------------------------------------------

describe('1. sem sessão o pedido para em 401', () => {
  it('listagem de domínio sem cookie é 401 em problem+json', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/products' })
    expect(r.statusCode).toBe(401)
    expect(r.headers['content-type']).toContain('application/problem+json')
    // O título é o do TIPO, em PT-BR, e a tela o imprime como veio.
    expect(r.json()).toMatchObject({ status: 401, title: 'Sem sessão' })
  })

  it('401 vem ANTES do 400 de validação', async () => {
    // Sem isto invertido, um anônimo descobriria o formato aceito pela rota
    // mandando lixo — o 400 contaria o que o 401 não devia deixar contar.
    const r = await app.inject({ method: 'GET', url: '/api/products?page=abacaxi' })
    expect(r.statusCode).toBe(401)
  })

  it('credencial errada é 401 com a MESMA mensagem de e-mail inexistente', async () => {
    const inexistente = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'ninguem@cabinet.test', password: 'seja-la-o-que-for' },
    })
    const senhaErrada = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoas.operador.email, password: 'senha-errada-mesmo' },
    })

    expect(inexistente.statusCode).toBe(401)
    expect(senhaErrada.statusCode).toBe(401)
    // Mensagens diferentes contariam a um anônimo quais e-mails têm conta aqui.
    expect(inexistente.json().detail).toBe(senhaErrada.json().detail)
  })

  // Os dois 401 do servidor, um caso para cada `type`. O status é o mesmo e o
  // vocabulário do contrato existe justamente porque ele é grosso demais: quem
  // trata o 401 pelo tipo tem de saber se a sessão sumiu ou se a credencial não
  // serve. Confundir os dois fecha um laço — a resposta do próprio login manda
  // ir para o login.

  it('sem sessão, o 401 de domínio se declara `sem-sessao`', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/products' })

    expect(r.statusCode).toBe(401)
    expect(r.json()).toMatchObject({
      type: 'urn:cabinet:erro:sem-sessao',
      title: 'Sem sessão',
    })
  })

  it('credencial recusada é `about:blank`, nunca `sem-sessao`', async () => {
    const inexistente = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'ninguem@cabinet.test', password: 'seja-la-o-que-for' },
    })
    const senhaErrada = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoas.operador.email, password: 'senha-errada-mesmo' },
    })

    // O contrato reserva a URN para sessão ausente/expirada e escreve na tabela
    // do `ProblemType` que o 401 do login NÃO é ela. `about:blank` porque o
    // vocabulário não tem tipo de credencial recusada, e inventar um aqui seria
    // emitir o que a tela não pode tratar.
    for (const r of [inexistente, senhaErrada]) {
      expect(r.statusCode, r.body).toBe(401)
      // `about:blank` não tem título próprio: ele é a frase do STATUS, e é o
      // outro cabeçalho que o operador lê no mesmo 401.
      expect(r.json()).toMatchObject({ type: 'about:blank', title: 'Não autenticado' })
    }
  })

  it('o 415 do Fastify também sai com frase, não com `Error`', async () => {
    // `application/xml` não tem parser (`text/plain` tem, e por isso não serve
    // para medir isto). O status não está na tabela do contrato e cai no balde
    // da FAIXA — ver `tituloDe`, em `src/core/http/problema.ts`.
    const r = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'content-type': 'application/xml' },
      payload: '<login/>',
    })

    expect(r.statusCode).toBe(415)
    expect(r.json()).toMatchObject({ type: 'about:blank', title: 'Requisição inválida' })
  })
})

// --- 2. sessão: o que ela sabe e o que ela troca --------------------------------

describe('2. sessão', () => {
  it('login abre sessão e /auth/me devolve o que o contrato pede', async () => {
    const cookie = await entrar(pessoas.operador.email)
    const r = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } })

    expect(r.statusCode).toBe(200)
    const sessao = r.json()
    expect(sessao.employeeId).toBe(pessoas.operador.id)
    expect(sessao.organizationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(sessao.activeTenantId).toBe(banco.cenario.abacaxi)
    expect(sessao.mustChangePassword).toBe(false)
    expect(sessao.displayName).toBe('Pessoa operador')
    expect(Date.parse(sessao.expiresAt)).toBeGreaterThan(Date.now())
  })

  it('o cookie é opaco: não carrega empresa nem papel', async () => {
    // Se carregasse, trocar de empresa seria coisa que o cliente faz sozinho, e
    // o vínculo deixaria de ser conferido no servidor.
    const cookie = await entrar(pessoas.operador.email)
    expect(cookie).not.toContain(banco.cenario.abacaxi)
    expect(cookie).not.toContain(pessoas.operador.id)
  })

  it('/auth/tenants traz os dois vínculos, com papel e features da empresa', async () => {
    const cookie = await entrar(pessoas.operador.email)
    const r = await app.inject({ method: 'GET', url: '/auth/tenants', headers: { cookie } })

    expect(r.statusCode).toBe(200)
    const vinculos = r.json() as Array<{ tenantId: string; features: string[]; role: string }>
    expect(vinculos).toHaveLength(2)
    const abacaxi = vinculos.find((v) => v.tenantId === banco.cenario.abacaxi)
    const uva = vinculos.find((v) => v.tenantId === banco.cenario.uva)
    expect(abacaxi?.role).toBe('admin')
    expect(abacaxi?.features).toEqual(['suppliers', 'professionals'])
    // Empresa sem recurso opcional devolve `[]`, nunca omite o campo: ausência
    // viraria "não sei" e a tela teria de adivinhar entre esconder e mostrar.
    expect(uva?.features).toEqual([])
  })

  it('quem não tem vínculo nenhum entra com empresa ativa nula', async () => {
    const cookie = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } })
    expect(r.json().activeTenantId).toBeNull()
  })

  it('logout derruba a sessão', async () => {
    const cookie = await entrar(pessoas.operador.email)
    const saida = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie } })
    expect(saida.statusCode).toBe(204)

    const depois = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } })
    expect(depois.statusCode).toBe(401)
  })
})

// --- 3. a listagem enxerga só a empresa ativa -----------------------------------

describe('3. listagem de produtos', () => {
  it('devolve {rows,total} com o catálogo do GRUPO', async () => {
    const cookie = await entrar(pessoas.operador.email)
    const r = await app.inject({ method: 'GET', url: '/api/products', headers: { cookie } })

    expect(r.statusCode).toBe(200)
    const pagina = r.json() as { rows: Array<{ code: string }>; total: number }
    const codigos = pagina.rows.map((l) => l.code)
    expect(codigos).toContain(banco.cenario.codigoAbacaxi)
    expect(codigos).toContain(banco.cenario.codigoUva)
    expect(pagina.total).toBe(codigos.length)
  })

  it('trocar a empresa ativa NÃO muda o catálogo — e isso é o desenho', async () => {
    // Até a migração `0005` esta rota era recortada por empresa, e o teste aqui
    // afirmava o contrário do que afirma agora. A mudança não é de comportamento
    // acidental: o contrato não tem campo de empresa em `ProductWriteRequest`, e
    // duas empresas do mesmo grupo compartilham o cadastro em vez de digitá-lo
    // duas vezes.
    //
    // **O que É por empresa continua sendo — só não aparece AQUI.** Preço,
    // estoque e mínimo vivem em `product_tenant` e saem em `ProductVariantDto`,
    // via `GET /api/products/{id}` — que já está de pé, e cujo recorte
    // `catalogo.test.ts` prova com a MESMA variante custando dois preços.
    const cookie = await entrar(pessoas.operador.email)
    const naAbacaxi = await app.inject({ method: 'GET', url: '/api/products', headers: { cookie } })

    const troca = await app.inject({
      method: 'PUT',
      url: '/auth/active-tenant',
      headers: { cookie },
      payload: { tenantId: banco.cenario.uva },
    })
    expect(troca.statusCode).toBe(204)

    const naUva = await app.inject({ method: 'GET', url: '/api/products', headers: { cookie } })
    const codigos = (resposta: typeof naUva) =>
      (resposta.json() as { rows: Array<{ code: string }> }).rows.map((l) => l.code).sort()

    expect(codigos(naUva)).toEqual(codigos(naAbacaxi))
    expect(codigos(naUva)).toEqual(
      expect.arrayContaining([banco.cenario.codigoAbacaxi, banco.cenario.codigoUva]),
    )
  })

  it('sem empresa ativa a leitura é lista VAZIA, não erro', async () => {
    // Semântica do contrato. Operador recém-criado, ainda sem vínculo, vê tela
    // vazia — 400 aqui quebraria a tela de quem não fez nada errado.
    const cookie = await entrar(pessoas.semVinculo.email)
    const r = await app.inject({ method: 'GET', url: '/api/products', headers: { cookie } })

    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ rows: [], total: 0 })
  })

  it('busca, página e tamanho respondem como o contrato manda', async () => {
    const cookie = await entrar(pessoas.operador.email)

    const busca = await app.inject({
      method: 'GET',
      url: `/api/products?q=${banco.cenario.codigoAbacaxi}`,
      headers: { cookie },
    })
    expect(busca.json().rows).toHaveLength(1)

    // `page` é 1-based: a página 1 traz linha, e uma página muito além do fim
    // traz zero — sem erro, que é o comportamento de listagem paginada.
    const paginaUm = await app.inject({
      method: 'GET',
      url: '/api/products?page=1&pageSize=1',
      headers: { cookie },
    })
    expect(paginaUm.json().rows).toHaveLength(1)
    expect(paginaUm.json().total).toBeGreaterThan(0)

    const longe = await app.inject({
      method: 'GET',
      url: '/api/products?page=999&pageSize=1',
      headers: { cookie },
    })
    expect(longe.statusCode).toBe(200)
    expect(longe.json().rows).toEqual([])
  })

  it('sortBy fora da whitelist é 400, nunca ordenação ignorada em silêncio', async () => {
    const cookie = await entrar(pessoas.operador.email)
    const r = await app.inject({
      method: 'GET',
      url: '/api/products?sortBy=password_hash',
      headers: { cookie },
    })
    expect(r.statusCode).toBe(400)
    // O discriminador de máquina viaja em `type`. Um campo extra não sobreviveria:
    // `ProblemDetails` do contrato tem shape fechado e o serializador o apagaria.
    expect(r.json()).toMatchObject({
      status: 400,
      type: 'urn:cabinet:erro:ordenacao-invalida',
    })
  })
})

// --- 4. os dois 403 -------------------------------------------------------------

describe('4. barrado, e barrado com 403', () => {
  it('empresa sem vínculo é 403 — nem 401, nem lista da empresa errada', async () => {
    const cookie = await entrar(pessoas.trocaSenha.email)
    const r = await app.inject({
      method: 'PUT',
      url: '/auth/active-tenant',
      headers: { cookie },
      payload: { tenantId: banco.cenario.uva },
    })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:sem-vinculo-com-empresa' })
  })

  it('mustChangePassword bloqueia domínio com 403, NUNCA com 401', async () => {
    // 401 diria "sua credencial não vale" e o cliente tentaria logar de novo,
    // num laço. A credencial vale; o que falta é um passo.
    const cookie = await entrar(pessoas.trocaSenha.email)
    const r = await app.inject({ method: 'GET', url: '/api/products', headers: { cookie } })

    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:senha-precisa-trocar' })
  })

  it('mas /auth/* continua alcançável para quem precisa trocar a senha', async () => {
    const cookie = await entrar(pessoas.trocaSenha.email)
    const eu = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } })
    expect(eu.statusCode).toBe(200)
    expect(eu.json().mustChangePassword).toBe(true)
  })
})

// --- 5. troca de senha ----------------------------------------------------------

describe('5. troca de senha', () => {
  it('destrava o domínio e derruba a senha antiga', async () => {
    const cookie = await entrar(pessoas.trocaSenha.email)
    const nova = 'outra-senha-bem-maior'

    const troca = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { cookie },
      payload: { currentPassword: pessoas.senha, newPassword: nova },
    })
    expect(troca.statusCode).toBe(204)

    // A sessão continua de pé e o domínio destravou.
    const novoCookie = troca.cookies.find((c) => c.name === 'cabinet_sessao')
    const seguir = `cabinet_sessao=${novoCookie?.value ?? ''}`
    const produtos = await app.inject({
      method: 'GET',
      url: '/api/products',
      headers: { cookie: seguir },
    })
    expect(produtos.statusCode).toBe(200)

    // A senha velha não entra mais; a nova entra.
    const velha = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoas.trocaSenha.email, password: pessoas.senha },
    })
    expect(velha.statusCode).toBe(401)
    await entrar(pessoas.trocaSenha.email, nova)
  })

  it('senha atual errada é 400, não 401', async () => {
    // 401 aqui derrubaria a sessão de quem só errou a digitação.
    const cookie = await entrar(pessoas.operador.email)
    const r = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { cookie },
      payload: { currentPassword: 'nao-e-essa', newPassword: 'uma-senha-nova-longa' },
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ type: 'urn:cabinet:erro:senha-atual-invalida' })
  })
})

// --- 6. o contrato é a fronteira ------------------------------------------------

describe('6. o contrato é a fronteira', () => {
  it('caminho fora do contrato é 404 em problem+json', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/inventado' })
    expect(r.statusCode).toBe(404)
    expect(r.json()).toMatchObject({ status: 404 })
  })

  // Não há mais teste de "operação do contrato ainda não implementada é 501":
  // este PR fecha a ÚLTIMA que faltava — as 69 operações têm handler. A
  // máquina segue de pé (operationResolver do glue, em servidor.ts) para a
  // próxima operação que o contrato ganhar; quando isso acontecer, o teste
  // volta a ter para onde apontar.

  it('validação do schema do contrato responde 400 sem handler escrever nada', async () => {
    const cookie = await entrar(pessoas.operador.email)
    const r = await app.inject({
      method: 'PUT',
      url: '/auth/active-tenant',
      headers: { cookie },
      payload: { tenantId: 'isto-não-é-uuid' },
    })
    expect(r.statusCode).toBe(400)
  })
})
