#!/usr/bin/env node
/**
 * SMOKE DE PRODUÇÃO — prova diária de vida contra `api.cabinetonline.cc`.
 *
 * Existe por uma regressão real: a lista de origens do CORS ficou defasada por
 * SEMANAS e ninguém mediu. Nada quebrou no CI, nada quebrou no dev — o front
 * chega pelo proxy do Vite, mesma origem, e ali o CORS nem entra em cena. O
 * defeito só apareceu quando o site real nasceu e toda escrita morreu no
 * preflight. É a classe de defeito que o teste de unidade NÃO pega, porque não
 * mora no código: mora na diferença entre o que a `main` diz e o que a VPS está
 * servindo.
 *
 * Por isso o alvo é a produção de verdade, pela internet, e não um servidor
 * montado em memória. Servidor montado em memória prova o código; este prova o
 * DEPLOY — imagem publicada, tunnel, cookie atravessando o Cloudflare, migração
 * aplicada, semeadura de pé.
 *
 * ## O que ele NÃO faz
 *
 * **Não grava dado de negócio.** Nenhum passo é escrita de domínio. A garantia
 * não é a boa intenção deste arquivo: a conta que ele usa é semeada com papel
 * `viewer` por `scripts/semear-smoke.ts`, e `viewer` toma 403 em toda escrita
 * antes de encostar em tabela. Duas trancas, porque a de cima roda em cron sem
 * ninguém olhando.
 *
 * **Não usa a conta do admin.** Credencial de administrador guardada em segredo
 * de CI é credencial de administrador vazada no dia em que o CI vazar. A conta
 * de smoke é descartável por construção: sem poder de escrita, criada só para
 * isto, revogável apagando uma linha de `employee_company`.
 *
 * ## Rodar local
 *
 *   CABINET_SMOKE_SENHA='...' node scripts/smoke-producao.mjs
 *
 * Variáveis (todas com padrão, menos a senha):
 *   CABINET_SMOKE_SENHA   — obrigatória, a senha da conta de smoke
 *   CABINET_SMOKE_BASE    — padrão https://api.cabinetonline.cc
 *   CABINET_SMOKE_ORIGEM  — padrão https://app.cabinetonline.cc (o front real)
 *   CABINET_SMOKE_EMAIL   — padrão smoke@cabinetonline.cc
 *
 * Saída: uma linha por passo, e `exit 1` se qualquer um falhar. Passo que
 * depende da sessão é PULADO quando o login falha — e pulado conta como falha
 * no total, senão um login quebrado sairia verde por falta de asserção.
 */

import { pathToFileURL } from 'node:url'

const BASE = (process.env.CABINET_SMOKE_BASE ?? 'https://api.cabinetonline.cc').replace(/\/+$/, '')
const ORIGEM = process.env.CABINET_SMOKE_ORIGEM ?? 'https://app.cabinetonline.cc'
const EMAIL = process.env.CABINET_SMOKE_EMAIL ?? 'smoke@cabinetonline.cc'

/**
 * A origem que TEM de ser recusada. `.invalid` é TLD reservado pela RFC 2606:
 * não resolve, não é de ninguém, e não vira o domínio de um terceiro no dia em
 * que alguém registrar o nome que eu inventei aqui.
 */
const ORIGEM_RECUSADA = 'https://origem-que-o-cabinet-nao-conhece.invalid'

/** Cabeçalhos que o preflight do navegador manda, e que o servidor tem de responder. */
const METODOS_ESPERADOS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']

const TEMPO_LIMITE_MS = 20_000

// ─────────────────────────────────────────────────────────────────────────────
// Asserções — separadas do transporte de propósito
//
// Elas são a única parte deste arquivo que dá para testar sem internet, e são
// também a parte que envelhece calada: uma guarda que só confere `status === 200`
// continua verde enquanto o CORS derrete. `tests/smoke-producao.test.ts` prende
// cada uma pelos casos VERMELHOS.
// ─────────────────────────────────────────────────────────────────────────────

export function exigir(condicao, mensagem) {
  if (!condicao) throw new Error(mensagem)
}

/**
 * O preflight que TEM de passar.
 *
 * A ausência de `access-control-allow-origin` é o que faz o navegador recusar —
 * o status é 204 nos dois casos. Medir status aqui não mede nada; o cabeçalho é
 * a resposta inteira.
 *
 * `access-control-allow-methods` é conferido inteiro porque o padrão do plugin é
 * `GET,HEAD,POST`: se alguém apagar a lista explícita, o preflight continua
 * respondendo 204 com `allow-origin` certo e TODA edição da tela morre — o
 * sintoma chega como "o botão de salvar não faz nada", que é exatamente o tipo
 * de bilhete que ninguém liga a CORS.
 */
export function conferirPreflightPermitido(cabecalhos, origem = ORIGEM) {
  const permitida = cabecalhos.get('access-control-allow-origin')
  exigir(
    permitida === origem,
    `access-control-allow-origin devia ser "${origem}" e veio ${permitida === null ? '(ausente)' : `"${permitida}"`}. ` +
      'A origem do front saiu da lista de ORIGENS_PERMITIDAS — o navegador recusa toda chamada.',
  )
  exigir(
    cabecalhos.get('access-control-allow-credentials') === 'true',
    'access-control-allow-credentials não é "true" — sem ele o cookie de sessão não viaja e o front fica anônimo.',
  )

  const metodos = (cabecalhos.get('access-control-allow-methods') ?? '')
    .split(',')
    .map((m) => m.trim().toUpperCase())
    .filter(Boolean)
  const faltando = METODOS_ESPERADOS.filter((m) => !metodos.includes(m))
  exigir(
    faltando.length === 0,
    `access-control-allow-methods não libera ${faltando.join(', ')} (veio "${metodos.join(', ')}"). ` +
      'Toda escrita da tela morre no preflight.',
  )

  const cabecalhosLiberados = (cabecalhos.get('access-control-allow-headers') ?? '').toLowerCase()
  exigir(
    cabecalhosLiberados.includes('content-type'),
    `access-control-allow-headers não libera content-type (veio "${cabecalhosLiberados}") — nenhum corpo JSON atravessa.`,
  )
}

/**
 * O CORS da resposta DE VERDADE — que não é o mesmo cabeçalho do preflight.
 *
 * `access-control-allow-methods` e `-allow-headers` existem SÓ na resposta ao
 * `OPTIONS`: são a negociação, e o Fetch não os manda de novo depois. O que a
 * resposta real carrega é `allow-origin` e `allow-credentials` — e ela precisa
 * carregar, porque preflight aprovado com resposta real sem `allow-origin` faz o
 * navegador jogar fora um 200 que chegou inteiro.
 *
 * São dois caminhos distintos dentro do plugin. Medi-los com a mesma régua foi o
 * primeiro defeito que este smoke encontrou — nele mesmo, cobrando da resposta
 * do login uma lista de métodos que nenhum servidor correto manda ali.
 */
export function conferirCorsDaResposta(cabecalhos, origem = ORIGEM) {
  const permitida = cabecalhos.get('access-control-allow-origin')
  exigir(
    permitida === origem,
    `a resposta real veio com access-control-allow-origin ${permitida === null ? '(ausente)' : `"${permitida}"`}, e não "${origem}". ` +
      'O preflight passa e o navegador joga a resposta fora — a tela mostra erro de rede num pedido que o servidor respondeu.',
  )
  exigir(
    cabecalhos.get('access-control-allow-credentials') === 'true',
    'a resposta real veio sem access-control-allow-credentials — o navegador descarta o corpo e o Set-Cookie.',
  )
}

/**
 * O preflight que TEM de ser recusado.
 *
 * Sem este passo, a guarda mediria só "o front está na lista" — e passaria
 * igualmente feliz num servidor que reflete qualquer origem. `credentials: true`
 * com origem refletida é entregar a sessão de quem está logado para qualquer
 * página que a peça, e é uma mudança de UMA linha no `servidor.ts`.
 */
export function conferirPreflightRecusado(cabecalhos, origem = ORIGEM_RECUSADA) {
  const permitida = cabecalhos.get('access-control-allow-origin')
  exigir(
    permitida === null,
    `a origem desconhecida "${origem}" recebeu access-control-allow-origin: "${permitida}". ` +
      'O CORS está refletindo a origem do pedido — qualquer site passa a poder usar a sessão do operador.',
  )
}

/**
 * O cookie de sessão, e os quatro atributos que o tornam uma sessão e não um
 * identificador solto.
 *
 * `secure` só é ligado quando `NODE_ENV=production` — então este passo também é,
 * de lambuja, a prova de que a imagem no ar subiu com o ambiente certo. Um
 * container de produção rodando sem `NODE_ENV` responde tudo igual e manda o
 * cookie de sessão em claro.
 */
export function conferirCookieDeSessao(cookies) {
  const bruto = cookies.find((c) => c.startsWith('cabinet_sessao='))
  exigir(
    bruto !== undefined,
    `o login não devolveu Set-Cookie de cabinet_sessao (veio: ${cookies.length ? cookies.map((c) => c.split('=')[0]).join(', ') : 'nenhum cookie'}).`,
  )

  const atributos = bruto.split(';').map((p) => p.trim().toLowerCase())
  const valor = bruto.split(';')[0]
  exigir(valor.length > 'cabinet_sessao='.length, 'o cookie cabinet_sessao veio vazio.')
  exigir(
    atributos.includes('httponly'),
    'o cookie de sessão veio sem HttpOnly — script da página consegue lê-lo.',
  )
  exigir(
    atributos.includes('secure'),
    'o cookie de sessão veio sem Secure — a imagem no ar não está com NODE_ENV=production, e a sessão trafega em claro.',
  )
  exigir(
    atributos.some((a) => a === 'samesite=lax' || a === 'samesite=strict'),
    `o cookie de sessão veio sem SameSite restritivo (atributos: ${atributos.join('; ')}).`,
  )
  exigir(
    atributos.includes('path=/'),
    'o cookie de sessão veio sem Path=/ — some nas rotas que não são a do login.',
  )
  return valor
}

/**
 * A sessão que o `/auth/me` descreve.
 *
 * `activeTenantId` nulo é o sintoma de conta SEM VÍNCULO — e conta sem vínculo lê
 * lista vazia com status 200, por semântica do contrato. Sem esta asserção, uma
 * semeadura pela metade sairia verde: a listagem responderia `{rows:[],total:0}`
 * e o smoke aplaudiria um banco que não deixa ninguém trabalhar.
 *
 * `mustChangePassword` ligado responde 403 em toda rota de domínio. Vale acusar
 * aqui, com o nome do problema, em vez de deixar a listagem morrer com um 403
 * que parece falta de papel.
 */
export function conferirSessao(sessao) {
  exigir(
    typeof sessao?.employeeId === 'string' && sessao.employeeId.length > 0,
    'a sessão veio sem employeeId.',
  )
  exigir(
    typeof sessao.activeTenantId === 'string' && sessao.activeTenantId.length > 0,
    'a sessão veio com activeTenantId nulo — a conta de smoke perdeu o vínculo com a empresa. ' +
      'Toda listagem passa a responder lista VAZIA com status 200, que é indistinguível de banco vazio.',
  )
  exigir(
    sessao.mustChangePassword === false,
    'a conta de smoke está com mustChangePassword ligado — toda rota de domínio responde 403 até a troca.',
  )
}

/**
 * A listagem. O que se prova aqui é a CORRENTE inteira: sessão lida do banco,
 * vínculo resolvido, empresa injetada no GUC, RLS deixando passar, serialização
 * pelo schema do contrato.
 *
 * Conferir o FORMATO e não a contagem é deliberado: `total` é dado da empresa e
 * varia com o trabalho de quem usa o sistema. Guarda que dependesse do número
 * ficaria vermelha por motivo certo no dia errado, e é assim que se aprende a
 * ignorar o alarme.
 */
export function conferirPagina(pagina) {
  exigir(
    Array.isArray(pagina?.rows),
    `a listagem não devolveu \`rows\` (veio: ${JSON.stringify(pagina)?.slice(0, 200)}).`,
  )
  exigir(
    Number.isInteger(pagina.total) && pagina.total >= 0,
    `a listagem não devolveu \`total\` inteiro (veio: ${JSON.stringify(pagina.total)}).`,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Transporte
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Uma repetição em falha de REDE, nenhuma em falha de asserção.
 *
 * Cron diário que grita por causa de um TCP reset ensina a ignorar o alarme — e
 * alarme ignorado é o mesmo que alarme ausente, que é onde esta tarefa começou.
 * Repetir asserção quebrada, ao contrário, seria esconder defeito de verdade.
 */
async function pedir(caminho, opcoes = {}) {
  const url = `${BASE}${caminho}`
  for (let tentativa = 1; ; tentativa++) {
    try {
      return await fetch(url, {
        ...opcoes,
        redirect: 'manual',
        signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
      })
    } catch (erro) {
      if (tentativa === 2) {
        throw new Error(`${opcoes.method ?? 'GET'} ${url} não respondeu: ${erro.message}`)
      }
      await new Promise((pronto) => setTimeout(pronto, 2000))
    }
  }
}

async function exigirStatus(resposta, esperado, oQueEra) {
  if (resposta.status === esperado) return
  const corpo = await resposta.text().catch(() => '')
  throw new Error(
    `${oQueEra}: esperava ${esperado}, veio ${resposta.status}.` +
      (corpo ? ` Corpo: ${corpo.slice(0, 300)}` : ''),
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Os passos
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Estado que atravessa os passos. Só o cookie: tudo o mais é conferido e
 * descartado no próprio passo.
 */
const sessao = { cookie: null }

const PASSOS = [
  {
    nome: 'prontidão do processo e do banco',
    async correr() {
      const resposta = await pedir('/health/db')
      await exigirStatus(resposta, 200, 'GET /health/db')
      const corpo = await resposta.json()
      exigir(
        corpo.status === 'ok',
        `/health/db respondeu status "${corpo.status}": ${corpo.detail ?? 'sem detalhe'}`,
      )
      exigir(
        corpo.pendingMigrations === 0,
        `há ${corpo.pendingMigrations} migração(ões) pendente(s) — o schema do banco está atrás do código no ar.`,
      )
      return 'banco alcançável, migrações aplicadas'
    },
  },
  {
    nome: `preflight do front (${ORIGEM})`,
    async correr() {
      const resposta = await pedir('/api/partners', {
        method: 'OPTIONS',
        headers: {
          origin: ORIGEM,
          'access-control-request-method': 'PUT',
          'access-control-request-headers': 'content-type',
        },
      })
      conferirPreflightPermitido(resposta.headers)
      return `origem liberada, ${METODOS_ESPERADOS.length} métodos, content-type`
    },
  },
  {
    nome: 'preflight de origem desconhecida é recusado',
    async correr() {
      const resposta = await pedir('/api/partners', {
        method: 'OPTIONS',
        headers: { origin: ORIGEM_RECUSADA, 'access-control-request-method': 'GET' },
      })
      conferirPreflightRecusado(resposta.headers)
      return 'sem allow-origin, como tem de ser'
    },
  },
  {
    nome: 'porta fechada para quem não tem sessão',
    async correr() {
      const resposta = await pedir('/auth/me', { headers: { origin: ORIGEM } })
      await exigirStatus(resposta, 401, 'GET /auth/me sem cookie')
      return '401 no anônimo'
    },
  },
  {
    nome: `login da conta de smoke (${EMAIL})`,
    dahSessao: true,
    async correr() {
      const resposta = await pedir('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGEM },
        body: JSON.stringify({ email: EMAIL, password: process.env.CABINET_SMOKE_SENHA }),
      })
      await exigirStatus(resposta, 200, 'POST /auth/login')
      conferirCorsDaResposta(resposta.headers)

      const corpo = await resposta.json()
      exigir(
        corpo.mustChangePassword === false,
        'o login respondeu mustChangePassword: true — a conta de smoke está travada e não serve de sonda.',
      )
      sessao.cookie = conferirCookieDeSessao(resposta.headers.getSetCookie())
      return 'cookie de sessão HttpOnly + Secure + SameSite'
    },
  },
  {
    nome: 'a sessão se descreve em /auth/me',
    precisaDeSessao: true,
    async correr() {
      const resposta = await pedir('/auth/me', {
        headers: { origin: ORIGEM, cookie: sessao.cookie },
      })
      await exigirStatus(resposta, 200, 'GET /auth/me com cookie')
      const corpo = await resposta.json()
      conferirSessao(corpo)
      return `empresa ativa ${corpo.activeTenantId.slice(0, 8)}…`
    },
  },
  {
    nome: 'uma listagem de domínio responde',
    precisaDeSessao: true,
    async correr() {
      const resposta = await pedir('/api/partners?page=1&pageSize=1', {
        headers: { origin: ORIGEM, cookie: sessao.cookie },
      })
      await exigirStatus(resposta, 200, 'GET /api/partners')
      // O preflight liberado e a resposta REAL sem allow-origin quebram o
      // navegador do mesmo jeito. São dois caminhos no plugin; medir só um deixa
      // metade da regressão passar.
      conferirCorsDaResposta(resposta.headers)
      const pagina = await resposta.json()
      conferirPagina(pagina)
      return `${pagina.total} parceiro(s) na empresa`
    },
  },
  {
    nome: 'logout encerra a sessão de verdade',
    precisaDeSessao: true,
    async correr() {
      const saida = await pedir('/auth/logout', {
        method: 'POST',
        headers: { origin: ORIGEM, cookie: sessao.cookie },
      })
      await exigirStatus(saida, 204, 'POST /auth/logout')

      // Reapresentar o cookie VELHO é o passo que separa "o servidor apagou o
      // cookie do navegador" de "o servidor destruiu a sessão". Só o segundo
      // protege: cookie que o cliente guardou, o cliente reapresenta.
      const depois = await pedir('/auth/me', { headers: { origin: ORIGEM, cookie: sessao.cookie } })
      await exigirStatus(depois, 401, 'GET /auth/me com o cookie de sessão já encerrada')
      sessao.cookie = null
      return 'cookie velho já não abre porta'
    },
  },
]

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Código de saída para "não deu para medir", separado do 1 de "produção
 * regrediu".
 *
 * Faltar a senha é defeito de CONFIGURAÇÃO, e anunciá-lo como regressão da
 * produção manda quem for investigar para o lugar errado — para a VPS, quando o
 * que falta é um segredo no repositório. Alarme que aponta para o lado errado
 * gasta a confiança tão rápido quanto alarme que não toca.
 */
export const SAIDA_SEM_CONFIGURACAO = 2

export async function correrSmoke(saida = console) {
  saida.log(`smoke de produção → ${BASE}  (origem: ${ORIGEM})\n`)

  if (!process.env.CABINET_SMOKE_SENHA) {
    saida.log('NÃO DEU PARA MEDIR — CABINET_SMOKE_SENHA não está definida.')
    saida.log(
      '  No CI ela é o segredo CABINET_SMOKE_SENHA do repositório; local, exporte antes de rodar.',
    )
    saida.log(
      '  A conta é semeada na VPS por `scripts/semear-smoke.ts` — o cabeçalho de lá tem o passo a passo.',
    )
    return SAIDA_SEM_CONFIGURACAO
  }

  const falhas = []
  let houveLogin = false

  for (const passo of PASSOS) {
    if (passo.precisaDeSessao && !houveLogin) {
      saida.log(`  ⊘  ${passo.nome} — PULADO (não houve sessão)`)
      falhas.push({ nome: passo.nome, erro: new Error('pulado: o login não deu sessão') })
      continue
    }
    try {
      const detalhe = await passo.correr()
      if (passo.dahSessao) houveLogin = true
      saida.log(`  ✓  ${passo.nome}${detalhe ? ` — ${detalhe}` : ''}`)
    } catch (erro) {
      saida.log(`  ✗  ${passo.nome}\n       ${erro.message}`)
      falhas.push({ nome: passo.nome, erro })
    }
  }

  // A sessão não pode sobreviver a um smoke que morreu no meio: sessão órfã fica
  // 12 horas de pé no banco de produção, e a cada dia entra outra.
  if (sessao.cookie) {
    await pedir('/auth/logout', { method: 'POST', headers: { cookie: sessao.cookie } }).catch(
      () => {},
    )
    sessao.cookie = null
  }

  saida.log('')
  if (falhas.length === 0) {
    saida.log(`PRODUÇÃO OK — ${PASSOS.length} passos, nenhum defeito.`)
    return 0
  }
  saida.log(`PRODUÇÃO REGREDIU — ${falhas.length} de ${PASSOS.length} passos falharam:`)
  for (const falha of falhas) saida.log(`  · ${falha.nome}: ${falha.erro.message}`)
  return 1
}

const executadoDireto =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (executadoDireto) {
  process.exit(await correrSmoke())
}
