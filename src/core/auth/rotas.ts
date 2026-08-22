/**
 * As operações de `/auth/*` do contrato.
 *
 * Sessão server-side por cookie opaco (ADR-010, sem JWT). O cookie carrega um id
 * e nada mais: nem papel, nem empresa, nem validade. Tudo isso mora no banco e
 * pode ser revogado de um lado só.
 *
 * Nenhuma delas é rota de domínio — trocar a senha precisa funcionar justamente
 * quando `mustChangePassword` está bloqueando o resto.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { Pool } from 'pg'
import { naoAutenticado, pedidoInvalido, proibido, TIPO } from '../http/problema.ts'
import { comEmpresa } from '../tenancy/contexto.ts'
import { resolverOrganizacao } from '../tenancy/organizacao.ts'
import { encerrarSessoesDe } from './armazem-de-sessao.ts'
import { pessoaPorEmail, pessoaPorId, poderNoVinculo, vinculosDe } from './repositorio.ts'
import { conferirSenha, gastarTempoDeConferencia, protegerSenha } from './senha.ts'

/**
 * UMA mensagem para todos os modos de falha do login: e-mail que não existe,
 * senha errada, conta desativada. Distinguir seria contar a um anônimo quais
 * e-mails têm conta aqui.
 */
const LOGIN_FALHOU = 'E-mail ou senha inválidos.'

/**
 * O 401 do login é `about:blank`, e NÃO `urn:cabinet:erro:sem-sessao`.
 *
 * A URN significa "sua sessão sumiu ou expirou — autentique de novo", e é assim
 * que a tela a trata: manda para o login. Na resposta do PRÓPRIO login ela manda
 * reautenticar quem acabou de tentar autenticar, e o laço fecha. A distinção
 * entre "não tenho sessão" e "sua credencial não serve" existe exatamente para
 * isso, e o contrato a escreve na tabela do `ProblemType`.
 *
 * `about:blank` e não uma URN nova: o vocabulário é fechado e não tem tipo de
 * credencial recusada. Aqui não há nada a discriminar — a tela já está no login,
 * a saída é digitar de novo, e distinguir "senha errada" de "usuário não existe"
 * seria enumeração de contas, que é o que `LOGIN_FALHOU` impede. Se um dia
 * precisar de URN própria, ela nasce por PR no `cabinet-erp-web`.
 */
const LOGIN_RECUSADO = TIPO.generico

const TAMANHO_MINIMO_DE_SENHA = 8

export function rotasDeAutenticacao(pool: Pool): Record<string, RouteHandlerMethod> {
  return {
    AuthLogin: async (req, reply) => {
      const { email, password } = req.body as { email: string; password: string }

      const pessoa = await pessoaPorEmail(pool, email)
      if (pessoa === null) {
        // Sem isto, e-mail inexistente responde na hora e e-mail real demora o
        // tempo do argon2. A diferença é medível de fora e enumera contas, mesmo
        // com a mensagem idêntica.
        await gastarTempoDeConferencia()
        throw naoAutenticado(LOGIN_FALHOU, LOGIN_RECUSADO)
      }
      const senhaConfere = await conferirSenha(pessoa.password_hash, password)
      if (!senhaConfere || !pessoa.active) {
        throw naoAutenticado(LOGIN_FALHOU, LOGIN_RECUSADO)
      }

      // Id novo depois de autenticar: sem isto, um id plantado antes do login
      // continuaria valendo depois dele (fixação de sessão).
      await req.session.regenerate()
      await popularSessao(pool, req.session, pessoa.id)

      return reply.send({ mustChangePassword: pessoa.must_change_password })
    },

    // Pública de propósito: encerrar o que já não existe é 204, não 401.
    AuthLogout: async (req, reply) => {
      if (req.session?.employeeId) await req.session.destroy()
      return reply.code(204).send()
    },

    AuthMe: async (req, reply) => {
      const sessao = req.session
      return reply.send({
        organizationId: sessao.organizationId,
        employeeId: sessao.employeeId,
        activeTenantId: sessao.activeTenantId,
        expiresAt: (sessao.cookie.expires ?? new Date()).toISOString(),
        mustChangePassword: sessao.mustChangePassword,
        displayName: sessao.displayName,
      })
    },

    AuthTenants: async (req, reply) => {
      return reply.send(await vinculosDe(pool, req.session.employeeId))
    },

    AuthSetActiveTenant: async (req, reply) => {
      const { tenantId } = req.body as { tenantId: string }
      // Só a EXISTÊNCIA do vínculo importa aqui: escolher empresa ativa não é
      // escrever nada dela, e um Visualizador — que não tem ação nenhuma —
      // precisa poder entrar para ler.
      const poder = await comEmpresa(pool, tenantId, (cliente) =>
        poderNoVinculo(cliente, req.session.employeeId),
      )
      if (poder === null) {
        // 403 e não 404: o `tenantId` não é segredo, ele viaja em
        // `/auth/tenants`. O que é controlado é o acesso, não a existência.
        throw proibido(
          'Usuário não tem vínculo com a empresa informada.',
          TIPO.semVinculoComEmpresa,
        )
      }
      req.session.activeTenantId = tenantId
      return reply.code(204).send()
    },

    AuthChangePassword: async (req, reply) => {
      const { currentPassword, newPassword } = req.body as {
        currentPassword: string
        newPassword: string
      }
      const pessoa = await pessoaPorId(pool, req.session.employeeId)
      if (pessoa === null) throw naoAutenticado()

      if (!(await conferirSenha(pessoa.password_hash, currentPassword))) {
        throw pedidoInvalido('Senha atual não confere.', TIPO.senhaAtualInvalida)
      }
      if (newPassword.length < TAMANHO_MINIMO_DE_SENHA) {
        throw pedidoInvalido(
          `A nova senha precisa de pelo menos ${TAMANHO_MINIMO_DE_SENHA} caracteres.`,
          TIPO.senhaFraca,
        )
      }
      if (newPassword === currentPassword) {
        throw pedidoInvalido('A nova senha precisa ser diferente da atual.', TIPO.senhaFraca)
      }

      await pool.query(
        `UPDATE employees
            SET password_hash = $2, must_change_password = false, updated_at = now()
          WHERE id = $1`,
        [pessoa.id, await protegerSenha(newPassword)],
      )

      // Trocar senha derruba TODA sessão da pessoa, inclusive a de quem estava
      // usando a senha antiga em outro lugar — que é o motivo mais comum de
      // alguém trocar. A sessão atual é refeita logo abaixo, então quem trocou
      // continua dentro.
      await encerrarSessoesDe(pool, pessoa.id)
      const empresaAtiva = req.session.activeTenantId
      await req.session.regenerate()
      await popularSessao(pool, req.session, pessoa.id, empresaAtiva)

      return reply.code(204).send()
    },
  }
}

/**
 * Enche a sessão recém-criada. A empresa ativa padrão é o primeiro vínculo — e
 * `null` quando não há nenhum, que é estado legítimo (pessoa cadastrada e ainda
 * sem empresa), não erro.
 */
async function popularSessao(
  pool: Pool,
  sessao: import('fastify').Session,
  employeeId: string,
  empresaPreferida: string | null = null,
): Promise<void> {
  const pessoa = await pessoaPorId(pool, employeeId)
  if (pessoa === null) throw naoAutenticado()
  const organizacao = await resolverOrganizacao(pool)
  const vinculos = await vinculosDe(pool, employeeId)
  const manteveEmpresa =
    empresaPreferida !== null && vinculos.some((v) => v.tenantId === empresaPreferida)

  sessao.employeeId = pessoa.id
  sessao.organizationId = organizacao.id
  sessao.activeTenantId = manteveEmpresa ? empresaPreferida : (vinculos[0]?.tenantId ?? null)
  sessao.mustChangePassword = pessoa.must_change_password
  sessao.displayName = pessoa.name
}
