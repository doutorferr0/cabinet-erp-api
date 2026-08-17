/**
 * Armazém de sessão em Postgres.
 *
 * O `MemoryStore` que vem no `@fastify/session` está descartado por dois motivos
 * concretos, não por gosto: ele perde toda sessão a cada restart do processo, e
 * uma segunda instância atrás do balanceador não enxerga as sessões da primeira.
 * "Sessão server-side por cookie opaco" só é verdade se o server-side for o
 * banco.
 *
 * A tabela não tem `tenant_id`: uma sessão ATRAVESSA as empresas do vínculo, e a
 * empresa ativa é campo dentro dela, trocável sem relogin.
 */

import type fastifySession from '@fastify/session'
import type { Session } from 'fastify'
import type { Pool } from 'pg'

type SessionStore = fastifySession.SessionStore

type Retorno = (erro?: unknown) => void
type RetornoComSessao = (erro: unknown, sessao?: Session | null) => void

export class ArmazemDeSessaoPostgres implements SessionStore {
  readonly #pool: Pool

  constructor(pool: Pool) {
    this.#pool = pool
  }

  set(sid: string, sessao: Session, pronto: Retorno): void {
    // `expires` vem do cookie da própria sessão. Se faltar (sessão de navegador,
    // sem maxAge), guarda-se um teto de um dia — linha sem vencimento nenhum
    // seria linha que a varredura nunca colhe.
    const expira = sessao.cookie?.expires ?? new Date(Date.now() + 86_400_000)
    this.#pool
      .query(
        `INSERT INTO sessions (sid, dados, expira_em, tocada_em)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (sid) DO UPDATE
            SET dados = EXCLUDED.dados, expira_em = EXCLUDED.expira_em, tocada_em = now()`,
        [sid, JSON.stringify(sessao), expira],
      )
      .then(() => pronto(), pronto)
  }

  get(sid: string, pronto: RetornoComSessao): void {
    this.#pool
      .query<{ dados: Session }>(
        'SELECT dados FROM sessions WHERE sid = $1 AND expira_em > now()',
        [sid],
      )
      .then(({ rows }) => {
        const dados = rows[0]?.dados
        if (!dados) return pronto(null, null)
        // `expires` volta do JSON como string; o `@fastify/session` espera Date.
        if (dados.cookie?.expires) dados.cookie.expires = new Date(dados.cookie.expires)
        pronto(null, dados)
      }, pronto)
  }

  destroy(sid: string, pronto: Retorno): void {
    this.#pool.query('DELETE FROM sessions WHERE sid = $1', [sid]).then(() => pronto(), pronto)
  }
}

/** Varredura de vencidas. Chamada por rotina, não por request. */
export async function colherSessoesVencidas(pool: Pool): Promise<number> {
  const { rowCount } = await pool.query('DELETE FROM sessions WHERE expira_em <= now()')
  return rowCount ?? 0
}

/** Encerra TODAS as sessões de uma pessoa — usado ao trocar a senha. */
export async function encerrarSessoesDe(pool: Pool, employeeId: string): Promise<number> {
  const { rowCount } = await pool.query("DELETE FROM sessions WHERE dados->>'employeeId' = $1", [
    employeeId,
  ])
  return rowCount ?? 0
}
