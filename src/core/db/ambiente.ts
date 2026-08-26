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
 *
 * ## E por que são QUATRO, desde o banco de controle
 *
 * O par acima descreve UM banco de produto. Com o nível 1 promovido a banco
 * dedicado, o processo passa a conhecer dois mundos:
 *
 * - `DATABASE_URL_CONTROLE` / `DATABASE_URL_CONTROLE_MIGRACAO` — o banco de
 *   controle, um só na instalação: credencial, sessão e o registry
 *   organização → banco. É o ÚNICO que o processo abre por variável de ambiente.
 * - `DATABASE_URL` / `DATABASE_URL_MIGRACAO` — um banco de produto. Em produção
 *   o servidor não os lê: quem diz onde mora cada organização é `org_databases`,
 *   e quem monta o pool é `src/core/tenancy/roteador.ts`. As duas continuam
 *   existindo para as ferramentas de UM banco — migrar, semear, `db:pull` — e
 *   para o par local de uma organização só.
 *
 * A distinção importa porque o dia em que o servidor voltar a ler `DATABASE_URL`
 * para servir request é o dia em que toda organização passa a cair no mesmo
 * banco. `tests/arquitetura.test.ts` cobra que `main.ts` não faça isso.
 */

export type PapelDeConexao = 'runtime' | 'migracao' | 'controle' | 'controle-migracao'

const VARIAVEL: Record<PapelDeConexao, string> = {
  runtime: 'DATABASE_URL',
  migracao: 'DATABASE_URL_MIGRACAO',
  controle: 'DATABASE_URL_CONTROLE',
  'controle-migracao': 'DATABASE_URL_CONTROLE_MIGRACAO',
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
 * A senha do usuário de banco de UMA organização, pelo NOME da variável que
 * `org_databases.password_env` aponta.
 *
 * Indireção de propósito: o registry diz QUAL segredo usar, o ambiente diz qual
 * é. Guardar a senha na linha faria de todo `SELECT` no registry — listar
 * clientes, conferir para onde aponta cada um — um vazamento de credencial de
 * banco.
 *
 * Falha em voz alta, como `urlDoBanco`: organização provisionada cuja senha não
 * está no ambiente é organização que não conecta, e descobrir isso na subida é
 * melhor que descobrir no primeiro login do cliente.
 */
export function senhaDaOrganizacao(nomeDaVariavel: string): string {
  const valor = process.env[nomeDaVariavel]
  if (!valor) {
    throw new Error(
      `${nomeDaVariavel} não está definida. É a senha do usuário de banco de uma ` +
        'organização, apontada por `org_databases.password_env` — o registry diz qual ' +
        'segredo usar, o ambiente diz qual é.',
    )
  }
  return valor
}
