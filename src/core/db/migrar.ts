/**
 * Aplicador de migrações em SQL cru.
 *
 * Arquivos `migrations/NNNN_nome.sql`, aplicados em ordem de nome, cada um dentro
 * da SUA transação. Já aplicadas ficam em `schema_migrations`, com o sha256 do
 * conteúdo: editar uma migração já aplicada é erro, não silêncio — foi o que
 * produziu, no repo de referência, o banco de um dev com a trava e o do outro sem.
 *
 * Roda com a URL de MIGRAÇÃO (dono do schema). Nunca com a de runtime.
 */

import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from 'pg'
import { urlDoBanco } from './ambiente.ts'

const RAIZ = path.resolve(import.meta.dirname, '../../..')

/**
 * Os DOIS conjuntos de migração, e por que não são um só com prefixo.
 *
 * `migrations/` é o banco do PRODUTO — um por organização, com RLS, `FORCE` e
 * política por empresa. `migrations-controle/` é o banco de CONTROLE — um só na
 * instalação inteira, sem `tenant_id` em lugar nenhum, com credencial, sessão e
 * o registry de para onde cada organização aponta.
 *
 * Cada banco tem a SUA `schema_migrations`, e é isso que torna a separação
 * necessária: um diretório só faria o controle contar como pendentes as 87
 * migrações do produto, e `/health/db` de um banco acusaria o atraso do outro.
 */
export const DIRETORIO_PRODUTO = path.join(RAIZ, 'migrations')
export const DIRETORIO_CONTROLE = path.join(RAIZ, 'migrations-controle')

export type MigracaoAplicada = { versao: string; jaEstava: boolean }

async function lerMigracoes(
  diretorio: string = DIRETORIO_PRODUTO,
): Promise<Array<{ versao: string; sql: string; sha: string }>> {
  const nomes = (await readdir(diretorio)).filter((n) => n.endsWith('.sql')).sort()
  return Promise.all(
    nomes.map(async (nome) => {
      const sql = await readFile(path.join(diretorio, nome), 'utf8')
      return { versao: nome, sql, sha: createHash('sha256').update(sql).digest('hex') }
    }),
  )
}

export async function migrar(
  url: string,
  ateVersao?: string,
  diretorio: string = DIRETORIO_PRODUTO,
): Promise<MigracaoAplicada[]> {
  const cliente = new Client({ connectionString: url })
  await cliente.connect()
  try {
    await cliente.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        versao      text        PRIMARY KEY,
        sha256      text        NOT NULL,
        aplicada_em timestamptz NOT NULL DEFAULT now()
      )
    `)

    const { rows } = await cliente.query<{ versao: string; sha256: string }>(
      'SELECT versao, sha256 FROM schema_migrations',
    )
    const aplicadas = new Map(rows.map((r) => [r.versao, r.sha256]))

    const resultado: MigracaoAplicada[] = []
    for (const { versao, sql, sha } of await lerMigracoes(diretorio)) {
      if (ateVersao !== undefined && versao > ateVersao) continue
      const anterior = aplicadas.get(versao)
      if (anterior !== undefined) {
        if (anterior !== sha) {
          throw new Error(
            `Migração ${versao} já aplicada com outro conteúdo (sha ${anterior.slice(0, 12)} ` +
              `no banco, ${sha.slice(0, 12)} no arquivo). Migração aplicada é passado: ` +
              'corrigir se faz com um arquivo NOVO.',
          )
        }
        resultado.push({ versao, jaEstava: true })
        continue
      }

      await cliente.query('BEGIN')
      try {
        await cliente.query(sql)
        await cliente.query('INSERT INTO schema_migrations (versao, sha256) VALUES ($1, $2)', [
          versao,
          sha,
        ])
        await cliente.query('COMMIT')
      } catch (erro) {
        await cliente.query('ROLLBACK')
        throw new Error(`Migração ${versao} falhou: ${(erro as Error).message}`, { cause: erro })
      }
      resultado.push({ versao, jaEstava: false })
    }
    return resultado
  } finally {
    await cliente.end()
  }
}

/**
 * Qualquer coisa que saiba consultar — `Pool`, `Client` ou o cliente da
 * transação. Existe para que `/health/db` conte pendências pelo pool de RUNTIME,
 * sem abrir conexão de dono dentro do processo que serve request.
 */
export type Consultavel = {
  query: <L extends Record<string, unknown>>(
    sql: string,
    valores?: unknown[],
  ) => Promise<{ rows: L[] }>
}

/** Quantas migrações do diretório ainda não estão no banco. Alimenta `/health/db`. */
export async function contarPendentes(
  banco: Consultavel,
  diretorio: string = DIRETORIO_PRODUTO,
): Promise<number> {
  const existe = await banco.query<{ existe: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS existe",
  )
  const todas = await lerMigracoes(diretorio)
  if (!existe.rows[0]?.existe) return todas.length
  const { rows } = await banco.query<{ versao: string }>('SELECT versao FROM schema_migrations')
  const aplicadas = new Set(rows.map((r) => r.versao))
  return todas.filter((m) => !aplicadas.has(m.versao)).length
}

export async function migracoesPendentes(
  url: string,
  diretorio: string = DIRETORIO_PRODUTO,
): Promise<number> {
  const cliente = new Client({ connectionString: url })
  await cliente.connect()
  try {
    return await contarPendentes(cliente as unknown as Consultavel, diretorio)
  } finally {
    await cliente.end()
  }
}

/**
 * `pnpm migrate` passou a ser N+1 bancos: o CONTROLE e o produto de cada
 * organização registrada.
 *
 * A ordem não é estética. O controle vem primeiro porque é ele que sabe QUAIS
 * são as organizações e onde elas moram — migrar o produto antes exigiria a
 * lista, e a lista mora no que ainda não foi migrado.
 *
 * **Cada banco conecta como o SEU dono**, com a senha vinda do ambiente pelo
 * nome que o registry aponta. Um dono só para todos os bancos seria uma
 * credencial que alcança todos os clientes — exatamente o que a trava 1 do
 * roteador existe para impedir, desfeita pela porta dos fundos da ferramenta.
 *
 * Uma organização que falha NÃO interrompe as outras: o laço registra e segue,
 * e o processo sai com código 1 no fim. Parar na primeira deixaria o operador
 * migrando um cliente por vez para descobrir quantos estão quebrados.
 */
if (process.argv[1] === import.meta.filename) {
  const { Pool } = await import('pg')
  const { destinosRegistrados, urlDoDestino } = await import('../tenancy/roteador.ts')

  console.log('controle:')
  for (const { versao, jaEstava } of await migrar(
    urlDoBanco('controle-migracao'),
    undefined,
    DIRETORIO_CONTROLE,
  )) {
    console.log(`  ${jaEstava ? '·' : '✓'} ${versao}`)
  }

  const controle = new Pool({ connectionString: urlDoBanco('controle-migracao') })
  const falhas: string[] = []
  try {
    for (const { code, destino } of await destinosRegistrados(controle)) {
      console.log(`${code}:`)
      try {
        for (const { versao, jaEstava } of await migrar(urlDoDestino(destino, 'migracao'))) {
          console.log(`  ${jaEstava ? '·' : '✓'} ${versao}`)
        }
      } catch (erro) {
        console.error(`  ✗ ${(erro as Error).message}`)
        falhas.push(code)
      }
    }
  } finally {
    await controle.end()
  }

  if (falhas.length > 0) {
    console.error(`\nFalhou em: ${falhas.join(', ')}`)
    process.exitCode = 1
  }
}
