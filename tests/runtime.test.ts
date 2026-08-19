/**
 * O PAPEL DE RUNTIME, criado DUAS vezes contra o mesmo Postgres.
 *
 * `pnpm setup:dev` é a cadeia `db:up && migrate && db:runtime && seed:dev`, e ela
 * só valia uma vez por banco: `garantirUsuarioRuntime` mandava
 * `ALTER ROLE ... LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ...` quando o papel já
 * existia, e no PG16+ tocar em `SUPERUSER` — inclusive para NEGÁ-LO — exige ser
 * superusuário. `cabinet_owner` tem `CREATEROLE` e não tem `SUPERUSER`, então
 * banco novo passava e banco reaproveitado reprovava sempre (issue #24).
 *
 * O defeito era invisível para a bateria porque cada arquivo de teste sobe o SEU
 * container: o papel nunca preexistia. Este arquivo é o único lugar do repo que
 * chama a função uma segunda vez — que é a única condição em que ela quebrava.
 *
 * Os casos de papel errado usam o SUPERUSUÁRIO do container para montar o
 * cenário. É de propósito: só um superusuário consegue criar um papel com
 * `BYPASSRLS`, e é justamente por isso que o script não pode se dar ao luxo de
 * consertar um — ele não tem como.
 */

import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { garantirUsuarioRuntime } from '../src/core/db/runtime.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** Os atributos que decidem se o papel serve como runtime. */
async function atributos(nome: string): Promise<{
  rolcanlogin: boolean
  rolsuper: boolean
  rolbypassrls: boolean
} | null> {
  const { rows } = await banco.dono.query(
    'SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1',
    [nome],
  )
  return rows[0] ?? null
}

/** Conecta de verdade com a senha — a única prova de que o `ALTER` pegou. */
async function conectaCom(usuario: string, senha: string): Promise<boolean> {
  const url = new URL(banco.urlDono)
  const cliente = new Client({
    host: url.hostname,
    port: Number(url.port),
    database: url.pathname.slice(1),
    user: usuario,
    password: senha,
  })
  try {
    await cliente.connect()
    await cliente.end()
    return true
  } catch {
    return false
  }
}

/** Cria um papel torto com o superusuário do container — o que o script não faz. */
async function comoSuperusuario(sql: string): Promise<void> {
  const cliente = new Client({ connectionString: banco.container.getConnectionUri() })
  await cliente.connect()
  try {
    await cliente.query(sql)
  } finally {
    await cliente.end()
  }
}

describe('rodar duas vezes no mesmo banco', () => {
  // `subirBanco` já chamou a função uma vez com `cabinet_runtime`. Estes casos
  // são, portanto, a SEGUNDA e a TERCEIRA execução sobre o mesmo papel.
  it('a segunda execução não reprova — é a issue #24', async () => {
    await expect(
      garantirUsuarioRuntime(banco.urlDono, 'cabinet_runtime', 'cabinet_runtime'),
    ).resolves.toBeUndefined()
  })

  it('os atributos de segurança sobrevivem à reexecução', async () => {
    await garantirUsuarioRuntime(banco.urlDono, 'cabinet_runtime', 'cabinet_runtime')
    // O `ALTER` toca só a senha, então quem garante estes três continua sendo o
    // `CREATE` da primeira vez. Se alguém devolver os atributos ao `ALTER`, o
    // caso acima volta a falhar com `permission denied to alter role`.
    expect(await atributos('cabinet_runtime')).toEqual({
      rolcanlogin: true,
      rolsuper: false,
      rolbypassrls: false,
    })
  })

  it('a senha nova vale de verdade na segunda execução', async () => {
    await garantirUsuarioRuntime(banco.urlDono, 'cabinet_runtime', 'senha-trocada-no-alter')
    expect(await conectaCom('cabinet_runtime', 'senha-trocada-no-alter')).toBe(true)
    expect(await conectaCom('cabinet_runtime', 'cabinet_runtime')).toBe(false)

    // Devolvida ao valor que o resto da bateria usa — o pool de runtime deste
    // container foi aberto com ela e outros arquivos não sabem desta troca.
    await garantirUsuarioRuntime(banco.urlDono, 'cabinet_runtime', 'cabinet_runtime')
    expect(await conectaCom('cabinet_runtime', 'cabinet_runtime')).toBe(true)
  })

  it('o papel continua membro de `cabinet_app` depois de reexecutar', async () => {
    await garantirUsuarioRuntime(banco.urlDono, 'cabinet_runtime', 'cabinet_runtime')
    const { rows } = await banco.dono.query('SELECT pg_has_role($1, $2, $3) AS membro', [
      'cabinet_runtime',
      'cabinet_app',
      'member',
    ])
    expect(rows[0]?.membro).toBe(true)
  })
})

describe('papel novo nasce com os atributos certos', () => {
  it('`CREATE` carrega LOGIN, NOSUPERUSER e NOBYPASSRLS', async () => {
    await garantirUsuarioRuntime(banco.urlDono, 'runtime_recem_criado', 'senha-do-novo')
    expect(await atributos('runtime_recem_criado')).toEqual({
      rolcanlogin: true,
      rolsuper: false,
      rolbypassrls: false,
    })
    expect(await conectaCom('runtime_recem_criado', 'senha-do-novo')).toBe(true)
  })
})

describe('papel preexistente errado FALHA ALTO, não conserta em silêncio', () => {
  it('recusa papel com BYPASSRLS e diz o comando que conserta', async () => {
    await comoSuperusuario(`CREATE ROLE runtime_com_bypass LOGIN BYPASSRLS PASSWORD 'x'`)
    await expect(garantirUsuarioRuntime(banco.urlDono, 'runtime_com_bypass', 'x')).rejects.toThrow(
      /BYPASSRLS/,
    )
    await expect(garantirUsuarioRuntime(banco.urlDono, 'runtime_com_bypass', 'x')).rejects.toThrow(
      /ALTER ROLE runtime_com_bypass LOGIN NOSUPERUSER NOBYPASSRLS/,
    )

    // Não mexeu no papel: recusar é parar, não normalizar por baixo.
    expect((await atributos('runtime_com_bypass'))?.rolbypassrls).toBe(true)
  })

  it('recusa papel SUPERUSER', async () => {
    await comoSuperusuario(`CREATE ROLE runtime_super SUPERUSER LOGIN PASSWORD 'x'`)
    await expect(garantirUsuarioRuntime(banco.urlDono, 'runtime_super', 'x')).rejects.toThrow(
      /SUPERUSER/,
    )
  })

  it('recusa papel NOLOGIN — a aplicação não conseguiria conectar', async () => {
    await comoSuperusuario('CREATE ROLE runtime_sem_login NOLOGIN')
    await expect(garantirUsuarioRuntime(banco.urlDono, 'runtime_sem_login', 'x')).rejects.toThrow(
      /NOLOGIN/,
    )
  })

  it('a senha NÃO é trocada quando o papel é recusado', async () => {
    await comoSuperusuario(`CREATE ROLE runtime_torto LOGIN BYPASSRLS PASSWORD 'senha-original'`)
    await expect(
      garantirUsuarioRuntime(banco.urlDono, 'runtime_torto', 'senha-nova'),
    ).rejects.toThrow()
    // A conferência vem ANTES do `ALTER`: papel recusado sai da função sem
    // nenhuma escrita, e não meio-alterado.
    expect(await conectaCom('runtime_torto', 'senha-original')).toBe(true)
    expect(await conectaCom('runtime_torto', 'senha-nova')).toBe(false)
  })
})

describe('nome de papel', () => {
  it('recusa nome fora da lista branca antes de abrir conexão', async () => {
    await expect(
      garantirUsuarioRuntime(banco.urlDono, 'runtime"; DROP TABLE quotes; --', 'x'),
    ).rejects.toThrow(/Nome de papel inválido/)
  })
})
