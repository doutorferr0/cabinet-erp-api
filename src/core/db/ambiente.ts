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
