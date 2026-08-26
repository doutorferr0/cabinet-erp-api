/**
 * PROVISIONAR uma organização: dar ao banco de produto a identidade dela.
 *
 * A migração `0003` insere `organizations` com um id FIXO
 * (`0197c1a0-0000-7000-8000-000000000001`) e o código `PADRAO`. Isso era correto
 * enquanto o nível 1 era uma linha num banco compartilhado: o id precisava ser o
 * mesmo em toda instalação, e o comentário de lá diz exatamente isso.
 *
 * **Com um banco por organização, o mesmo id em todos é um defeito, e é grave.**
 * Ele não quebra nada no dia a dia — quebra a garantia: a trava 2 do roteador
 * pergunta ao banco recém-aberto de quem ele é, para recusar um destino trocado.
 * Se todo banco responde o mesmo uuid, a resposta é sempre "sim, sou eu", e a
 * conferência vira decoração. Foi assim que o defeito apareceu: pela colisão de
 * chave primária no controle, ao registrar a segunda organização.
 *
 * Então a identidade passa a ser dada AQUI, no provisionamento, e não pela
 * migração. A migração continua deixando o placeholder — é o que mantém a
 * instalação de uma organização só funcionando sem passo novo —, e provisionar é
 * o momento em que o banco deixa de ser "um banco migrado" e vira "o banco da
 * organização X".
 */

import type { Pool } from 'pg'

export type IdentidadeDaOrganizacao = { id: string; code: string; name: string }

/**
 * Faz este banco de produto declarar-se da organização informada.
 *
 * Idempotente: rodar de novo com a mesma identidade não muda nada. Rodar com
 * outra REPOINTA o banco — e é a única forma sancionada de fazer isso, porque
 * ela leva `tenants.organization_id` junto.
 *
 * ## Por que três comandos, e não um `UPDATE ... SET id`
 *
 * `tenants.organization_id` tem FK para `organizations (id)`, sem `DEFERRABLE`.
 * Trocar o id da linha existente violaria a referência no instante entre os dois
 * comandos, mesmo dentro de uma transação. Inserir a nova, repontar os filhos e
 * só então apagar a antiga nunca deixa a referência pendurada — e cada passo é
 * legível como o que é.
 */
export async function adotarOrganizacao(
  pool: Pool,
  identidade: IdentidadeDaOrganizacao,
): Promise<{ adotada: boolean }> {
  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')

    const { rows } = await cliente.query<{ id: string }>('SELECT id FROM organizations')
    if (rows.length > 1) {
      throw new Error(
        `Este banco tem ${rows.length} organizações. Um banco de produto é de UMA ` +
          'organização — duas linhas aqui são dados de clientes diferentes lado a lado.',
      )
    }
    const atual = rows[0]?.id
    if (atual === identidade.id) {
      // Já é dele. Ainda assim atualiza nome e código: o registry pode ter
      // renomeado o cliente, e o banco do produto é quem responde à trava 2.
      await cliente.query('UPDATE organizations SET code = $2, name = $3 WHERE id = $1', [
        identidade.id,
        identidade.code,
        identidade.name,
      ])
      await cliente.query('COMMIT')
      return { adotada: false }
    }

    await cliente.query(
      `INSERT INTO organizations (id, code, name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name`,
      [identidade.id, identidade.code, identidade.name],
    )
    await cliente.query('UPDATE tenants SET organization_id = $1', [identidade.id])
    await cliente.query('DELETE FROM organizations WHERE id <> $1', [identidade.id])

    await cliente.query('COMMIT')
    return { adotada: true }
  } catch (erro) {
    await cliente.query('ROLLBACK')
    throw erro
  } finally {
    cliente.release()
  }
}

/**
 * CLI: `pnpm provision:dev` — o passo que o banco de controle acrescentou ao
 * `pnpm setup:dev`.
 *
 * Ele faz, para a UMA organização do par local, o que o provisionamento de um
 * cliente novo faz em produção:
 *
 *   1. migra o banco de CONTROLE;
 *   2. migra o banco de PRODUTO (o `DATABASE_URL_MIGRACAO` deste `.env`);
 *   3. dá ao produto uma identidade própria e a registra em `org_databases`.
 *
 * **A ordem tem uma razão dura:** `pnpm migrate` migra o controle e os bancos
 * das organizações REGISTRADAS. Antes do primeiro registro não há nenhuma, então
 * ele não teria o que migrar — e o banco de produto ficaria para trás sem
 * ninguém notar. Este script quebra esse ovo-e-galinha uma vez; do segundo dia em
 * diante `pnpm migrate` basta.
 *
 * As senhas NÃO entram no registry: entram as variáveis que as guardam
 * (`CABINET_SENHA_ORG_PADRAO`, `CABINET_SENHA_DONO_PADRAO`), e o script confere
 * que elas batem com as das URLs. Sem essa conferência o registro nasceria
 * apontando para um segredo errado e o erro só apareceria no primeiro login,
 * como "senha inválida" — que não fala de banco nenhum.
 */
if (process.argv[1] === import.meta.filename) {
  const { Pool: PoolDoCli } = await import('pg')
  const { migrar, DIRETORIO_CONTROLE } = await import('./migrar.ts')
  const { urlDoBanco } = await import('./ambiente.ts')

  if (process.env.NODE_ENV === 'production') {
    console.error('provisionamento de desenvolvimento não roda com NODE_ENV=production')
    process.exit(2)
  }

  const CODIGO = process.env.CABINET_ORG_DEV ?? 'PADRAO'
  const NOME_SENHA_RUNTIME = `CABINET_SENHA_ORG_${CODIGO}`
  const NOME_SENHA_DONO = `CABINET_SENHA_DONO_${CODIGO}`

  const produto = new URL(urlDoBanco('runtime'))
  const produtoDono = new URL(urlDoBanco('migracao'))

  /** A senha da URL e a da variável têm de ser a MESMA, ou o registry mente. */
  const conferir = (nome: string, daUrl: string, papel: string): string => {
    const valor = process.env[nome]
    if (!valor) {
      throw new Error(
        `${nome} não está definida. Ela guarda a senha de ${papel} da organização ` +
          `${CODIGO}, e é o nome que vai para \`org_databases.password_env\` — a senha ` +
          'em si nunca entra na tabela. Ver `.env.example`.',
      )
    }
    if (valor !== daUrl) {
      throw new Error(
        `${nome} não bate com a senha de ${papel} da URL correspondente (ver ` +
          '`src/core/db/ambiente.ts`). O registry passaria a apontar para um segredo que ' +
          'não abre este banco, e o erro só apareceria no primeiro login, como ' +
          'credencial inválida.',
      )
    }
    return valor
  }
  conferir(NOME_SENHA_RUNTIME, decodeURIComponent(produto.password), 'runtime')
  conferir(NOME_SENHA_DONO, decodeURIComponent(produtoDono.password), 'dono')

  console.log('controle:')
  for (const { versao, jaEstava } of await migrar(
    urlDoBanco('controle-migracao'),
    undefined,
    DIRETORIO_CONTROLE,
  )) {
    console.log(`  ${jaEstava ? '·' : '✓'} ${versao}`)
  }

  console.log(`${CODIGO}:`)
  for (const { versao, jaEstava } of await migrar(urlDoBanco('migracao'))) {
    console.log(`  ${jaEstava ? '·' : '✓'} ${versao}`)
  }

  const donoDoProduto = new PoolDoCli({ connectionString: urlDoBanco('migracao') })
  const controle = new PoolDoCli({ connectionString: urlDoBanco('controle-migracao') })
  try {
    // Id ESTÁVEL entre execuções: rodar duas vezes não pode dar duas identidades
    // ao mesmo banco. Ele sai do que já está lá — o placeholder da `0003` na
    // primeira vez, a identidade adotada nas seguintes.
    const { rows } = await donoDoProduto.query<{ id: string }>('SELECT id FROM organizations')
    const id = rows[0]?.id
    if (id === undefined) throw new Error('o banco de produto não foi migrado')

    const { adotada } = await adotarOrganizacao(donoDoProduto, {
      id,
      code: CODIGO,
      name: `Organização ${CODIGO}`,
    })

    await controle.query(
      `INSERT INTO organizations (id, code, name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name`,
      [id, CODIGO, `Organização ${CODIGO}`],
    )
    await controle.query(
      `INSERT INTO org_databases
         (organization_id, host, port, database, username, password_env,
          owner_username, owner_password_env)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (organization_id) DO UPDATE
          SET host = EXCLUDED.host, port = EXCLUDED.port, database = EXCLUDED.database,
              username = EXCLUDED.username, password_env = EXCLUDED.password_env,
              owner_username = EXCLUDED.owner_username,
              owner_password_env = EXCLUDED.owner_password_env,
              updated_at = now()`,
      [
        id,
        produto.hostname,
        Number(produto.port || 5432),
        produto.pathname.replace(/^\//, ''),
        decodeURIComponent(produto.username),
        NOME_SENHA_RUNTIME,
        decodeURIComponent(produtoDono.username),
        NOME_SENHA_DONO,
      ],
    )
    console.log(
      `✓ organização ${CODIGO} registrada ${adotada ? '(identidade adotada agora)' : '(já era dela)'}`,
    )
  } finally {
    await donoDoProduto.end()
    await controle.end()
  }
}
