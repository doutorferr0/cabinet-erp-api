/**
 * Cria (ou confirma) o usuário de LOGIN que a aplicação usa, membro do papel de
 * grupo `cabinet_app`.
 *
 * Fica fora da migração porque leva senha, e senha não entra em arquivo
 * versionado. A migração cria o papel de grupo — sem login, sem senha, com os
 * `GRANT`s. Aqui só se pendura um usuário nele.
 *
 * Roda com a URL de MIGRAÇÃO: `cabinet_owner` tem `CREATEROLE`, e no PG16+ quem
 * cria um papel ganha `ADMIN OPTION` sobre ele, que é o que permite o `GRANT`
 * abaixo sem passar por superusuário.
 *
 * ## Os dois caminhos NÃO são o mesmo comando com verbo trocado
 *
 * Era assim, e falhava em todo banco que já tinha sido preparado antes
 * (issue #24, medido em 2026-08-19 montando o par local):
 *
 * ```
 * error: permission denied to alter role
 *   detail: 'Only roles with the SUPERUSER attribute may change the SUPERUSER attribute.'
 * ```
 *
 * `NOSUPERUSER` é atributo de superusuário, e no PG16+ **negá-lo também exige
 * ser superusuário**: a checagem é sobre TOCAR no atributo, não sobre o valor
 * que se quer gravar. Com `CREATEROLE` e sem `SUPERUSER`, o caminho `CREATE`
 * passa e o caminho `ALTER` reprova sempre — banco novo funciona, banco
 * reaproveitado nunca. Daí a separação:
 *
 * - **`CREATE`** carrega os atributos de segurança (`LOGIN NOSUPERUSER
 *   NOBYPASSRLS`), que é onde eles são garantia de que o papel NASCE certo;
 * - **`ALTER`** toca **apenas `PASSWORD`** — a única coisa que muda entre duas
 *   execuções, e a única que este papel tem privilégio para mudar.
 *
 * ## Papel preexistente errado FALHA ALTO
 *
 * Se o papel já existe com `SUPERUSER`, `BYPASSRLS` ou sem `LOGIN`, o script
 * para e diz qual atributo está errado e o comando que conserta. Não conserta
 * em silêncio por dois motivos, e o segundo é o que decide: **não pode** (o
 * `ALTER` exigiria exatamente o privilégio que falta), e **não deve** — um papel
 * de runtime com `BYPASSRLS` atravessa toda a política de empresa, então
 * encontrar um é achado de segurança, não estado a normalizar sem ninguém ver.
 */

import { Client } from 'pg'

const NOME_VALIDO = /^[a-z_][a-z0-9_]*$/

/** O que `pg_roles` responde sobre o papel — só os três que importam aqui. */
type AtributosDoPapel = {
  rolcanlogin: boolean
  rolsuper: boolean
  rolbypassrls: boolean
}

export async function garantirUsuarioRuntime(
  urlMigracao: string,
  usuario: string,
  senha: string,
  /**
   * O papel de GRUPO em que pendurar o usuário. `cabinet_app` é o do banco de
   * produto; o banco de CONTROLE tem o seu (`cabinet_controle`), com outros
   * `GRANT`s — ele não tem tabela por empresa nenhuma, e tem a credencial.
   *
   * Parâmetro, e não dois arquivos quase iguais: o que muda entre os dois bancos
   * é uma palavra, e o que NÃO pode mudar — `NOSUPERUSER`, `NOBYPASSRLS`, a
   * recusa de papel preexistente errado — é o arquivo inteiro.
   */
  papelDeGrupo: 'cabinet_app' | 'cabinet_controle' = 'cabinet_app',
): Promise<void> {
  // `CREATE ROLE` não aceita parâmetro ligado — nem no nome, nem na senha. Os dois
  // entram na string do comando. Daí a lista branca no nome e o escape na senha.
  if (!NOME_VALIDO.test(usuario)) {
    throw new Error(`Nome de papel inválido: ${usuario}`)
  }

  const cliente = new Client({ connectionString: urlMigracao })
  await cliente.connect()
  try {
    const { rows } = await cliente.query<AtributosDoPapel>(
      'SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1',
      [usuario],
    )
    const papel = rows[0]

    if (papel === undefined) {
      await cliente.query(
        `CREATE ROLE ${usuario} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${literal(senha)}`,
      )
    } else {
      exigirPapelSeguro(usuario, papel)
      await cliente.query(`ALTER ROLE ${usuario} PASSWORD ${literal(senha)}`)
    }

    // Idempotente por construção: `GRANT` de uma associação que já existe é
    // silencioso no Postgres. O que ele exige é `ADMIN OPTION` sobre o papel de
    // grupo — que `cabinet_owner` tem por tê-lo criado na migração.
    await cliente.query(`GRANT ${papelDeGrupo} TO ${usuario}`)
  } finally {
    await cliente.end()
  }
}

/**
 * Recusa papel preexistente que não serve como runtime.
 *
 * A mensagem carrega o comando de conserto porque quem esbarra nisto está com o
 * `pnpm setup:dev` parado no meio: sem a linha pronta, o próximo passo é
 * adivinhar a sintaxe de `ALTER ROLE` com o superusuário do container.
 */
function exigirPapelSeguro(usuario: string, papel: AtributosDoPapel): void {
  const problemas: string[] = []
  if (papel.rolsuper) {
    problemas.push('é SUPERUSER — superusuário ignora TODA política de empresa')
  }
  if (papel.rolbypassrls) {
    problemas.push('tem BYPASSRLS — atravessa o RLS sem deixar rastro')
  }
  if (!papel.rolcanlogin) {
    problemas.push('está NOLOGIN — a aplicação não conseguiria conectar')
  }
  if (problemas.length === 0) return

  const conserto = `ALTER ROLE ${usuario} LOGIN NOSUPERUSER NOBYPASSRLS`
  throw new Error(
    `O papel \`${usuario}\` já existe e não serve como runtime: ${problemas.join(' · ')}.\n` +
      'Corrigir aqui exigiria o privilégio de SUPERUSER, que o papel de migração não tem ' +
      '(e não deve ter). Rode como superusuário do banco:\n' +
      `  ${conserto};`,
  )
}

/** Literal SQL com aspas escapadas — o comando acima não aceita parâmetro ligado. */
function literal(valor: string): string {
  return `'${valor.replaceAll("'", "''")}'`
}

// CLI: `pnpm db:runtime`. Usuário e senha saem da PRÓPRIA URL de runtime, e não
// de mais duas variáveis — assim é impossível criar o papel com senha diferente
// da que a aplicação usa, que é o modo silencioso de errar isto.
//
// Este passo existe porque `pnpm migrate` sozinho deixa o banco de dev sem o
// papel de LOGIN: a migração cria `cabinet_app`, que é NOLOGIN. Sem ele o
// servidor sobe e responde `/health`, mas devolve 500 na primeira consulta e
// `down` em `/health/db`. Medido, não previsto.
if (process.argv[1] === import.meta.filename) {
  const { urlDoBanco } = await import('./ambiente.ts')

  // DOIS papéis, um por banco, e nenhum serve para o outro: os `GRANT` são
  // diferentes (o do produto tem as tabelas por empresa, o do controle tem a
  // credencial) e, mais importante, `CONNECT` é por banco. Um papel só para os
  // dois seria uma credencial que alcança o controle E um cliente.
  const pares = [
    { papel: 'runtime', migracao: 'migracao', grupo: 'cabinet_app' },
    { papel: 'controle', migracao: 'controle-migracao', grupo: 'cabinet_controle' },
  ] as const

  for (const { papel, migracao, grupo } of pares) {
    const alvo = new URL(urlDoBanco(papel))
    const usuario = decodeURIComponent(alvo.username)
    await garantirUsuarioRuntime(
      urlDoBanco(migracao),
      usuario,
      decodeURIComponent(alvo.password),
      grupo,
    )
    console.log(`✓ papel de ${papel} \`${usuario}\` pronto`)
  }
}
