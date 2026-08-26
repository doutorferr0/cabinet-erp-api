/**
 * SENHA INICIAL — a porta que `SENHA_INUTILIZAVEL` prometia (web#359).
 *
 * `CreateEmployee` grava um sentinela que nenhuma senha satisfaz, e a
 * consequência declarada era "a pessoa é cadastrada e ainda não consegue
 * entrar". `POST /api/employees/{id}/reset-password` é o caminho que faltava, e
 * esta bateria mede as QUATRO promessas dele:
 *
 * 1. o SERVIDOR gera (forma humana, sem ambíguos) e devolve UMA vez;
 * 2. a provisória ENTRA — e entra obrigada a trocar (`mustChangePassword`);
 * 3. repetir a chamada invalida a anterior e DERRUBA as sessões da pessoa;
 * 4. o rastro fica em `audit_log` SEM a senha.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco, vincular } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

/** 12 do alfabeto sem ambíguos — sem 0/O, 1/l/I. A forma é contrato com o humano. */
const FORMA_DA_PROVISORIA = /^[abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789]{12}$/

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
  cookie = await entrar(pessoas.operador.email, pessoas.senha)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(email: string, senha: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

/** Cria pelo PRÓPRIO contrato — o fluxo da tela, não um INSERT que o atalha. */
async function criarPeloContrato(): Promise<{ id: string; email: string }> {
  const email = `${randomUUID().slice(0, 8)}@cabinet.test`
  const r = await app.inject({
    method: 'POST',
    url: '/api/employees',
    headers: { cookie },
    payload: { name: 'Pessoa Nova', document: null, email, phone: null, active: true },
  })
  expect(r.statusCode, r.body).toBe(201)
  return { id: r.json().id as string, email }
}

async function resetar(id: string, comCookie = cookie) {
  return app.inject({
    method: 'POST',
    url: `/api/employees/${id}/reset-password`,
    headers: { cookie: comCookie },
  })
}

describe('a provisória nasce no servidor e entra obrigada a trocar', () => {
  it('cria → reset → login com a provisória → troca → login com a definitiva', async () => {
    const pessoa = await criarPeloContrato()

    // Antes do reset a conta não entra: o sentinela não satisfaz senha nenhuma.
    const antes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoa.email, password: 'qualquer-coisa-8' },
    })
    expect(antes.statusCode).toBe(401)

    const r = await resetar(pessoa.id)
    expect(r.statusCode, r.body).toBe(200)
    const { temporaryPassword } = r.json() as { temporaryPassword: string }
    expect(temporaryPassword).toMatch(FORMA_DA_PROVISORIA)

    // A provisória ENTRA — e o login já avisa que a troca é obrigatória.
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoa.email, password: temporaryPassword },
    })
    expect(login.statusCode, login.body).toBe(200)
    expect(login.json()).toEqual({ mustChangePassword: true })

    const c = login.cookies.find((x) => x.name === 'cabinet_sessao')
    const cookieDela = `${c?.name}=${c?.value}`
    const troca = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { cookie: cookieDela },
      payload: { currentPassword: temporaryPassword, newPassword: 'senha-propria-12' },
    })
    expect(troca.statusCode, troca.body).toBe(204)

    // A definitiva entra SEM a obrigação — e a provisória morreu na troca.
    const depois = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoa.email, password: 'senha-propria-12' },
    })
    expect(depois.statusCode).toBe(200)
    expect(depois.json()).toEqual({ mustChangePassword: false })
    const provisoriaMorta = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoa.email, password: temporaryPassword },
    })
    expect(provisoriaMorta.statusCode).toBe(401)
  })

  it('repetir o reset invalida a anterior e derruba as sessões da pessoa', async () => {
    const pessoa = await criarPeloContrato()
    const primeira = (await (await resetar(pessoa.id)).json()).temporaryPassword as string

    const sessaoDela = await entrar(pessoa.email, primeira)

    const segunda = (await (await resetar(pessoa.id)).json()).temporaryPassword as string
    expect(segunda).not.toBe(primeira)

    // A primeira senha morreu…
    const comAPrimeira = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoa.email, password: primeira },
    })
    expect(comAPrimeira.statusCode).toBe(401)

    // …e a sessão aberta com ela morreu junto — mesma regra do change-password:
    // senha trocada porque alguém pode estar com a antiga é senha cujas sessões
    // antigas não podem ficar.
    const sessaoAntiga = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { cookie: sessaoDela },
    })
    expect(sessaoAntiga.statusCode).toBe(401)
  })

  it('o rastro diz reset-password em employees — e NÃO carrega a senha', async () => {
    const pessoa = await criarPeloContrato()
    const r = await resetar(pessoa.id)
    const { temporaryPassword } = r.json() as { temporaryPassword: string }

    const rastros = await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{
        table_name: string
        action: string
        payload: unknown
      }>(
        `SELECT table_name, action, payload FROM audit_log
          WHERE action = 'reset-password' ORDER BY at DESC LIMIT 1`,
      )
      return rows
    })
    expect(rastros).toHaveLength(1)
    expect(rastros[0]?.table_name).toBe('employees')
    // O log é append-only e não é lugar de credencial, nem provisória.
    expect(JSON.stringify(rastros[0])).not.toContain(temporaryPassword)
  })
})

describe('as recusas', () => {
  it('colaborador inexistente é 404; id que não é uuid é 400 do contrato', async () => {
    const sumido = await resetar(randomUUID())
    expect(sumido.statusCode).toBe(404)

    const torto = await resetar('nao-e-uuid')
    expect(torto.statusCode).toBe(400)
  })

  it('papel sem colaboradores:gerenciar toma 403 — dar credencial é dar acesso', async () => {
    // `operator-full` escreve em quase tudo, MENOS na família de quem dá acesso
    // a quem — a mesma linha da matriz que fecha `/api/employees` inteiro.
    const sufixo = randomUUID().slice(0, 8)
    const { rows } = await banco.dono.query<{ id: string }>(
      `INSERT INTO employees (email, name, password_hash, must_change_password)
       SELECT $1, 'Operadora Completa', password_hash, false FROM employees WHERE id = $2
       RETURNING id`,
      [`${sufixo}@cabinet.test`, pessoas.operador.id],
    )
    const operadora = rows[0]?.id as string
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await vincular(cliente, banco.cenario.abacaxi, operadora, 'operator-full')
    })

    const cookieDela = await entrar(`${sufixo}@cabinet.test`, pessoas.senha)
    const alvo = await criarPeloContrato()
    const recusado = await resetar(alvo.id, cookieDela)
    expect(recusado.statusCode, recusado.body).toBe(403)
    expect(recusado.json().type).toBe('urn:cabinet:erro:papel-insuficiente')
  })
})
