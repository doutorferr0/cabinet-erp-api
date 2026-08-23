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

const DIRETORIO = path.resolve(import.meta.dirname, '../../../migrations')

export type MigracaoAplicada = { versao: string; jaEstava: boolean }

async function lerMigracoes(): Promise<Array<{ versao: string; sql: string; sha: string }>> {
  const nomes = (await readdir(DIRETORIO)).filter((n) => n.endsWith('.sql')).sort()
  return Promise.all(
    nomes.map(async (nome) => {
      const sql = await readFile(path.join(DIRETORIO, nome), 'utf8')
      return { versao: nome, sql, sha: createHash('sha256').update(sql).digest('hex') }
    }),
  )
}

export async function migrar(url: string, ateVersao?: string): Promise<MigracaoAplicada[]> {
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
    for (const { versao, sql, sha } of await lerMigracoes()) {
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
export async function contarPendentes(banco: Consultavel): Promise<number> {
  const existe = await banco.query<{ existe: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS existe",
  )
  const todas = await lerMigracoes()
  if (!existe.rows[0]?.existe) return todas.length
  const { rows } = await banco.query<{ versao: string }>('SELECT versao FROM schema_migrations')
  const aplicadas = new Set(rows.map((r) => r.versao))
  return todas.filter((m) => !aplicadas.has(m.versao)).length
}

export async function migracoesPendentes(url: string): Promise<number> {
  const cliente = new Client({ connectionString: url })
  await cliente.connect()
  try {
    return await contarPendentes(cliente as unknown as Consultavel)
  } finally {
    await cliente.end()
  }
}

if (process.argv[1] === import.meta.filename) {
  const aplicadas = await migrar(urlDoBanco('migracao'))
  for (const { versao, jaEstava } of aplicadas) {
    console.log(`${jaEstava ? '·' : '✓'} ${versao}`)
  }
}
