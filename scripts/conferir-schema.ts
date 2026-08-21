/**
 * A guarda de DRIFT: o schema tipado tem de ser a foto do banco que as migrações
 * produzem — não de um banco que existiu um dia.
 *
 * É a mesma ideia do sha do contrato (`scripts/sync-contract.mjs`): lá a cópia
 * local é conferida contra a fonte, aqui o arquivo gerado é conferido contra o
 * que `migrations/` de fato constrói. E, como lá, o valor está em ser o CI que
 * cobra — não uma convenção de que "alguém roda o pull".
 *
 * POR QUE UM POSTGRES LIMPO, E NÃO O BANCO DE DEV: o banco de dev carrega o que
 * as sessões anteriores deixaram — uma coluna criada à mão para testar, uma
 * migração aplicada de uma branch que nunca mergeou. Puxar dele mediria a
 * máquina, não o repositório. Aqui o container nasce vazio, recebe
 * `scripts/preparar-banco.sql` (superusuário: papel dono, extensão `unaccent`) e
 * SÓ as migrações versionadas. O que sair daí é o schema que a `main` promete.
 *
 * Dois modos de ficar vermelho, e os dois são defeito de verdade:
 *
 *   1. migração nova entrou e o `pnpm db:pull` não foi rodado → o tipo descreve
 *      um banco que não existe mais;
 *   2. alguém editou `schema.gerado.ts` à mão → o tipo descreve um banco que
 *      nunca existiu. Este é o pior, porque compila.
 *
 * E não é hipótese: MEDIDO em 2026-08-21, o pull do banco de dev desta máquina e
 * o do container recém-migrado — MESMAS 23 migrações — saíram com a ordem das FKs
 * de `partners` e a das políticas de `projects`/`quotes` trocadas. Mesmo
 * conteúdo, ordem diferente. Por isso `pnpm db:pull` sobe o próprio container em
 * vez de apontar para o dev: guarda cujo resultado depende da máquina de quem
 * rodou o comando não é guarda. Contra containers limpos a saída é estável —
 * conferido em três rodadas seguidas.
 *
 * `pnpm db:pull` regenera · `pnpm check:schema` confere. Os dois sobem container,
 * então os dois precisam de Docker, como o resto da bateria.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import { Client } from 'pg'
import { migrar } from '../src/core/db/migrar.ts'
import { conferirOuEscrever, DESTINO } from '../src/core/db/puxar-schema.ts'

const IMAGEM = 'postgres:17-alpine'
const SENHA_DONO = 'cabinet_owner'

const RAIZ = path.resolve(import.meta.dirname, '..')
const RELATIVO = path.relative(RAIZ, DESTINO)

const container = await new PostgreSqlContainer(IMAGEM).start()
try {
  const bootstrap = await readFile(path.join(RAIZ, 'scripts/preparar-banco.sql'), 'utf8')
  const superusuario = new Client({ connectionString: container.getConnectionUri() })
  await superusuario.connect()
  try {
    await superusuario.query(bootstrap)
  } finally {
    await superusuario.end()
  }

  const urlDono =
    `postgres://cabinet_owner:${SENHA_DONO}@${container.getHost()}:` +
    `${container.getMappedPort(5432)}/${container.getDatabase()}`
  const aplicadas = await migrar(urlDono)
  console.log(`· ${aplicadas.length} migrações aplicadas num Postgres limpo`)

  const conferir = !process.argv.includes('--write')
  const { mudou, gerado, commitado } = await conferirOuEscrever(urlDono, conferir)
  if (!mudou) {
    console.log(`✓ ${RELATIVO} é a foto do banco migrado`)
  } else if (!conferir) {
    console.log(`✓ ${RELATIVO} regerado a partir do banco limpo`)
  } else {
    console.error(
      [
        `✗ ${RELATIVO} não bate com o que as migrações constroem.`,
        `  commitado: ${commitado === null ? '(arquivo ausente)' : `${linhas(commitado)} linhas`}`,
        `  migrações: ${linhas(gerado)} linhas`,
        '',
        primeiraDiferenca(commitado, gerado),
        '',
        '  Migração nova? Rode `pnpm db:pull` e commite o arquivo no MESMO PR',
        '  da migração — ele sobe o próprio Postgres limpo, não precisa do dev.',
        '  Sem migração nova no diff, alguém editou o arquivo gerado à mão —',
        '  e aí o tipo mente sobre o banco, que é o modo silencioso de errar isto.',
      ].join('\n'),
    )
    process.exitCode = 1
  }
} finally {
  await container.stop()
}

function linhas(texto: string): number {
  return texto.split('\n').length
}

/** A primeira linha que difere, com o número — diff inteiro de 1500 linhas não ajuda ninguém. */
function primeiraDiferenca(commitado: string | null, gerado: string): string {
  if (commitado === null) return '  (não há arquivo commitado para comparar)'
  const a = commitado.split('\n')
  const b = gerado.split('\n')
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return [
        `  primeira divergência na linha ${i + 1}:`,
        `    commitado: ${a[i] ?? '(fim do arquivo)'}`,
        `    migrações: ${b[i] ?? '(fim do arquivo)'}`,
      ].join('\n')
    }
  }
  return '  (arquivos do mesmo tamanho e sem linha divergente — diferença de fim de arquivo)'
}
