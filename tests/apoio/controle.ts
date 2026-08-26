/**
 * O banco de CONTROLE dos testes, e os bancos de PRODUTO que ele roteia.
 *
 * `banco.ts` monta um Postgres com as identidades certas para provar o recorte
 * entre EMPRESAS (nível 2, RLS). Este arquivo monta a camada de cima — o recorte
 * entre ORGANIZAÇÕES (nível 1, conexão) — e a monta com o mesmo cuidado, pelo
 * mesmo motivo: uma bateria de isolamento que roda com um usuário só, capaz de
 * conectar em todos os bancos, passaria contra uma instalação sem trava nenhuma.
 *
 * Então aqui cada organização ganha:
 *
 *   - **o seu BANCO** (`CREATE DATABASE`, no mesmo cluster do container);
 *   - **o seu usuário de runtime**, membro de `cabinet_app`, sem `BYPASSRLS`;
 *   - **`CONNECT` só no banco dela** — `REVOKE ... FROM PUBLIC` e um `GRANT`
 *     nominal. É esta linha que faz `isolamento-de-organizacao.test.ts` poder
 *     provar a recusa pelo servidor, e não pelo `if` de alguém.
 *
 * O registry (`org_databases`) aponta para tudo isso, e a senha vai pelo
 * ambiente — `password_env` guarda o NOME da variável, como em produção. Os
 * testes escrevem em `process.env` porque é exatamente esse o caminho de
 * verdade; um atalho que injetasse a senha por parâmetro mediria um código que
 * não existe.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { Client, Pool } from 'pg'
import { DIRETORIO_CONTROLE, migrar } from '../../src/core/db/migrar.ts'
import { adotarOrganizacao } from '../../src/core/db/provisionar.ts'
import { garantirUsuarioRuntime } from '../../src/core/db/runtime.ts'
import { criarRoteador, type Roteador } from '../../src/core/tenancy/roteador.ts'

const IMAGEM = 'postgres:17-alpine'
const SENHA_DONO = 'cabinet_owner'
const BASE_DE_CONTROLE = 'cabinet_controle'
const USUARIO_DE_CONTROLE = 'cabinet_controle_runtime'
const SENHA_DE_CONTROLE = 'cabinet_controle_runtime'

export type OrganizacaoDeTeste = {
  id: string
  code: string
  /** O banco de produto dela, no mesmo cluster. */
  database: string
  /** O usuário de runtime DELA — não conecta no banco de nenhuma outra. */
  username: string
  senha: string
  /** Nome da variável de ambiente onde a senha foi posta. */
  passwordEnv: string
  /** Pool com a identidade da aplicação para esta organização. */
  runtime: Pool
  /** Pool do dono do schema deste banco. Só para semear. */
  dono: Pool
  urlDono: string
  urlRuntime: string
}

export type Instalacao = {
  container: StartedPostgreSqlContainer
  /** Pool do controle com a identidade da aplicação. */
  controle: Pool
  /** A URL do controle — quem precisa de um roteador NOVO abre o seu por aqui. */
  urlControle: string
  /** Pool do dono do controle. Só para semear o registry. */
  donoDoControle: Pool
  roteador: Roteador
  organizacoes: OrganizacaoDeTeste[]
  encerrar: () => Promise<void>
}

/** O bootstrap de superusuário, aplicado a um banco. Cria `cabinet_owner` e a extensão. */
export async function prepararBanco(uri: string): Promise<void> {
  const bootstrap = await readFile(
    path.resolve(import.meta.dirname, '../../scripts/preparar-banco.sql'),
    'utf8',
  )
  const cliente = new Client({ connectionString: uri })
  await cliente.connect()
  try {
    await cliente.query(bootstrap)
  } finally {
    await cliente.end()
  }
}

/**
 * Sobe uma instalação inteira: um controle e N bancos de produto, cada um com o
 * seu usuário e cada um alcançável só por ele.
 *
 * `codigos` nomeia as organizações. Duas é o mínimo interessante — com uma só,
 * "A não alcança B" não tem B, e a bateria de isolamento não teria o que provar.
 */
export async function subirInstalacao(codigos: string[] = ['ALFA', 'BETA']): Promise<Instalacao> {
  const container = await new PostgreSqlContainer(IMAGEM).start()
  const host = container.getHost()
  const porta = container.getMappedPort(5432)
  const sufixo = randomUUID().slice(0, 8).replaceAll('-', '')

  const uriSuper = container.getConnectionUri()
  await prepararBanco(uriSuper)

  const superusuario = new Client({ connectionString: uriSuper })
  await superusuario.connect()

  const urlDe = (base: string, usuario: string, senha: string) =>
    `postgres://${usuario}:${senha}@${host}:${porta}/${base}`

  /**
   * O URI de SUPERUSUÁRIO apontado para outro banco do mesmo cluster.
   *
   * Derivado do que o container informa, e não montado com usuário e senha
   * escritos aqui: o Testcontainers escolhe as credenciais, e chutá-las dá
   * `password authentication failed for user "postgres"` — que parece problema de
   * permissão e é erro de digitação. Medido nesta sessão.
   */
  const comoSuperEm = (base: string): string => {
    const alvo = new URL(uriSuper)
    alvo.pathname = `/${base}`
    return alvo.toString()
  }

  try {
    // ------------------------------------------------------------- controle --
    await superusuario.query(`CREATE DATABASE ${BASE_DE_CONTROLE} OWNER cabinet_owner`)
    const urlDonoControle = urlDe(BASE_DE_CONTROLE, 'cabinet_owner', SENHA_DONO)
    await migrar(urlDonoControle, undefined, DIRETORIO_CONTROLE)
    await garantirUsuarioRuntime(
      urlDonoControle,
      USUARIO_DE_CONTROLE,
      SENHA_DE_CONTROLE,
      'cabinet_controle',
    )

    const organizacoes: OrganizacaoDeTeste[] = []
    const donoDoControle = new Pool({ connectionString: urlDonoControle })

    // -------------------------------------------------------- uma por vez ----
    for (const code of codigos) {
      const chave = `${code}_${sufixo}`.toLowerCase()
      const database = `cabinet_${chave}`
      const username = `runtime_${chave}`
      const senha = `senha_${chave}`
      const passwordEnv = `CABINET_SENHA_ORG_${code.toUpperCase()}_${sufixo.toUpperCase()}`

      await superusuario.query(`CREATE DATABASE ${database} OWNER cabinet_owner`)
      // O bootstrap de novo, agora no banco novo: a extensão `unaccent` é objeto
      // do BANCO, e sem ela a `0004` não aplica.
      await prepararBanco(comoSuperEm(database))

      const urlDono = urlDe(database, 'cabinet_owner', SENHA_DONO)
      await migrar(urlDono)
      await garantirUsuarioRuntime(urlDono, username, senha)

      // **A trava que faz o teste negativo ser sobre o Postgres.** Sem estas
      // duas linhas, qualquer papel do cluster conecta em qualquer banco — o
      // padrão do `CONNECT` para `PUBLIC` — e "a organização A não alcança o
      // banco da B" seria só uma afirmação sobre o nosso código.
      await superusuario.query(`REVOKE CONNECT ON DATABASE ${database} FROM PUBLIC`)
      await superusuario.query(`GRANT CONNECT ON DATABASE ${database} TO ${username}`)
      await superusuario.query(`GRANT CONNECT ON DATABASE ${database} TO cabinet_owner`)

      process.env[passwordEnv] = senha

      const dono = new Pool({ connectionString: urlDono })

      // **Identidade PRÓPRIA, e é o passo que faz a trava 2 existir.** A `0003`
      // insere a organização com id FIXO em todo banco migrado; sem adotar uma
      // identidade aqui, os dois bancos responderiam o mesmo uuid quando o
      // roteador perguntasse de quem eles são, e a conferência nunca recusaria
      // nada. É o mesmo `adotarOrganizacao` que o provisionamento de verdade usa.
      const id = randomUUID()
      await adotarOrganizacao(dono, { id, code, name: `Organização ${code}` })
      await donoDoControle.query(`INSERT INTO organizations (id, code, name) VALUES ($1, $2, $3)`, [
        id,
        code,
        `Organização ${code}`,
      ])
      await donoDoControle.query(
        `INSERT INTO org_databases
           (organization_id, host, port, database, username, password_env,
            owner_username, owner_password_env)
         VALUES ($1, $2, $3, $4, $5, $6, 'cabinet_owner', 'CABINET_SENHA_DONO_DE_TESTE')`,
        [id, host, porta, database, username, passwordEnv],
      )

      organizacoes.push({
        id,
        code,
        database,
        username,
        senha,
        passwordEnv,
        runtime: new Pool({ connectionString: urlDe(database, username, senha) }),
        dono,
        urlDono,
        urlRuntime: urlDe(database, username, senha),
      })
    }
    process.env.CABINET_SENHA_DONO_DE_TESTE = SENHA_DONO

    const urlControle = urlDe(BASE_DE_CONTROLE, USUARIO_DE_CONTROLE, SENHA_DE_CONTROLE)
    const controle = new Pool({ connectionString: urlControle })
    const roteador = criarRoteador(controle)

    return {
      container,
      controle,
      urlControle,
      donoDoControle,
      roteador,
      organizacoes,
      encerrar: async () => {
        // `roteador.encerrar()` já fecha o `controle` — ele é o pool do roteador.
        await roteador.encerrar()
        await donoDoControle.end()
        for (const o of organizacoes) {
          await o.runtime.end()
          await o.dono.end()
          delete process.env[o.passwordEnv]
        }
        await container.stop()
      },
    }
  } finally {
    await superusuario.end()
  }
}
