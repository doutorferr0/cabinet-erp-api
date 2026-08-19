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

/**
 * Intervalo da varredura. Uma hora: a sessão dura 12h (ver `servidor.ts`), então
 * uma linha vencida sobrevive no máximo mais uma hora além do que já viveu, e 24
 * DELETEs por dia contra um índice não são carga que alguém meça.
 */
const INTERVALO_DA_COLHEITA_MS = 60 * 60 * 1000

export type ColheitaAgendada = {
  /** Exposto para o teste conferir que o timer não segura o processo vivo. */
  readonly timer: NodeJS.Timeout
  /** Idempotente — parar duas vezes não é erro. */
  parar: () => void
}

/**
 * Agenda a varredura DENTRO do processo que serve request.
 *
 * Por que aqui e não num `pnpm sessions:colher` chamado pelo cron do ambiente: o
 * defeito que isto conserta é exatamente "a função existe, quem chama não". Um
 * script depende de alguém provisionar o cron em CADA ambiente, e a falta dele é
 * silenciosa — o mesmo silêncio de hoje, só que com um script para apontar. Preso
 * ao ciclo de vida do servidor, todo deploy ganha a varredura por construção.
 *
 * **Com duas instâncias, as duas varrem, e está certo assim.** Não há eleição de
 * líder e não se quer uma: `DELETE ... WHERE expira_em <= now()` é idempotente,
 * então a segunda apaga o que a primeira ainda não pegou, ou não apaga nada. Uma
 * linha disputada por duas instâncias é bloqueio de linha resolvido em
 * milissegundos — as duas varreduras percorrem `ix_sessions_expira_em` na mesma
 * ordem, então não há ciclo de espera para virar deadlock. Coordenar (advisory
 * lock, tabela de liderança) custaria mais peça do que economiza trabalho.
 *
 * Não varre na largada, só no primeiro intervalo: sessão vencida já não autentica
 * (`get()` filtra por `expira_em`), então nada urge — e uma query disparada no
 * boot correria com o `close()` de um processo de vida curta.
 */
export function agendarColheitaDeSessoes(
  pool: Pool,
  opcoes: {
    /**
     * Onde a falha da varredura aparece. Obrigatório de propósito: varredura que
     * falha calada é este mesmo defeito outra vez, agora com timer.
     */
    aoFalhar: (erro: unknown) => void
    intervaloMs?: number | undefined
  },
): ColheitaAgendada {
  const { aoFalhar, intervaloMs = INTERVALO_DA_COLHEITA_MS } = opcoes
  const timer = setInterval(() => {
    colherSessoesVencidas(pool).catch(aoFalhar)
  }, intervaloMs)
  // Sem `unref()` o timer é referência viva no event loop: a suíte de testes
  // trava no fim do arquivo e o container só morre quando o orquestrador
  // desiste e manda SIGKILL.
  timer.unref()
  return { timer, parar: () => clearInterval(timer) }
}
