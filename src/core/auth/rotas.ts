/**
 * As operações de `/auth/*` do contrato.
 *
 * Sessão server-side por cookie opaco (ADR-010, sem JWT). O cookie carrega um id
 * e nada mais: nem papel, nem empresa, nem validade. Tudo isso mora no banco e
 * pode ser revogado de um lado só.
 *
 * Nenhuma delas é rota de domínio — trocar a senha precisa funcionar justamente
 * quando `mustChangePassword` está bloqueando o resto.
 *
 * ## Estas rotas leem DOIS bancos, e a ordem é a arquitetura
 *
 * Desde o banco de controle, `/auth/*` é o único lugar do servidor que fala com
 * os dois lados, e sempre nesta ordem:
 *
 *   1. **controle** — a credencial diz quem é a pessoa e de QUAL organização.
 *   2. **produto**  — o pool dessa organização, pedido ao roteador, responde o
 *                     resto: nome, empresas do vínculo, papel.
 *
 * A ordem não é preferência: quem digita e-mail e senha ainda não tem banco
 * aberto, e é a credencial que escolhe qual abrir. Nenhum handler daqui monta
 * `Pool`; todos pedem a `roteador.daOrganizacao`, que é o ponto único.
 */

import type { RouteHandlerMethod } from 'fastify'
import { naoAutenticado, pedidoInvalido, proibido, TIPO } from '../http/problema.ts'
import { comEmpresa } from '../tenancy/contexto.ts'
import type { Roteador } from '../tenancy/roteador.ts'
import { encerrarSessoesDe } from './armazem-de-sessao.ts'
import { type Credencial, credencialPorEmail, credencialPorId, gravarSenha } from './credencial.ts'
import { pessoaPorId, poderNoVinculo, vinculosDe } from './repositorio.ts'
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

export function rotasDeAutenticacao(roteador: Roteador): Record<string, RouteHandlerMethod> {
  const controle = roteador.controle

  return {
    AuthLogin: async (req, reply) => {
      const { email, password } = req.body as { email: string; password: string }

      // O login começa no CONTROLE, e não pode começar noutro lugar: a
      // organização ainda não é conhecida, e é esta linha que a descobre.
      const credencial = await credencialPorEmail(controle, email)
      if (credencial === null) {
        // Sem isto, e-mail inexistente responde na hora e e-mail real demora o
        // tempo do argon2. A diferença é medível de fora e enumera contas, mesmo
        // com a mensagem idêntica.
        await gastarTempoDeConferencia()
        throw naoAutenticado(LOGIN_FALHOU, LOGIN_RECUSADO)
      }
      const senhaConfere = await conferirSenha(credencial.password_hash, password)
      if (!senhaConfere || !credencial.active) {
        throw naoAutenticado(LOGIN_FALHOU, LOGIN_RECUSADO)
      }

      // Id novo depois de autenticar: sem isto, um id plantado antes do login
      // continuaria valendo depois dele (fixação de sessão).
      await req.session.regenerate()
      await popularSessao(roteador, req.session, credencial)

      return reply.send({ mustChangePassword: credencial.must_change_password })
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
      const pool = await roteador.daOrganizacao(req.session.organizationId)
      return reply.send(await vinculosDe(pool, req.session.employeeId))
    },

    AuthSetActiveTenant: async (req, reply) => {
      const { tenantId } = req.body as { tenantId: string }
      // Só a EXISTÊNCIA do vínculo importa aqui: escolher empresa ativa não é
      // escrever nada dela, e um Visualizador — que não tem ação nenhuma —
      // precisa poder entrar para ler.
      const pool = await roteador.daOrganizacao(req.session.organizationId)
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
      const credencial = await credencialPorId(controle, req.session.employeeId)
      if (credencial === null) throw naoAutenticado()

      if (!(await conferirSenha(credencial.password_hash, currentPassword))) {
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

      await gravarSenha(controle, credencial.employee_id, await protegerSenha(newPassword))

      // Trocar senha derruba TODA sessão da pessoa, inclusive a de quem estava
      // usando a senha antiga em outro lugar — que é o motivo mais comum de
      // alguém trocar. A sessão atual é refeita logo abaixo, então quem trocou
      // continua dentro.
      await encerrarSessoesDe(controle, credencial.employee_id)
      const empresaAtiva = req.session.activeTenantId
      await req.session.regenerate()
      await popularSessao(
        roteador,
        req.session,
        { ...credencial, must_change_password: false },
        empresaAtiva,
      )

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
  roteador: Roteador,
  sessao: import('fastify').Session,
  credencial: Credencial,
  empresaPreferida: string | null = null,
): Promise<void> {
  const employeeId = credencial.employee_id
  // A organização vem da CREDENCIAL, nunca do banco do produto: é ela que
  // escolhe o banco, e perguntar ao banco qual é a sua organização para depois
  // escolhê-lo seria circular. Quem confere que os dois concordam é o roteador,
  // ao abrir o pool.
  const pool = await roteador.daOrganizacao(credencial.organization_id)

  // Credencial sem ficha do outro lado é o resíduo estreito documentado em
  // `credencial.ts` — e ele não vira acesso: sem pessoa no produto não há nome,
  // não há vínculo, e a sessão não nasce.
  const pessoa = await pessoaPorId(pool, employeeId)
  if (pessoa === null) throw naoAutenticado()
  const vinculos = await vinculosDe(pool, employeeId)
  const manteveEmpresa =
    empresaPreferida !== null && vinculos.some((v) => v.tenantId === empresaPreferida)

  sessao.employeeId = employeeId
  sessao.organizationId = credencial.organization_id
  sessao.activeTenantId = manteveEmpresa ? empresaPreferida : (vinculos[0]?.tenantId ?? null)
  sessao.mustChangePassword = credencial.must_change_password
  sessao.displayName = pessoa.name
}
