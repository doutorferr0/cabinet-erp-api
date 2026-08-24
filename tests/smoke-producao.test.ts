/**
 * O SMOKE DE PRODUÇÃO TEM DE SABER FICAR VERMELHO.
 *
 * `scripts/smoke-producao.mjs` é a única guarda que olha para a VPS, e é a mais
 * fácil de todas de esvaziar sem ninguém notar: um `status === 200` a mais, uma
 * asserção comentada "só para destravar o CI", e ela segue verde para sempre
 * enquanto o CORS derrete de novo — que é exatamente o defeito que a fez nascer.
 *
 * Mesma família do `pnpm test:prova-negativa`: guarda que só foi vista passando
 * não foi medida. Aqui cada conferência do smoke é exercida pelos casos que ela
 * DEVE reprovar. Nada disto toca a rede — o transporte fica no script, as
 * asserções ficam separadas justamente para caberem aqui.
 */

import { describe, expect, it } from 'vitest'
import {
  conferirCookieDeSessao,
  conferirCorsDaResposta,
  conferirPagina,
  conferirPreflightPermitido,
  conferirPreflightRecusado,
  conferirSessao,
} from '../scripts/smoke-producao.mjs'

const ORIGEM = 'https://app.cabinetonline.cc'

function preflightBom(sobrescritas: Record<string, string | null> = {}): Headers {
  const base: Record<string, string> = {
    'access-control-allow-origin': ORIGEM,
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
    'access-control-allow-headers': 'content-type',
  }
  const cabecalhos = new Headers()
  for (const [nome, valor] of Object.entries({ ...base, ...sobrescritas })) {
    if (valor !== null) cabecalhos.set(nome, valor)
  }
  return cabecalhos
}

const COOKIE_BOM = 'cabinet_sessao=abc.def; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200'

describe('preflight que tem de passar', () => {
  it('aceita a resposta que a produção dá hoje', () => {
    expect(() => conferirPreflightPermitido(preflightBom(), ORIGEM)).not.toThrow()
  })

  // O defeito que originou tudo isto: a origem do front sai da lista, o servidor
  // responde 204 sem `allow-origin`, e o navegador recusa toda chamada.
  it('reprova quando a origem do front sumiu da lista', () => {
    expect(() =>
      conferirPreflightPermitido(preflightBom({ 'access-control-allow-origin': null }), ORIGEM),
    ).toThrow(/ORIGENS_PERMITIDAS/)
  })

  it('reprova quando o servidor libera OUTRA origem', () => {
    expect(() =>
      conferirPreflightPermitido(
        preflightBom({ 'access-control-allow-origin': 'https://outro.exemplo' }),
        ORIGEM,
      ),
    ).toThrow(/access-control-allow-origin/)
  })

  it('reprova sem allow-credentials — sem ele o cookie não viaja', () => {
    expect(() =>
      conferirPreflightPermitido(
        preflightBom({ 'access-control-allow-credentials': null }),
        ORIGEM,
      ),
    ).toThrow(/allow-credentials/)
  })

  // O padrão do plugin é `GET,HEAD,POST`. Apagar a lista explícita deixa o
  // preflight verde e mata toda edição da tela.
  it('reprova quando os métodos voltam ao padrão do plugin', () => {
    expect(() =>
      conferirPreflightPermitido(
        preflightBom({ 'access-control-allow-methods': 'GET, HEAD, POST' }),
        ORIGEM,
      ),
    ).toThrow(/PUT, PATCH, DELETE/)
  })

  it('reprova sem content-type — nenhum corpo JSON atravessa', () => {
    expect(() =>
      conferirPreflightPermitido(preflightBom({ 'access-control-allow-headers': null }), ORIGEM),
    ).toThrow(/content-type/)
  })
})

// O preflight e a resposta real são dois caminhos no plugin, e o `allow-methods`
// só existe no primeiro. Cobrar a lista de métodos da resposta do login foi o
// primeiro defeito que este smoke encontrou — nele mesmo.
describe('CORS da resposta de verdade', () => {
  it('aceita origem + credentials, sem cobrar a negociação do preflight', () => {
    const real = new Headers({
      'access-control-allow-origin': ORIGEM,
      'access-control-allow-credentials': 'true',
    })
    expect(() => conferirCorsDaResposta(real, ORIGEM)).not.toThrow()
  })

  it('reprova resposta 200 sem allow-origin — o navegador joga o corpo fora', () => {
    const muda = new Headers({ 'access-control-allow-credentials': 'true' })
    expect(() => conferirCorsDaResposta(muda, ORIGEM)).toThrow(/joga a resposta fora/)
  })

  it('reprova resposta sem allow-credentials — o Set-Cookie é descartado', () => {
    const semCredencial = new Headers({ 'access-control-allow-origin': ORIGEM })
    expect(() => conferirCorsDaResposta(semCredencial, ORIGEM)).toThrow(/allow-credentials/)
  })
})

describe('preflight que tem de ser recusado', () => {
  it('aceita o 204 sem allow-origin', () => {
    expect(() => conferirPreflightRecusado(new Headers())).not.toThrow()
  })

  // Um servidor que reflete a origem passaria em TODAS as asserções do caso
  // permitido. É este teste, e só ele, que separa "o front está na lista" de
  // "qualquer site entra".
  it('reprova quando o servidor reflete a origem do pedido', () => {
    const refletido = new Headers({ 'access-control-allow-origin': 'https://qualquer.exemplo' })
    expect(() => conferirPreflightRecusado(refletido, 'https://qualquer.exemplo')).toThrow(
      /refletindo a origem/,
    )
  })
})

describe('cookie de sessão', () => {
  it('devolve o par nome=valor para reapresentar', () => {
    expect(conferirCookieDeSessao([COOKIE_BOM])).toBe('cabinet_sessao=abc.def')
  })

  it('reprova quando o login não manda cookie nenhum', () => {
    expect(() => conferirCookieDeSessao([])).toThrow(/não devolveu Set-Cookie/)
  })

  it('ignora cookies de terceiros e cobra o da sessão', () => {
    expect(() => conferirCookieDeSessao(['__cf_bm=xyz; Path=/; HttpOnly'])).toThrow(/__cf_bm/)
  })

  // `secure` só é ligado com NODE_ENV=production: esta asserção é, de lambuja,
  // a prova de que a imagem no ar subiu com o ambiente certo.
  it('reprova sem Secure — a imagem subiu sem NODE_ENV=production', () => {
    expect(() =>
      conferirCookieDeSessao(['cabinet_sessao=abc; Path=/; HttpOnly; SameSite=Lax']),
    ).toThrow(/NODE_ENV=production/)
  })

  it('reprova sem HttpOnly', () => {
    expect(() =>
      conferirCookieDeSessao(['cabinet_sessao=abc; Path=/; Secure; SameSite=Lax']),
    ).toThrow(/HttpOnly/)
  })

  it('reprova com SameSite=None', () => {
    expect(() =>
      conferirCookieDeSessao(['cabinet_sessao=abc; Path=/; HttpOnly; Secure; SameSite=None']),
    ).toThrow(/SameSite/)
  })

  it('reprova sem Path=/', () => {
    expect(() =>
      conferirCookieDeSessao(['cabinet_sessao=abc; Path=/auth; HttpOnly; Secure; SameSite=Lax']),
    ).toThrow(/Path=\//)
  })
})

describe('a sessão que /auth/me descreve', () => {
  const sessaoBoa = {
    organizationId: '11111111-1111-1111-1111-111111111111',
    employeeId: '22222222-2222-2222-2222-222222222222',
    activeTenantId: '33333333-3333-3333-3333-333333333333',
    expiresAt: '2026-08-24T00:00:00.000Z',
    mustChangePassword: false,
  }

  it('aceita a sessão de uma sonda vinculada', () => {
    expect(() => conferirSessao(sessaoBoa)).not.toThrow()
  })

  // Sem esta asserção, uma semeadura pela metade sai VERDE: a listagem responde
  // `{rows:[],total:0}` com status 200, por semântica do contrato.
  it('reprova quando a sonda perdeu o vínculo com a empresa', () => {
    expect(() => conferirSessao({ ...sessaoBoa, activeTenantId: null })).toThrow(/lista VAZIA/)
  })

  it('reprova com mustChangePassword ligado — todo domínio responde 403', () => {
    expect(() => conferirSessao({ ...sessaoBoa, mustChangePassword: true })).toThrow(
      /mustChangePassword/,
    )
  })
})

describe('a listagem', () => {
  it('aceita página vazia — total é dado da empresa, não asserção', () => {
    expect(() => conferirPagina({ rows: [], total: 0 })).not.toThrow()
  })

  it('reprova corpo sem rows', () => {
    expect(() => conferirPagina({ items: [] })).toThrow(/rows/)
  })

  it('reprova total que não é inteiro', () => {
    expect(() => conferirPagina({ rows: [], total: '0' })).toThrow(/total/)
  })
})
