/**
 * O PASSO DE SUPERUSUÁRIO, ENTREGUE ONDE NÃO EXISTE `initdb`.
 *
 * `scripts/preparar-banco.sql` continua sendo A FONTE — o que este arquivo faz é
 * entregá-lo. No `docker-compose.yml` de desenvolvimento ele entra montado em
 * `/docker-entrypoint-initdb.d` e roda uma vez, na criação do volume. **Service
 * container do GitHub Actions não monta volume**: o Postgres do CI sobe sem papel
 * `cabinet_owner` e sem `unaccent`, e a `0004_parceiros.sql` FALHA ALTO na criação
 * de `sem_acento()` — que é o comportamento certo, e é exatamente por isso que o
 * CI não pode simplesmente pular este passo.
 *
 * O mesmo `.sql` já era lido e aplicado por `tests/apoio/banco.ts` e por
 * `scripts/conferir-schema.ts`, cada um com a sua cópia de sete linhas. Agora os
 * dois chamam daqui: o passo mais sensível do repositório não é lugar para três
 * implementações que podem divergir uma de cada vez.
 *
 * ## A url vem de `ambiente.ts`, e por uma função que não é `urlDoBanco()`
 *
 * A primeira versão deste arquivo lia a variável de ambiente aqui, e
 * `tests/arquitetura.test.ts` reprovou na hora: a leitura de url de banco mora em
 * `ambiente.ts`, um lugar só. A guarda está certa, e o conserto conserva as duas
 * coisas — `urlDeSuperusuario()` é função separada, fora de `PapelDeConexao`, de
 * modo que nada consiga pedir conexão de superusuário pelo mesmo caminho por onde
 * se pede a de runtime. O raciocínio inteiro está lá.
 *
 * ## Recusa produção, e a recusa não é zelo
 *
 * O `.sql` cria `cabinet_owner` com senha de DESENVOLVIMENTO, escrita em texto no
 * arquivo versionado. O equivalente de produção é `deploy/preparar-banco.sh`, que
 * toma a senha do ambiente. Rodar este aqui contra produção plantaria uma
 * credencial pública no dono do schema.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from 'pg'
import { urlDeSuperusuario } from './ambiente.ts'

/** O `.sql` é a fonte; este é o único caminho até ele fora de `tests/`. */
export const BOOTSTRAP = path.resolve(import.meta.dirname, '../../../scripts/preparar-banco.sql')

/**
 * Aplica o bootstrap com a conexão de SUPERUSUÁRIO recebida.
 *
 * Idempotente porque o `.sql` é: o papel nasce dentro de um `IF NOT EXISTS` e a
 * extensão usa `CREATE EXTENSION IF NOT EXISTS`. Rodar duas vezes é passar duas
 * vezes pelo mesmo `no-op`.
 */
export async function prepararBanco(urlSuperusuario: string): Promise<void> {
  const sql = await readFile(BOOTSTRAP, 'utf8')
  const cliente = new Client({ connectionString: urlSuperusuario })
  await cliente.connect()
  try {
    await cliente.query(sql)
  } finally {
    await cliente.end()
  }
}

// CLI: `pnpm db:prepare` — o primeiro dos quatro passos de `pnpm setup:ci`.
if (process.argv[1] === import.meta.filename) {
  if (process.env.NODE_ENV === 'production') {
    console.error(
      'preparar-banco não roda com NODE_ENV=production: a senha do dono está em ' +
        'texto no .sql. O equivalente de produção é deploy/preparar-banco.sh.',
    )
    process.exit(2)
  }
  await prepararBanco(urlDeSuperusuario())
  console.log('✓ papel cabinet_owner e extensão unaccent conferidos')
}
