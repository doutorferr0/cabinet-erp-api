/**
 * Monta o servidor a partir do CONTRATO, não de uma lista de rotas escrita à mão.
 *
 * `fastify-openapi-glue` lê `contracts/openapi-v1.json` e registra cada operação
 * com o schema de validação que o contrato descreve. A consequência prática é a
 * que se quer: **rota que não está no contrato não existe**, e parâmetro fora do
 * schema é 400 antes de chegar no handler — sem ninguém escrever validação.
 *
 * A outra consequência é que TODA operação do contrato ganha rota, inclusive as
 * que este servidor ainda não implementa. Elas respondem **501**, e isso é
 * melhor que 404: 404 diria "esse caminho não existe", quando o que é verdade é
 * "existe no contrato, o backend ainda não chegou nele".
 */

import path from 'node:path'
import fastifyCookie from '@fastify/cookie'
import fastifySession from '@fastify/session'
import Fastify, { type FastifyInstance } from 'fastify'
import openapiGlue from 'fastify-openapi-glue'
import type { Pool } from 'pg'
import { rotasDeAtividades } from '../../modules/atividades/rotas.ts'
import { rotasDeLookups } from '../../modules/catalogo/lookups.ts'
import { rotasDeCatalogo } from '../../modules/catalogo/rotas.ts'
import { rotasDeOportunidades } from '../../modules/crm/oportunidades.ts'
import { rotasDePerdas } from '../../modules/crm/perdas.ts'
import { rotasDeCrm } from '../../modules/crm/rotas.ts'
import { rotasDeDashboard } from '../../modules/dashboard/rotas.ts'
import { rotasDeDepositos } from '../../modules/estoque/depositos.ts'
import { rotasDeEstoque } from '../../modules/estoque/rotas.ts'
import { rotasDeSaldos } from '../../modules/estoque/saldos.ts'
import { rotasDeObras } from '../../modules/obras/rotas.ts'
import { rotasDeOrcamento } from '../../modules/orcamento/rotas.ts'
import { rotasDePapeis } from '../../modules/papeis/rotas.ts'
import { rotasDeParceiros } from '../../modules/parceiros/rotas.ts'
import { rotasDePessoas } from '../../modules/pessoas/rotas.ts'
import { rotasDePlanner } from '../../modules/planner/rotas.ts'
import { rotasDeSaude } from '../../modules/saude/rotas.ts'
import { rotasDeTarefas } from '../../modules/tarefas/rotas.ts'
import { rotasDeVendas } from '../../modules/vendas/rotas.ts'
import { ArmazemDeSessaoPostgres, agendarColheitaDeSessoes } from '../auth/armazem-de-sessao.ts'
import { rotasDeAutenticacao } from '../auth/rotas.ts'
import { borda } from './borda.ts'
import { corpoDoProblema, ErroHttp, naoImplementado } from './problema.ts'
import './tipos.ts'

const CONTRATO = path.resolve(import.meta.dirname, '../../../contracts/openapi-v1.json')

/** 12 horas. Jornada de trabalho com folga, sem virar sessão eterna. */
const DURACAO_DA_SESSAO_MS = 12 * 60 * 60 * 1000

export type OpcoesDoServidor = {
  pool: Pool
  /** Assina o cookie de sessão. 32 caracteres no mínimo — o plugin recusa menos. */
  segredoDeSessao: string
  producao?: boolean
  registrarLog?: boolean
  /**
   * Intervalo da varredura de sessões vencidas. Existe para o teste conseguir ver
   * a varredura acontecer sem esperar uma hora — em produção ninguém passa isto.
   */
  intervaloDaColheitaMs?: number | undefined
}

export async function construirServidor(opcoes: OpcoesDoServidor): Promise<FastifyInstance> {
  const { pool, segredoDeSessao, producao = false, registrarLog = false } = opcoes

  const app = Fastify({ logger: registrarLog, trustProxy: producao })

  app.setErrorHandler((erro, req, reply) => {
    const httpish = erro instanceof ErroHttp ? erro : traduzir(erro)
    if (httpish.status >= 500) req.log.error({ err: erro }, 'erro não tratado')
    return reply
      .code(httpish.status)
      .type('application/problem+json')
      .send(corpoDoProblema(httpish, req.url))
  })

  app.setNotFoundHandler((req, reply) => {
    const erro = new ErroHttp(404, 'Este caminho não existe no contrato.')
    return reply.code(404).type('application/problem+json').send(corpoDoProblema(erro, req.url))
  })

  await app.register(fastifyCookie)
  await app.register(fastifySession, {
    secret: segredoDeSessao,
    // O cookie é OPACO: carrega o id da sessão e nada mais. Papel, empresa ativa
    // e validade moram no banco, onde podem ser revogados de um lado só.
    store: new ArmazemDeSessaoPostgres(pool),
    saveUninitialized: false,
    rolling: true,
    cookieName: 'cabinet_sessao',
    cookie: {
      path: '/',
      httpOnly: true,
      // `lax` e não `none`: em dev o front chega pelo proxy do Vite, mesma
      // origem. `none` exigiria `Secure` e transformaria dev em HTTPS por causa
      // de um cookie.
      sameSite: 'lax',
      secure: producao,
      maxAge: DURACAO_DA_SESSAO_MS,
    },
  })
  // A varredura de sessões vencidas nasce e morre com o servidor. Ela não é
  // request nem rota: é a única rotina do processo, e sem ela a tabela
  // `sessions` só cresce (quem fecha o navegador nunca chama `destroy`).
  const colheita = agendarColheitaDeSessoes(pool, {
    intervaloMs: opcoes.intervaloDaColheitaMs,
    aoFalhar: (erro) => app.log.error({ err: erro }, 'varredura de sessões vencidas falhou'),
  })
  app.addHook('onClose', () => {
    colheita.parar()
  })

  await app.register(borda, { pool })

  const manipuladores: Record<string, ReturnType<typeof rotasDeSaude>[string]> = {
    ...rotasDeSaude(pool),
    ...rotasDePapeis(),
    ...rotasDeAutenticacao(pool),
    ...rotasDeCatalogo(),
    ...rotasDeLookups(),
    ...rotasDeEstoque(),
    ...rotasDeDepositos(),
    ...rotasDeSaldos(),
    ...rotasDeParceiros(),
    ...rotasDeObras(),
    ...rotasDeOrcamento(),
    ...rotasDeTarefas(),
    ...rotasDeCrm(),
    ...rotasDeOportunidades(),
    ...rotasDePerdas(),
    ...rotasDePessoas(),
    ...rotasDePlanner(),
    ...rotasDeVendas(),
    ...rotasDeAtividades(),
    ...rotasDeDashboard(),
  }

  await app.register(openapiGlue, {
    specification: CONTRATO,
    // Operação sem handler vira 501, e não o 500 "not implemented" que o glue
    // dá por padrão. Quem exige o quê é decidido pela borda, a partir do caminho
    // que o próprio glue registrou — ver `classificacao.ts`.
    operationResolver: (operationId: string) =>
      manipuladores[operationId] ??
      (() => {
        throw naoImplementado(operationId)
      }),
  })

  return app
}

/** Erro que não é nosso vira 500 sem vazar mensagem interna para o cliente. */
function traduzir(erro: unknown): ErroHttp {
  const comStatus = erro as { statusCode?: number; message?: string; validation?: unknown }
  if (typeof comStatus?.statusCode === 'number' && comStatus.statusCode < 500) {
    // Erro de validação do próprio Fastify (schema do contrato): a mensagem dele
    // é útil e não expõe nada — diz qual campo está errado.
    // O título sai do status, e não mais de um `'Error'` escrito aqui — quem
    // decide o texto é a tabela do contrato. Ver `tituloDe`.
    return new ErroHttp(comStatus.statusCode, comStatus.message ?? 'Pedido inválido.')
  }
  return new ErroHttp(500, 'Erro interno.')
}
