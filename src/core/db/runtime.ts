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
 */

import { Client } from 'pg'

const NOME_VALIDO = /^[a-z_][a-z0-9_]*$/

export async function garantirUsuarioRuntime(
  urlMigracao: string,
  usuario: string,
  senha: string,
): Promise<void> {
  // `CREATE ROLE` não aceita parâmetro ligado — nem no nome, nem na senha. Os dois
  // entram na string do comando. Daí a lista branca no nome e o escape na senha.
  if (!NOME_VALIDO.test(usuario)) {
    throw new Error(`Nome de papel inválido: ${usuario}`)
  }

  const cliente = new Client({ connectionString: urlMigracao })
  await cliente.connect()
  try {
    const existe = await cliente.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [usuario])
    const verbo = existe.rowCount === 0 ? 'CREATE' : 'ALTER'
    await cliente.query(
      `${verbo} ROLE ${usuario} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${literal(senha)}`,
    )
    await cliente.query(`GRANT cabinet_app TO ${usuario}`)
  } finally {
    await cliente.end()
  }
}

/** Literal SQL com aspas escapadas — o comando acima não aceita parâmetro ligado. */
function literal(valor: string): string {
  return `'${valor.replaceAll("'", "''")}'`
}
