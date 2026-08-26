/**
 * O PONTO ÚNICO onde a organização vira conexão.
 *
 * `contexto.ts` é o ponto único da EMPRESA (nível 2): ele declara
 * `app.current_tenant` e deixa o Postgres recortar. Este arquivo é o ponto único
 * da ORGANIZAÇÃO (nível 1), e a diferença entre os dois é o motivo de ele
 * existir com este cuidado todo:
 *
 *   nível 2 — o recorte é do SERVIDOR. Errar o `WHERE` não vaza: a política
 *             filtra a linha de qualquer jeito.
 *   nível 1 — o recorte é a CONEXÃO. Errar o banco vaza TUDO, e não há política
 *             embaixo para segurar.
 *
 * Trocar RLS por roteamento só é honesto com as duas travas abaixo. Nenhuma
 * delas é defesa em profundidade decorativa: cada uma cobre um jeito real de o
 * roteamento errar.
 *
 * ## Trava 1 — a credencial é POR ORGANIZAÇÃO (o Postgres recusa)
 *
 * Cada organização tem o seu usuário de banco, e `CONNECT` no banco dela é dele
 * e de mais ninguém (`REVOKE CONNECT ... FROM PUBLIC`). Um DSN trocado por
 * engano não abre: vira erro de conexão, alto e imediato, em vez de leitura
 * alheia. É a metade que NÃO depende deste código estar certo — e é ela que
 * `tests/isolamento-de-organizacao.test.ts` prova abrindo conexão de verdade.
 *
 * ## Trava 2 — o destino se identifica (a aplicação confere)
 *
 * A trava 1 não pega o caso em que a linha do registry aponta para o banco
 * errado com o usuário certo — provisionamento trocado, restore no lugar
 * errado. Por isso, na PRIMEIRA vez que um pool é aberto, perguntamos ao banco
 * do produto quem ele é (`resolverOrganizacao`) e comparamos com quem pedimos.
 * Divergiu, o pool morre antes de servir um único request.
 *
 * ## O cache é de POOL, e a promessa entra nele antes de resolver
 *
 * Guardar a `Promise` (e não o `Pool` pronto) é o que impede dois requests
 * simultâneos da mesma organização de abrirem dois pools — o segundo espera o
 * primeiro. Pool que falha na conferência sai do cache: erro de provisionamento
 * corrigido não exige derrubar o processo.
 *
 * Nada mais no código pode construir `Pool` para banco de organização. Isso é
 * cobrado por `tests/arquitetura.test.ts`, não por convenção.
 */

import { Pool } from 'pg'
import { senhaDaOrganizacao } from '../db/ambiente.ts'
import { resolverOrganizacao } from './organizacao.ts'

/** A linha do registry, já lida — sem senha nenhuma, que nunca estiveram lá. */
export type DestinoDaOrganizacao = {
  host: string
  port: number
  database: string
  /** O usuário de RUNTIME: serve request, não é dono, não escapa do RLS. */
  username: string
  /** NOME da variável de ambiente com a senha de runtime, não a senha. */
  password_env: string
  /** O usuário DONO do schema: migra e semeia, e nunca serve request. */
  owner_username: string
  owner_password_env: string
}

/** Qual das duas identidades da organização se quer — a separação da `ambiente.ts`. */
export type PapelNaOrganizacao = 'runtime' | 'migracao'

export type Roteador = {
  /** O banco de controle: credencial, sessão e registry. Um só na instalação. */
  readonly controle: Pool
  /** O pool do banco de produto de uma organização, aberto sob demanda. */
  daOrganizacao(organizacaoId: string): Promise<Pool>
  /** Fecha o controle e todo pool de organização já aberto. */
  encerrar(): Promise<void>
}

/**
 * Tamanho do pool POR ORGANIZAÇÃO.
 *
 * O padrão do `pg` é 10, e ele era razoável quando havia um pool no processo.
 * Com um por organização, N clientes atendidos pela mesma instância multiplicam
 * `max` por N contra o mesmo Postgres — e `max_connections` é do CLUSTER, não da
 * base. Metade do padrão é o começo conservador; quem precisar de mais afina por
 * ambiente, sabendo que afina para todos.
 */
const CONEXOES_POR_ORGANIZACAO = Number(process.env.CABINET_POOL_POR_ORGANIZACAO ?? 5)

export function criarRoteador(controle: Pool): Roteador {
  const pools = new Map<string, Promise<Pool>>()

  async function abrir(organizacaoId: string): Promise<Pool> {
    const destino = await destinoDe(controle, organizacaoId)
    const pool = new Pool({
      host: destino.host,
      port: destino.port,
      database: destino.database,
      user: destino.username,
      password: senhaDaOrganizacao(destino.password_env),
      max: CONEXOES_POR_ORGANIZACAO,
    })
    try {
      const dona = await resolverOrganizacao(pool)
      if (dona.id !== organizacaoId) {
        throw new Error(
          `O registry manda a organização ${organizacaoId} para o banco ` +
            `${destino.database}@${destino.host}:${destino.port}, e esse banco diz ser da ` +
            `organização ${dona.id} (${dona.code}). Recusado antes de servir qualquer ` +
            'request: um destino trocado no registry serve dado de um cliente com a ' +
            'cara do dado de outro.',
        )
      }
    } catch (erro) {
      await pool.end()
      throw erro
    }
    return pool
  }

  return {
    controle,

    daOrganizacao(organizacaoId: string): Promise<Pool> {
      const jaAberto = pools.get(organizacaoId)
      if (jaAberto) return jaAberto
      // A promessa entra no mapa ANTES de resolver — é o que faz o segundo
      // request esperar em vez de abrir um pool paralelo.
      const promessa = abrir(organizacaoId).catch((erro: unknown) => {
        pools.delete(organizacaoId)
        throw erro
      })
      pools.set(organizacaoId, promessa)
      return promessa
    },

    async encerrar(): Promise<void> {
      const abertos = [...pools.values()]
      pools.clear()
      // `allSettled`: um pool que já morreu não pode impedir os outros de
      // fecharem, nem o processo de sair.
      await Promise.allSettled(abertos.map(async (p) => (await p).end()))
      await controle.end()
    },
  }
}

/**
 * A linha do registry, com a organização ativa conferida na mesma consulta.
 *
 * Organização desativada não vira 500 mais tarde por credencial que não conecta:
 * some aqui, com nome. E o erro NÃO diz "não existe" versus "está inativa" para
 * quem chama de fora — quem chama de fora é a borda, com um id que veio da
 * sessão, e a sessão não é lugar de sondar o registry.
 */
async function destinoDe(controle: Pool, organizacaoId: string): Promise<DestinoDaOrganizacao> {
  const { rows } = await controle.query<DestinoDaOrganizacao>(
    `${SELECT_DO_DESTINO}
       FROM org_databases d
       JOIN organizations o ON o.id = d.organization_id
      WHERE d.organization_id = $1 AND o.active`,
    [organizacaoId],
  )
  const destino = rows[0]
  if (destino === undefined) {
    throw new Error(
      `Organização ${organizacaoId} não tem banco no registry (ou está inativa). ` +
        'Provisionar é escrever a linha em `org_databases` e pôr a senha no ambiente ' +
        'que `password_env` aponta — as duas metades, ou a organização não conecta.',
    )
  }
  return destino
}

const SELECT_DO_DESTINO = `SELECT d.host, d.port, d.database, d.username, d.password_env,
            d.owner_username, d.owner_password_env`

/**
 * Toda organização ativa do registry. Alimenta a migração, que passou a ser N+1
 * bancos: o controle e o produto de cada uma.
 */
export async function organizacoesRegistradas(
  controle: Pool,
): Promise<Array<{ id: string; code: string }>> {
  const { rows } = await controle.query<{ id: string; code: string }>(
    'SELECT id, code FROM organizations WHERE active ORDER BY code',
  )
  return rows
}

/**
 * As organizações ativas com o destino de cada uma — o que a migração precisa
 * para alcançar N bancos sem uma lista de DSNs mantida à mão fora do sistema.
 */
export async function destinosRegistrados(
  controle: Pool,
): Promise<Array<{ id: string; code: string; destino: DestinoDaOrganizacao }>> {
  const { rows } = await controle.query<DestinoDaOrganizacao & { id: string; code: string }>(
    `${SELECT_DO_DESTINO}, o.id, o.code
       FROM org_databases d
       JOIN organizations o ON o.id = d.organization_id
      WHERE o.active
      ORDER BY o.code`,
  )
  return rows.map(({ id, code, ...destino }) => ({ id, code, destino }))
}

/**
 * O DSN de um destino, montado na hora com a senha vinda do ambiente.
 *
 * Existe para as FERRAMENTAS — migrar, semear, conferir schema —, que falam por
 * URL e não por pool. O servidor não passa por aqui: ele pede pool a
 * `daOrganizacao`, que é onde as duas travas moram.
 *
 * A senha vai codificada: senha de banco com `@` ou `/` quebraria a URL, e o
 * sintoma seria uma falha de conexão que parece host errado.
 */
export function urlDoDestino(
  destino: DestinoDaOrganizacao,
  papel: PapelNaOrganizacao,
): string {
  const usuario = papel === 'migracao' ? destino.owner_username : destino.username
  const variavel = papel === 'migracao' ? destino.owner_password_env : destino.password_env
  const senha = encodeURIComponent(senhaDaOrganizacao(variavel))
  return `postgres://${encodeURIComponent(usuario)}:${senha}@${destino.host}:${destino.port}/${destino.database}`
}
