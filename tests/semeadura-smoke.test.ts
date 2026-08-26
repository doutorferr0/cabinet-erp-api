/**
 * A CONTA DE SONDA NÃO PODE VIRAR PORTA DOS FUNDOS.
 *
 * `scripts/semear-smoke.ts` cria um colaborador que existe só para o smoke
 * diário entrar. Ele roda na VPS, com a credencial do DONO do schema, e recebe
 * e-mail e senha por variável de ambiente — o formato exato de script que, com
 * uma linha a menos de conferência, viraria "dê vínculo de admin a este e-mail".
 *
 * As três trancas do cabeçalho de lá são exercidas aqui pelo lado que reprova:
 * e-mail sem a marca, papel que não é `viewer`, e a segunda rodada que não pode
 * reescrever nada. A idempotência em particular só se prova rodando duas vezes e
 * comparando o hash da senha — "rodei de novo e não deu erro" é compatível com
 * ter trocado a credencial de quem já estava lá.
 *
 * E, no fim, o par completo: a sonda semeada aqui é a credencial com que
 * `scripts/smoke-producao.mjs` corre INTEIRO contra um servidor de verdade,
 * escutando numa porta. É a única forma de o caminho de sessão do smoke — login,
 * cookie, `/auth/me`, listagem, logout — ficar preso no CI: contra a produção ele
 * depende de uma conta que só existe na VPS, e guarda que ninguém consegue
 * exercitar é guarda que estreia quebrada no dia da queda.
 */

import { randomUUID } from 'node:crypto'
import { createServer, request as pedirHttp } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { empresaVigiada, lerConfiguracao, semearSonda } from '../scripts/semear-smoke.ts'
import { semearProducao } from '../src/core/db/semear-producao.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** O começo do mundo, para a sonda ter empresa a que se vincular. */
async function mundo(sufixo: string) {
  const config = {
    organizacao: { code: `ORG-${sufixo}`, name: 'Organização' },
    empresa: {
      code: `EMP-${sufixo}`,
      name: 'Empresa real',
      cnpj: `999${sufixo.toUpperCase()}00000000`.slice(0, 14),
      features: ['suppliers'],
    },
    admin: {
      email: `dono-${sufixo}@cabinet.test`,
      nome: 'Dono',
      senha: 'senha-do-dono-segura',
      papel: 'admin',
      trocarSenha: false,
    },
    amostraFake: false,
  }
  const resumo = await semearProducao(banco.dono, banco.donoDoControle, config)
  return { config, empresa: resumo.empresa }
}

async function hashDaSenha(email: string): Promise<string> {
  // No CONTROLE, e não em `employees`: a `0088` tirou a senha do banco do
  // produto. É a mesma pergunta, feita no banco em que ela ainda tem resposta.
  const { rows } = await banco.donoDoControle.query<{ password_hash: string }>(
    'SELECT password_hash FROM credentials WHERE lower(email) = lower($1)',
    [email],
  )
  const hash = rows[0]?.password_hash
  if (hash === undefined) throw new Error(`colaborador ${email} não existe`)
  return hash
}

describe('leitura do ambiente', () => {
  it('recusa e-mail sem a marca de sonda', () => {
    expect(() =>
      lerConfiguracao({
        CABINET_SMOKE_SENHA: 'senha-longa-o-suficiente',
        CABINET_SMOKE_EMAIL: 'dono@vertz.com.br',
      }),
    ).toThrow(/não começa com "smoke@"/)
  })

  it('recusa senha curta e recusa ausência de senha', () => {
    expect(() => lerConfiguracao({ CABINET_SMOKE_SENHA: 'curta' })).toThrow(/mínimo é 12/)
    expect(() => lerConfiguracao({})).toThrow(/CABINET_SMOKE_SENHA/)
  })

  it('aceita o padrão de e-mail e normaliza a caixa', () => {
    const config = lerConfiguracao({
      CABINET_SMOKE_SENHA: 'senha-longa-o-suficiente',
      CABINET_SMOKE_EMAIL: 'SMOKE@Cabinetonline.CC',
    })
    expect(config.email).toBe('smoke@cabinetonline.cc')
    expect(config.empresa).toBeUndefined()
  })
})

describe('semeadura da sonda', () => {
  it('cria o colaborador como viewer e não reescreve nada na segunda rodada', async () => {
    const sufixo = randomUUID().slice(0, 8)
    const criado = await mundo(sufixo)
    const config = {
      email: `smoke-${sufixo}@cabinet.test`,
      nome: 'Sonda',
      senha: 'senha-da-sonda-segura',
      empresa: criado.empresa.code,
    }

    const primeira = await semearSonda(banco.dono, banco.donoDoControle, config)
    expect(primeira.colaborador.criado).toBe(true)
    expect(primeira.vinculoCriado).toBe(true)
    expect(primeira.empresa.id).toBe(criado.empresa.id)

    const hashAntes = await hashDaSenha(config.email)

    const segunda = await semearSonda(banco.dono, banco.donoDoControle, {
      ...config,
      senha: 'OUTRA-senha-completamente',
    })
    expect(segunda.colaborador.criado).toBe(false)
    expect(segunda.vinculoCriado).toBe(false)
    // A tranca que importa: a senha de quem já existe NÃO muda por variável de
    // ambiente. Se mudasse, este script seria caminho silencioso de troca de
    // credencial na produção.
    expect(await hashDaSenha(config.email)).toBe(hashAntes)

    const vinculos = await comEmpresa(banco.dono, criado.empresa.id, async (cliente) => {
      const { rows } = await cliente.query<{ slug: string; n: string }>(
        `SELECT r.slug, count(*)::text AS n
           FROM employee_company ec
           JOIN org_roles r ON r.id = ec.role_id
          WHERE ec.tenant_id = $1 AND ec.employee_id = $2
          GROUP BY r.slug`,
        [criado.empresa.id, primeira.colaborador.id],
      )
      return rows
    })
    expect(vinculos).toEqual([{ slug: 'viewer', n: '1' }])
  })

  // Sonda promovida a admin é uma credencial de escrita guardada num segredo de
  // CI. O script para e conta — corrigir em silêncio esconderia quem promoveu.
  it('denuncia vínculo que já existe com outro papel', async () => {
    const sufixo = randomUUID().slice(0, 8)
    const criado = await mundo(sufixo)
    const email = `smoke-${sufixo}@cabinet.test`

    // A sonda entra pela porta errada: mesma empresa, papel de admin.
    await semearProducao(banco.dono, banco.donoDoControle, {
      ...criado.config,
      admin: {
        email,
        nome: 'Sonda promovida',
        senha: 'senha-promovida-segura',
        papel: 'admin',
        trocarSenha: false,
      },
    })

    await expect(
      semearSonda(banco.dono, banco.donoDoControle, {
        email,
        nome: 'Sonda',
        senha: 'senha-da-sonda-segura',
        empresa: criado.empresa.code,
      }),
    ).rejects.toThrow(/vinculada como "admin"/)
  })
})

describe('escolha da empresa vigiada', () => {
  it('recusa empresa que não existe, dizendo quais existem', async () => {
    const sufixo = randomUUID().slice(0, 8)
    const criado = await mundo(sufixo)
    await expect(empresaVigiada(banco.dono, 'NAO-EXISTE')).rejects.toThrow(
      new RegExp(`Empresa "NAO-EXISTE" não existe[\\s\\S]*${criado.empresa.code}`),
    )
  })

  // Vigiar a empresa errada é pior que não vigiar: sai verde enquanto a que
  // interessa está no chão.
  it('exige a escolha quando há mais de uma empresa real', async () => {
    await mundo(randomUUID().slice(0, 8))
    await mundo(randomUUID().slice(0, 8))
    await expect(empresaVigiada(banco.dono, undefined)).rejects.toThrow(/CABINET_SMOKE_EMPRESA/)
  })
})

/**
 * O tunnel da produção, em miniatura.
 *
 * Cookie `Secure` não é emitido sobre HTTP puro — o `@fastify/session` olha
 * `request.protocol` e desiste calado. Em produção isso não acontece porque o
 * `cloudflared` termina o TLS e declara o esquema original no
 * `X-Forwarded-Proto`, que o Fastify honra por causa do `trustProxy` que o modo
 * produção liga. Este proxy de dez linhas reproduz exatamente esse arranjo.
 *
 * A alternativa seria dar ao smoke uma variável que afrouxa a exigência de
 * `Secure` em ambiente de teste — e essa variável, no dia em que alguém a
 * exportasse no CI, desligaria em silêncio a asserção que denuncia imagem no ar
 * sem `NODE_ENV=production`. Preferível montar o cenário de verdade.
 */
async function tunnelDeMentira(
  portaDoApp: number,
): Promise<{ porta: number; encerrar: () => Promise<void> }> {
  const proxy = createServer((entrada, saida) => {
    const adiante = pedirHttp(
      {
        host: '127.0.0.1',
        port: portaDoApp,
        path: entrada.url,
        method: entrada.method,
        headers: { ...entrada.headers, 'x-forwarded-proto': 'https' },
      },
      (resposta) => {
        saida.writeHead(resposta.statusCode ?? 502, resposta.headers)
        resposta.pipe(saida)
      },
    )
    adiante.on('error', () => saida.destroy())
    entrada.pipe(adiante)
  })

  await new Promise<void>((pronto) => proxy.listen(0, '127.0.0.1', pronto))
  return {
    porta: (proxy.address() as AddressInfo).port,
    encerrar: () => new Promise<void>((pronto) => proxy.close(() => pronto())),
  }
}

describe('o smoke inteiro, contra um servidor de verdade', () => {
  it('sai 0 e passa nos oito passos com a sonda recém-semeada', async () => {
    const sufixo = randomUUID().slice(0, 8)
    const criado = await mundo(sufixo)
    const email = `smoke-${sufixo}@cabinet.test`
    const senha = 'senha-da-sonda-para-o-smoke'
    await semearSonda(banco.dono, banco.donoDoControle, {
      email,
      nome: 'Sonda',
      senha,
      empresa: criado.config.empresa.code,
    })

    // `producao: true` porque o smoke exige `Secure` no cookie — e é justamente
    // essa exigência que, lá na frente, denuncia imagem no ar sem
    // `NODE_ENV=production`. Servidor de teste sem isso deixaria a asserção mais
    // valiosa do smoke sem nenhum caso que a exercite.
    const app = await construirServidor({
      roteador: banco.roteador,
      segredoDeSessao: SEGREDO,
      producao: true,
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const tunnel = await tunnelDeMentira((app.server.address() as AddressInfo).port)

    const ambiente = { ...process.env }
    process.env.CABINET_SMOKE_BASE = `http://127.0.0.1:${tunnel.porta}`
    process.env.CABINET_SMOKE_EMAIL = email
    process.env.CABINET_SMOKE_SENHA = senha

    try {
      // Importação dinâmica: o smoke lê o ambiente na carga do módulo, e um
      // `import` no topo do arquivo o congelaria apontado para a produção.
      const { correrSmoke } = await import('../scripts/smoke-producao.mjs')
      const linhas: string[] = []
      const codigo = await correrSmoke({
        log: (...partes: unknown[]) => linhas.push(partes.join(' ')),
      })

      expect(linhas.join('\n')).not.toContain('✗')
      expect(linhas.join('\n')).not.toContain('⊘')
      expect(codigo).toBe(0)
    } finally {
      process.env = ambiente
      await tunnel.encerrar()
      await app.close()
    }
  })
})
