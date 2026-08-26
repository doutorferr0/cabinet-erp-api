/**
 * As duas URLs de banco, e por que são duas.
 *
 * `DATABASE_URL_MIGRACAO` conecta como DONO do schema: pode `ALTER TABLE`, logo
 * poderia desligar a própria política de RLS. `DATABASE_URL` conecta como o papel
 * de runtime, que não é dono e não tem `BYPASSRLS`.
 *
 * Manter as duas separadas não é organização de arquivo — é a diferença entre RLS
 * e RLS decorativo. Uma aplicação que sirva request com a URL de migração passa em
 * todo teste de comportamento e não protege nada.
 *
 * Não há valor padrão para nenhuma das duas. Um padrão `localhost` é o tipo de
 * conveniência que, no dia errado, faz o processo subir apontado para o banco
 * errado em silêncio.
 */

export type PapelDeConexao = 'runtime' | 'migracao'

const VARIAVEL: Record<PapelDeConexao, string> = {
  runtime: 'DATABASE_URL',
  migracao: 'DATABASE_URL_MIGRACAO',
}

export function urlDoBanco(papel: PapelDeConexao): string {
  const nome = VARIAVEL[papel]
  const valor = process.env[nome]
  if (!valor) {
    throw new Error(
      `${nome} não está definida. Ver .env.example: a URL de ${papel} é obrigatória ` +
        'e não tem padrão — a de migração é do dono do schema, a de runtime não é.',
    )
  }
  return valor
}

/**
 * A TERCEIRA url, e ela é DE PROPÓSITO uma função à parte.
 *
 * Superusuário ignora `FORCE ROW LEVEL SECURITY` sempre — é a armadilha nº1 do
 * `notas-bakeoff.md`, e é por isso que nem o dono do schema é superusuário aqui.
 * Acrescentar `'superusuario'` a `PapelDeConexao` deixaria qualquer arquivo do
 * `src/` pedir essa conexão pelo mesmo `urlDoBanco()` que o resto usa, e um
 * `urlDoBanco('superusuario')` perdido num handler passaria em toda revisão por
 * parecer com as outras duas chamadas. Como função separada, quem a chama tem de
 * escrever o nome dela — hoje só `preparar.ts`, e é o que `arquitetura.test.ts`
 * cobra ao exigir que a leitura da variável fique neste arquivo.
 *
 * Ela existe para UM passo: `pnpm db:prepare`, que cria o papel dono e a extensão
 * `unaccent` num Postgres que subiu sem o `initdb` do compose — o caso do service
 * container no CI. Em desenvolvimento o compose já fez isso e ninguém a define.
 */
export function urlDeSuperusuario(): string {
  const valor = process.env.DATABASE_URL_SUPERUSUARIO
  if (!valor) {
    throw new Error(
      'DATABASE_URL_SUPERUSUARIO não está definida. É a única variável de ' +
        'superusuário do repositório e serve a um passo só (`pnpm db:prepare`): ' +
        'criar o papel dono e a extensão `unaccent` onde não houve `initdb`.',
    )
  }
  return valor
}
