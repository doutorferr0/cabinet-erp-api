/**
 * FASE 3 — a CLI dos preços. Lê `custo.csv` e `indice_preco.csv`, relata, gera o
 * SQL e (com `--aplicar`) o roda e CONFERE o que entrou.
 *
 * ```
 * node scripts/etl/precos.ts --empresa VERTZ --relatorio
 * node scripts/etl/precos.ts --empresa VERTZ > precos.sql
 * node scripts/etl/precos.ts --empresa VERTZ --aplicar
 * ```
 *
 * ## A conferência é metade do valor, e o motivo é o `WHERE count(*) = 1`
 *
 * A carga não cria fornecedor: o `INSERT` de um perfil cujo fornecedor não está
 * no banco grava ZERO linhas, sem erro. Isso é desenho (ver `sql-precos.ts`), mas
 * um desenho que, sem conferência, entrega um "aplicado" verde tendo escrito
 * nada. Então depois do `COMMIT` o script conta o que existe e nomeia o que
 * faltou, separando os dois motivos que produzem o mesmo zero: fornecedor
 * AUSENTE e código AMBÍGUO (mais de um parceiro com aquele `partner_tenant.code`
 * marcado como fornecedor).
 *
 * ## `--empresa` é obrigatório e não tem padrão
 *
 * Mesma razão da fase 2: carregar preço na empresa errada não dá erro, dá dado. E
 * como a empresa entra num `set_config` dentro do arquivo gerado, o SQL que sair
 * daqui carrega a escolha junto — não há como rodá-lo "na outra empresa" por
 * engano.
 */

import { writeFileSync } from 'node:fs'
import { acharLegado } from './fonte.ts'
import { lerPrecosDoLegado } from './legado-precos.ts'
import type { PrecosTraduzidos } from './mapa-precos.ts'
import { CAMPOS_DO_PERFIL, traduzirPrecos } from './mapa-precos.ts'
import { codigoDoFornecedor, gerarSqlDePrecos } from './sql-precos.ts'

type Opcoes = {
  fonte?: string
  empresa?: string
  saida?: string
  aplicar: boolean
  soRelatorio: boolean
  /** O que precede o `for_codigo` em `partner_tenant.code`. Vazio = o número cru. */
  prefixo: string
  amostra: number
}

function lerArgumentos(argv: readonly string[]): Opcoes {
  const opcoes: Opcoes = { aplicar: false, soRelatorio: false, prefixo: '', amostra: 20 }
  const valorDe = (bandeira: string, valor: string | undefined): string => {
    if (valor === undefined || valor.startsWith('--')) {
      throw new Error(`${bandeira} precisa de um valor.`)
    }
    return valor
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--aplicar') opcoes.aplicar = true
    else if (arg === '--relatorio') opcoes.soRelatorio = true
    else if (arg === '--fonte') opcoes.fonte = valorDe(arg, argv[++i])
    else if (arg === '--empresa') opcoes.empresa = valorDe(arg, argv[++i])
    else if (arg === '--saida') opcoes.saida = valorDe(arg, argv[++i])
    else if (arg === '--prefixo-fornecedor') opcoes.prefixo = valorDe(arg, argv[++i])
    else if (arg === '--amostra') opcoes.amostra = Number(valorDe(arg, argv[++i]))
    else if (arg === '--ajuda' || arg === '-h') {
      console.error(
        [
          'node scripts/etl/precos.ts --empresa <code> [opções]',
          '  --empresa <code>            `tenants.code` que recebe os preços (obrigatório)',
          '  --fonte <dir>               onde estão os CSVs (ou CABINET_LEGADO_DIR)',
          '  --prefixo-fornecedor <p>    `partner_tenant.code` = <p><for_codigo>. Padrão: sem prefixo',
          '  --saida <arq>               grava o SQL num arquivo em vez do stdout',
          '  --aplicar                   roda no banco de DATABASE_URL_MIGRACAO e confere',
          '  --relatorio                 só o relatório, sem gerar SQL',
          '  --amostra <n>               exemplos por lista longa (padrão 20)',
        ].join('\n'),
      )
      process.exit(0)
    } else throw new Error(`Argumento desconhecido: ${arg}`)
  }
  if (!Number.isFinite(opcoes.amostra) || opcoes.amostra < 0) {
    throw new Error('--amostra precisa de um número não negativo.')
  }
  return opcoes
}

const aviso = (texto: string) => process.stderr.write(`${texto}\n`)

function amostrar<T>(itens: readonly T[], n: number, escrever: (item: T) => string): void {
  for (const item of itens.slice(0, n)) aviso(`    ${escrever(item)}`)
  if (itens.length > n) aviso(`    … e mais ${itens.length - n}`)
}

function relatar(
  t: PrecosTraduzidos,
  naFonte: { perfis: number; indices: number },
  amostra: number,
): void {
  aviso(
    `\nperfis: ${naFonte.perfis} na fonte · ${t.perfis.length} traduzido(s)` +
      `\níndices: ${naFonte.indices} na fonte · ${t.indices.length} traduzido(s)`,
  )

  if (t.fornecedoresComVariosIndices.length > 0) {
    const perdidos = t.fornecedoresComVariosIndices.reduce((a, f) => a + f.tabelas.length, 0)
    aviso(
      `\n${t.fornecedoresComVariosIndices.length} fornecedor(es) têm MAIS DE UM índice no legado ` +
        `(${perdidos} índices). Nenhum deles recebe índice — o contrato aceita um por fornecedor,`,
    )
    aviso('  e escolher qual vale mudaria o preço de todo item deles. A decisão é de modelo:')
    amostrar(
      t.fornecedoresComVariosIndices,
      amostra,
      (f) => `for_codigo ${f.fornecedor}: ${f.tabelas.join(' · ')}`,
    )
  }

  const outras = t.recusas.filter((r) => !r.motivo.startsWith('o fornecedor tem'))
  if (outras.length > 0) {
    aviso(`\n${outras.length} linha(s) recusada(s) por outros motivos:`)
    amostrar(outras, amostra, (r) => `${r.referencia} (${r.descricao || 'sem nome'}): ${r.motivo}`)
  }

  if (t.colunasSemDestino.length > 0) {
    aviso(
      `\n${t.colunasSemDestino.length} coluna(s) de \`Custo\` sem destino no Cabinet — o ICMS de ` +
        'saída e o que depende dele (issue #113):',
    )
    amostrar(t.colunasSemDestino, amostra, (c) => c)
  }
  aviso(`\n${CAMPOS_DO_PERFIL.size} coluna(s) traduzida(s), todas nomeadas pelo contrato.`)
}

/**
 * Depois do `COMMIT`: quantos existem, e quem não entrou.
 *
 * A consulta roda com o GUC da empresa posto por ela mesma — as duas tabelas têm
 * `FORCE RLS`, então sem isso o dono do schema contaria zero e a conferência
 * acusaria uma perda que não houve.
 */
async function conferirDepois(
  pool: import('pg').Pool,
  empresa: string,
  prefixo: string,
  t: PrecosTraduzidos,
  amostra: number,
): Promise<void> {
  const conexao = await pool.connect()
  try {
    await conexao.query('BEGIN')
    const { rows: alvo } = await conexao.query<{ id: string }>(
      'SELECT id FROM tenants WHERE code = $1',
      [empresa],
    )
    const id = alvo[0]?.id
    if (id === undefined)
      throw new Error(`Empresa ${empresa} sumiu entre o COMMIT e a conferência.`)
    await conexao.query("SELECT set_config('app.current_tenant', $1, true)", [id])

    const { rows: contagem } = await conexao.query<{ perfis: string; indices: string }>(
      `SELECT (SELECT count(*) FROM cost_profiles) AS perfis,
              (SELECT count(*) FROM price_indexes) AS indices`,
    )
    aviso(
      `\nno banco: ${contagem[0]?.perfis ?? '?'} perfil(is) e ${contagem[0]?.indices ?? '?'} índice(s) na empresa ${empresa}.`,
    )

    // Um `SELECT` por fornecedor seria N consultas; o `unnest` faz uma só e ainda
    // devolve o código que NÃO casou, que é o que interessa.
    const codigos = [...new Set(t.perfis.map((p) => codigoDoFornecedor(prefixo, p.fornecedor)))]
    const { rows } = await conexao.query<{ code: string; quantos: string }>(
      `SELECT c.code, count(pt.partner_id) AS quantos
         FROM unnest($1::text[]) AS c(code)
         LEFT JOIN partner_tenant pt ON pt.tenant_id = $2 AND pt.code = c.code
         LEFT JOIN partners p ON p.id = pt.partner_id AND p.is_supplier
        GROUP BY c.code`,
      [codigos, id],
    )
    const ausentes = rows.filter((r) => Number(r.quantos) === 0).map((r) => r.code)
    const ambiguos = rows
      .filter((r) => Number(r.quantos) > 1)
      .map((r) => `${r.code} (${r.quantos})`)

    if (ausentes.length > 0) {
      aviso(
        `\n${ausentes.length} de ${codigos.length} fornecedor(es) NÃO estão no banco — os perfis ` +
          'deles gravaram zero linhas, sem erro:',
      )
      amostrar(ausentes, amostra, (c) => `partner_tenant.code = ${c}`)
      aviso('  O cadastro de `Fornecedores` do Softlux não está em `config/`. Carregue-o primeiro,')
      aviso('  ou aponte o `--prefixo-fornecedor` para a convenção que a sua carga usou.')
    }
    if (ambiguos.length > 0) {
      aviso(
        `\n${ambiguos.length} código(s) casam com MAIS DE UM fornecedor — nada foi gravado neles:`,
      )
      amostrar(ambiguos, amostra, (c) => c)
    }
  } finally {
    await conexao.query('ROLLBACK')
    conexao.release()
  }
}

export async function principal(argv: readonly string[]): Promise<number> {
  const opcoes = lerArgumentos(argv)
  if (!opcoes.empresa) {
    throw new Error(
      '--empresa é obrigatório: é o `tenants.code` que recebe os preços. Carregar a cascata de ' +
        'custo na empresa errada não dá erro, dá preço errado na tela.',
    )
  }

  const base = acharLegado(opcoes.fonte)
  const dump = lerPrecosDoLegado(base)
  aviso(`fonte: ${base}`)
  aviso(`empresa: ${opcoes.empresa}`)
  aviso(
    `fornecedor procurado como \`${opcoes.prefixo}<for_codigo>\`` +
      (opcoes.prefixo === '' ? ' (sem prefixo — o número cru do legado)' : ''),
  )

  const traduzidos = traduzirPrecos(dump)
  relatar(traduzidos, { perfis: dump.perfis.length, indices: dump.indices.length }, opcoes.amostra)

  if (opcoes.soRelatorio) return 0
  if (traduzidos.perfis.length === 0) {
    aviso('\nNenhum perfil traduzível — nada a gerar.')
    return 1
  }

  const sql = gerarSqlDePrecos(traduzidos.perfis, traduzidos.indices, {
    empresa: opcoes.empresa,
    fonte: base,
    prefixo: opcoes.prefixo,
    perfisNaFonte: dump.perfis.length,
    indicesNaFonte: dump.indices.length,
    perfis: traduzidos.perfis.length,
    indices: traduzidos.indices.length,
    recusas: traduzidos.recusas.length,
    fornecedoresAmbiguos: traduzidos.fornecedoresComVariosIndices.length,
  })

  if (opcoes.aplicar) {
    // Import dinâmico como nas fases 1 e 2: gerar SQL e ler relatório não devem
    // exigir banco nenhum.
    const { Pool } = await import('pg')
    const { urlDoBanco } = await import('../../src/core/db/ambiente.ts')
    const pool = new Pool({ connectionString: urlDoBanco('migracao') })
    try {
      await pool.query(sql)
      aviso(
        `\naplicado: ${traduzidos.perfis.length} perfil(is) e ${traduzidos.indices.length} ` +
          `índice(s) oferecidos à empresa ${opcoes.empresa}.`,
      )
      await conferirDepois(pool, opcoes.empresa, opcoes.prefixo, traduzidos, opcoes.amostra)
    } finally {
      await pool.end()
    }
    return 0
  }

  if (opcoes.saida) {
    writeFileSync(opcoes.saida, sql, 'utf8')
    aviso(`\nSQL em ${opcoes.saida}`)
    return 0
  }

  process.stdout.write(sql)
  return 0
}

// `import.meta.main` é Node 24; o `pnpm` da máquina do dev roda 22, onde ele é
// `undefined` — daí a comparação com `argv[1]` como segunda porta.
const executando =
  (import.meta as { main?: boolean }).main === true ||
  process.argv[1]?.endsWith('precos.ts') === true

if (executando) {
  principal(process.argv.slice(2))
    .then((codigo) => process.exit(codigo))
    .catch((erro: unknown) => {
      aviso(`\n${erro instanceof Error ? erro.message : String(erro)}`)
      process.exit(1)
    })
}
