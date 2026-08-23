/**
 * ETL de onboarding — o RBAC real do Softlux vira papel do Cabinet.
 *
 * ```
 * node scripts/etl/onboarding.ts                      # relatório + SQL no stdout
 * node scripts/etl/onboarding.ts --saida seeds.sql    # SQL num arquivo
 * node scripts/etl/onboarding.ts --aplicar            # roda no banco de dev
 * node scripts/etl/onboarding.ts --relatorio          # só o relatório, sem SQL
 * node scripts/etl/onboarding.ts --fonte <caminho>    # outra cópia de docs/legado
 * ```
 *
 * ## Por que o relatório sai no `stderr`
 *
 * Para `node scripts/etl/onboarding.ts > seeds.sql` produzir um `.sql` que roda,
 * e não um `.sql` com prosa no meio. O que interessa a uma pessoa vai para
 * `stderr`; o que interessa ao `psql` vai para `stdout`. Sem essa separação, o
 * jeito óbvio de usar o script seria o jeito de quebrá-lo.
 *
 * ## O que ele NÃO faz
 *
 * Não cria organização, empresa, colaborador nem vínculo — isso é
 * `semear-dev.ts` (dev) e `semear-producao.ts` (instalação real), e os dois já
 * existem. Este script cuida de UMA coisa: os papéis. Rodar depois de um dos
 * dois, nunca no lugar deles.
 *
 * Não atribui papel a ninguém. Quem recebe qual papel é decisão de quem faz o
 * onboarding, e o dump não a contém: `usuarios_por_grupo.csv` veio VAZIO da
 * extração. Inventar essa atribuição seria dar acesso a alguém por conta própria.
 */

import { writeFileSync } from 'node:fs'
import { acharLegado } from './fonte.ts'
import { lerRbac } from './legado.ts'
import { conferirMapa, permissoesSemFonte } from './mapa-rbac.ts'
import { colisoes, traduzir } from './papeis.ts'
import { gerarSql } from './sql.ts'

type Opcoes = {
  fonte?: string
  saida?: string
  aplicar: boolean
  soRelatorio: boolean
}

function lerArgumentos(argv: readonly string[]): Opcoes {
  const opcoes: Opcoes = { aplicar: false, soRelatorio: false }
  // `--fonte` no fim da linha, sem valor, viria como `undefined` e cairia no
  // caminho de descoberta automática — lendo outra pasta do que se pediu, em
  // silêncio. Exigir o valor é mais barato do que explicar isso depois.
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
    else if (arg === '--saida') opcoes.saida = valorDe(arg, argv[++i])
    else if (arg === '--ajuda' || arg === '-h') {
      console.error(
        [
          'node scripts/etl/onboarding.ts [opções]',
          '  --fonte <dir>   pasta docs/legado (padrão: o vizinho cabinet-erp-web)',
          '  --saida <arq>   grava o SQL num arquivo em vez do stdout',
          '  --aplicar       roda o SQL no banco de DATABASE_URL_MIGRACAO',
          '  --relatorio     só o relatório, sem gerar SQL',
        ].join('\n'),
      )
      process.exit(0)
    } else throw new Error(`Argumento desconhecido: ${arg}`)
  }
  return opcoes
}

const aviso = (texto: string) => process.stderr.write(`${texto}\n`)

export async function principal(argv: readonly string[]): Promise<number> {
  const opcoes = lerArgumentos(argv)
  const base = acharLegado(opcoes.fonte)
  const rbac = lerRbac(base)

  aviso(`fonte: ${base}`)
  aviso(
    `legado: ${rbac.grupos.length} grupos · ${rbac.opcoes.length} telas · ` +
      `${rbac.concessoes.length} concessões`,
  )

  // A conferência do mapa vem ANTES de qualquer tradução: mapa e fonte separados
  // produzem um SQL que parece certo e concede errado.
  const problemas = conferirMapa(rbac.opcoes)
  if (problemas.length > 0) {
    aviso('\nO MAPA NÃO BATE COM A FONTE — nada foi gerado:')
    for (const p of problemas) aviso(`  id ${p.id}: ${p.queixa}`)
    aviso('\nCorrija `scripts/etl/mapa-rbac.ts` contra o dump atual.')
    return 1
  }

  if (rbac.ambiguas.size > 0) {
    aviso(`\nids ambíguos no legado (sisopcoes não tem PK): ${rbac.ambiguas.size}`)
    for (const [id, opcoes] of rbac.ambiguas) {
      aviso(`  ${id} → ${opcoes.map((o) => `"${o.titulo}"`).join(' + ')}`)
    }
    aviso('  A permissão alcança as duas telas, como no legado. Ver `legado.ts`.')
  }

  const { papeis, inventario, mapaOcioso } = traduzir(rbac)

  const encontradas = colisoes(papeis)
  if (encontradas.length > 0) {
    aviso('\nCOLISÃO DE PAPEL — nada foi gerado:')
    for (const c of encontradas) aviso(`  ${c.slug} ("${c.nome}") colide com ${c.contra}`)
    return 1
  }

  aviso('\npapéis:')
  for (const p of papeis) {
    aviso(
      `  ${p.nome.padEnd(16)} ${p.slug.padEnd(24)} ${p.telasComEscrita
        .toString()
        .padStart(3)} tela(s) → ${p.permissoes.length} permissão(ões)`,
    )
    for (const permissao of p.permissoes) {
      const telas = [...new Set(p.origem.get(permissao) ?? [])].sort()
      aviso(`      ${permissao.padEnd(26)} ← ${telas.join(', ')}`)
    }
  }

  const semFonte = permissoesSemFonte()
  if (semFonte.length > 0) {
    aviso(`\npermissões do Cabinet que NENHUMA tela do legado alcança: ${semFonte.length}`)
    for (const p of semFonte) aviso(`  ${p}`)
  }

  if (mapaOcioso.length > 0) {
    aviso(`\nlinhas do mapa que nenhum grupo escreve: ${mapaOcioso.join(', ')}`)
  }

  aviso(`\ntelas do legado com escrita e SEM destino no Cabinet: ${inventario.length}`)
  aviso('  (o inventário do que falta — cada linha é uma tela que a operação usa)')
  for (const o of inventario) aviso(`  ${o.caminho}`)

  if (opcoes.soRelatorio) return 0

  const sql = gerarSql(papeis, {
    fonte: base,
    telasSemDestino: inventario.length,
    idsAmbiguos: rbac.ambiguas.size,
  })

  if (opcoes.aplicar) {
    // O import é dinâmico porque `pg` só é necessário neste caminho: gerar SQL e
    // ler o relatório não devem exigir banco nenhum, e é isso que permite o
    // autoteste rodar sem Docker.
    const { Pool } = await import('pg')
    const { urlDoBanco } = await import('../../src/core/db/ambiente.ts')
    // Dono do schema, como os dois semeadores. `org_roles` é global e não tem RLS,
    // então o runtime também alcançaria — mas semeadura é operação de instalação,
    // e misturar os dois papéis de conexão por conveniência é como a URL errada
    // acaba servindo request.
    const pool = new Pool({ connectionString: urlDoBanco('migracao') })
    try {
      await pool.query(sql)
      aviso('\naplicado.')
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
  process.argv[1]?.endsWith('onboarding.ts') === true

if (executando) {
  principal(process.argv.slice(2))
    .then((codigo) => process.exit(codigo))
    .catch((erro: unknown) => {
      aviso(`\n${erro instanceof Error ? erro.message : String(erro)}`)
      process.exit(1)
    })
}
