/**
 * ETL de PREÇO — a negociação real da Vertz vira perfil de custo e índice.
 *
 * ```
 * node scripts/etl/precos.ts --relatorio                     # o que seria feito
 * node scripts/etl/precos.ts --empresa VERTZ > precos.sql    # o SQL (relatório no stderr)
 * node scripts/etl/precos.ts --empresa VERTZ --aplicar       # roda em DATABASE_URL_MIGRACAO
 * node scripts/etl/autoteste-precos.ts                       # a bateria — sem banco, sem Docker
 * ```
 *
 * Irmão de `onboarding.ts` e não de `negocio.ts`: a fonte é CONFIGURAÇÃO
 * versionada (`docs/legado/config/custo.csv` e `indice_preco.csv`), não dump de
 * negócio. Não há `--dump`, não há dado pessoal, e `--relatorio` roda sem
 * argumento nenhum — o que ele lê já está no disco de quem clonou os dois
 * repositórios.
 *
 * `--empresa` só é exigido para GERAR SQL, e aí é obrigatório sem padrão: a
 * negociação é por empresa (`cost_profiles.tenant_id`), e carregar a cascata de
 * descontos da loja errada não dá erro, dá preço.
 *
 * ## O relatório sai no `stderr`
 *
 * Para `node scripts/etl/precos.ts --empresa VERTZ > precos.sql` produzir um
 * `.sql` que roda, e não um `.sql` com prosa no meio.
 *
 * ## O que ele NÃO faz
 *
 * - **Não cadastra fornecedor.** `for_codigo` é procurado em `partner_tenant.code`;
 *   o que não estiver lá não entra e sai NOMEADO na conferência. O cadastro de
 *   fornecedor é outro trilho (868 linhas, dump de negócio).
 * - **Não carrega preço de tabela.** `variant_table_prices` depende de
 *   `Preco_Produto` (169.764 linhas) e de produto/variante importados — nada disso
 *   existe ainda.
 * - **Não repreça.** `product_tenant.price_cents` continua sendo o preço GUARDADO,
 *   e repreçar é ação explícita (decisão 2 da `0082`).
 * - **Não desfaz.** Aditivo em todos os sentidos.
 */

import { writeFileSync } from 'node:fs'
import { conferirContraOLegado } from './conferencia-precos.ts'
import { acharLegado } from './fonte.ts'
import { conferirFonte, lerPrecos } from './legado-precos.ts'
import { type RelatorioDePrecos, traduzirPrecos } from './mapa-precos.ts'
import { gerarSqlDePrecos } from './sql-precos.ts'

type Opcoes = {
  fonte?: string
  empresa?: string
  saida?: string
  aplicar: boolean
  soRelatorio: boolean
  amostra: number
}

function lerArgumentos(argv: readonly string[]): Opcoes {
  const opcoes: Opcoes = { aplicar: false, soRelatorio: false, amostra: 20 }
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
    else if (arg === '--amostra') opcoes.amostra = Number(valorDe(arg, argv[++i]))
    else if (arg === '--ajuda' || arg === '-h') {
      console.error(
        [
          'node scripts/etl/precos.ts [--empresa <code>] [opções]',
          '  --empresa <code> `tenants.code` que recebe a negociação (exigido fora do --relatorio)',
          '  --fonte <dir>    o `docs/legado` do front (ou CABINET_LEGADO_DIR)',
          '  --saida <arq>    grava o SQL num arquivo em vez do stdout',
          '  --aplicar        roda o SQL no banco de DATABASE_URL_MIGRACAO',
          '  --relatorio      só o relatório e a conferência, sem gerar SQL',
          '  --amostra <n>    exemplos por lista longa (padrão 20)',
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

/** Lista longa vira as `n` primeiras mais a contagem do que ficou fora. */
function amostrar<T>(itens: readonly T[], n: number, escrever: (item: T) => string): void {
  for (const item of itens.slice(0, n)) aviso(`    ${escrever(item)}`)
  if (itens.length > n) aviso(`    … e mais ${itens.length - n}`)
}

/** `25600` → `2,5600`. A escala existe para ser lida, e no relatório ela é lida. */
const emQuatroCasas = (v: number): string =>
  `${Math.trunc(v / 10_000)},${String(Math.abs(v % 10_000)).padStart(4, '0')}`

/** `15413` → `154,13`. */
const emReais = (v: number): string =>
  `${Math.trunc(v / 100)},${String(Math.abs(v % 100)).padStart(2, '0')}`

function relatar(r: RelatorioDePrecos, amostra: number): void {
  aviso(
    `\nperfis: ${r.perfisLidos} lido(s) · ${r.perfis.length} importável(is)` +
      `\níndices: ${r.indicesLidos} lido(s) · ${r.indices.length} importável(is)`,
  )

  if (r.rejeitadas.length > 0) {
    aviso('\nlinhas REJEITADAS (não entram; nada delas entra pela metade):')
    amostrar(r.rejeitadas, amostra, (x) => `${x.arquivo} linha ${x.linha}, ${x.chave}: ${x.motivo}`)
  }

  if (r.ambiguos.length > 0) {
    aviso(
      `\nO QUE MAIS TIRA ÍNDICE DA CARGA — ${r.indicesForaPorAmbiguidade} de ${r.indicesLidos}:` +
        `\n  ${r.ambiguos.length} fornecedor(es) têm mais de um índice no legado, e` +
        '\n  `price_indexes` guarda UM por fornecedor (`uq_price_indexes_supplier`).' +
        '\n  Escolher uma das linhas seria inventar preço, então nenhuma entra.' +
        '\n  Efeito no banco: a variante daquele fornecedor sai com preço calculado' +
        '\n  NULO, não com o índice de outra linha de produto.',
    )
    amostrar(
      r.ambiguos,
      amostra,
      (x) =>
        `fornecedor ${x.fornecedor}: ${x.linhas
          .map(
            (l) =>
              `${l.descricao || '(sem nome)'}=${emQuatroCasas(l.valor)}${l.ativo ? '' : ' (inativo)'}`,
          )
          .join(' · ')}`,
    )
  }

  aviso(
    `\nfornecedores distintos nos perfis: ${r.fornecedores.length}` +
      `\n  ${r.fornecedoresSemIndice} sem índice nenhum · ${r.perfisSemIndice} perfil(is) que nenhum índice referencia`,
  )
  if (r.perfisSemNome > 0) {
    aviso(
      `  ${r.perfisSemNome} perfil(is) com \`Cus_Nome\` VAZIO — cabe na chave, mas ninguém o acha pela tela`,
    )
  }

  aviso('\nramo fiscal dos perfis (`Cus_TributacaoICMS`):')
  for (const [ramo, quantos] of [...r.ramosDeIcms].sort((a, b) => b[1] - a[1])) {
    aviso(`  ${ramo}: ${quantos}`)
  }
  aviso(
    '  Os que ramificam ICMS têm custo que a conta deste repo NÃO reproduz —\n' +
      '  são os sete caminhos que dependem da decisão do contador (api#114, pergunta 5).',
  )

  if (r.colunasSemDestino.length > 0) {
    aviso(
      `\ncolunas do legado SEM destino no Cabinet: ${r.colunasSemDestino.length}` +
        '\n  (é o inventário do que falta construir, não sobra de exportação)',
    )
    amostrar(r.colunasSemDestino, amostra, (x) => `${x.arquivo}: ${x.coluna}`)
  }
}

/**
 * A conferência de ouro, impressa.
 *
 * Ela vem DEPOIS do relatório e antes de qualquer SQL porque é o que autoriza o
 * resto: se o mapa de colunas estiver errado, o custo que o legado gravou não sai
 * daqui, e nenhuma contagem de linhas importadas significa nada.
 */
function relatarConferencia(c: ReturnType<typeof conferirContraOLegado>, amostra: number): void {
  aviso(
    '\n--- CONFERÊNCIA CONTRA O LEGADO ---' +
      '\n`indice_preco.csv` guarda a ENTRADA e a SAÍDA da mesma conta. Isto compara a' +
      '\nsaída do Softlux com a de `src/modules/precos/`, com o mapa deste ETL no meio.',
  )
  aviso(
    '\nVENDA — a proc do legado tem DOIS ramos, e os dois são medidos:' +
      `\n  ramo do LÍQUIDO (o que \`precoDeVenda\` implementa hoje, e que a proc só usa` +
      `\n  quando \`Cus_cambio > 0\` — vazio nos 385 perfis):` +
      `\n    ${c.vendaPorLiquido} de ${c.vendaComparaveis} exatos · +${c.vendaPorLiquidoAteUmCentavo} a um centavo` +
      '\n  ramo da TABELA (`round(Pre_Tabela × Ipr_Indice)`, o `else` da proc):' +
      `\n    ${c.vendaPorTabela} de ${c.vendaComparaveis} exatos · +${c.vendaPorTabelaAteUmCentavo} a um centavo`,
  )
  aviso(
    `\n  as ${c.vendaComCascata} linhas em que os dois ramos DIFEREM — as únicas que decidem,` +
      '\n  porque sem cascata nem crédito o líquido É a tabela e os dois empatam:' +
      `\n    ramo do líquido acerta ${c.vendaComCascataPorLiquido} · ramo da tabela acerta ${c.vendaComCascataPorTabela}`,
  )
  if (c.vendaDivergente.length > 0) {
    aviso('\n  o que o ramo implementado hoje devolveria nessas linhas:')
    amostrar(
      c.vendaDivergente,
      amostra,
      (d) =>
        `${d.fornecedor}/${d.descricao}: legado ${emReais(d.esperado)} · daqui ${emReais(d.obtido)}`,
    )
  }
  aviso(
    `\nCUSTO/LUCRO/MARGEM — só os ${c.ouro} perfis que NÃO ramificam ICMS:` +
      `\n  custo  ao centavo: ${c.custoAoCentavo} de ${c.ouro}` +
      `\n  lucro  ao centavo: ${c.lucroAoCentavo} de ${c.ouro}` +
      `\n  margem exata:      ${c.margemExata} de ${c.ouro}` +
      `\n  margem aceitando o arredondamento a 2 casas do legado: ${c.margemA2Casas} de ${c.ouro}`,
  )
  if (c.margemArredondadaPeloLegado.length > 0) {
    aviso(
      '\n  as linhas em que o legado gravou a margem com DUAS casas (custo e lucro em\n' +
        '  reais batem ao centavo nas mesmas linhas — é precisão de gravação, não conta):',
    )
    amostrar(
      c.margemArredondadaPeloLegado,
      amostra,
      (d) =>
        `${d.fornecedor}/${d.descricao}: legado ${emQuatroCasas(d.esperado)}% · daqui ${emQuatroCasas(d.obtido)}%`,
    )
  }
  if (c.divergencias.length > 0) {
    aviso(`\n  DIVERGÊNCIAS de verdade — ${c.divergencias.length}:`)
    amostrar(
      c.divergencias,
      amostra,
      (d) => `${d.fornecedor}/${d.descricao} ${d.campo}: legado ${d.esperado} · daqui ${d.obtido}`,
    )
  }
  aviso(
    `\nfora do escopo: ${c.comRamoDeIcms} índice(s) cujo perfil ramifica ICMS` +
      `\n  (${c.comRamoQueBatem} batem assim mesmo — são os que têm o ramo declarado e alíquota zero)`,
  )
}

/**
 * O que ficou no banco depois do `--aplicar`.
 *
 * A consulta roda na MESMA conexão que declarou a empresa, e não pelo pool:
 * `app.current_tenant` é de sessão, e as três tabelas têm FORCE RLS — noutra
 * conexão a leitura voltaria vazia e a conferência acusaria que nada entrou.
 */
async function conferirDepois(
  pool: import('pg').Pool,
  empresa: string,
  relatorio: RelatorioDePrecos,
): Promise<void> {
  const conexao = await pool.connect()
  try {
    const { rows: empresas } = await conexao.query<{ id: string }>(
      'SELECT id FROM tenants WHERE code = $1',
      [empresa],
    )
    const alvo = empresas[0]?.id
    if (!alvo) return
    await conexao.query('SELECT set_config($1, $2, false)', ['app.current_tenant', alvo])

    const { rows: achados } = await conexao.query<{ code: string }>(
      `SELECT DISTINCT pt.code
       FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id AND p.is_supplier
       WHERE pt.tenant_id = $1 AND pt.code = ANY($2::text[])`,
      [alvo, relatorio.fornecedores],
    )
    const resolvidos = new Set(achados.map((a) => a.code))
    const faltando = relatorio.fornecedores.filter((f) => !resolvidos.has(f))

    const { rows: contagem } = await conexao.query<{ perfis: string; indices: string }>(
      `SELECT
         (SELECT count(*) FROM cost_profiles WHERE tenant_id = $1) AS perfis,
         (SELECT count(*) FROM price_indexes WHERE tenant_id = $1) AS indices`,
      [alvo],
    )
    const perfis = Number(contagem[0]?.perfis ?? 0)
    const indices = Number(contagem[0]?.indices ?? 0)
    aviso(
      `\nno banco, empresa ${empresa}: ${perfis} perfil(is) de custo · ${indices} índice(s) de venda`,
    )

    if (faltando.length === 0) {
      aviso(
        `conferido: os ${relatorio.fornecedores.length} fornecedores existem em partner_tenant.`,
      )
      return
    }
    aviso(
      `\nATENÇÃO — ${faltando.length} de ${relatorio.fornecedores.length} fornecedor(es) do legado ` +
        'NÃO existem como parceiro fornecedor desta empresa. A negociação deles não entrou:',
    )
    amostrar(faltando, 30, (f) => `for_codigo ${f}`)
    aviso(
      '  Não é defeito desta carga: o cadastro de fornecedor é outro trilho. Rode este\n' +
        '  ETL de novo depois dele — ele é aditivo, e o que já entrou fica como está.',
    )
  } finally {
    conexao.release()
  }
}

export async function principal(argv: readonly string[]): Promise<number> {
  const opcoes = lerArgumentos(argv)

  const base = acharLegado(opcoes.fonte)
  const fonte = lerPrecos(base)
  aviso(`fonte: ${base}`)
  aviso(`custo.csv: ${fonte.colunasDeCusto.length} colunas · ${fonte.perfis.length} linhas`)
  aviso(
    `indice_preco.csv: ${fonte.colunasDeIndice.length} colunas · ${fonte.indices.length} linhas`,
  )

  // A conferência de colunas vem ANTES da tradução, como no RBAC e no cliente:
  // mapa e dump separados produzem uma carga que roda inteira e grava zeros.
  const problemas = conferirFonte(fonte)
  if (problemas.length > 0) {
    aviso('\nO MAPA NÃO BATE COM A FONTE — nada foi gerado:')
    for (const p of problemas) aviso(`  ${p.arquivo} · ${p.coluna}: ${p.queixa}`)
    aviso('\nA fonte mudou de forma. Corrija `legado-precos.ts` e `mapa-precos.ts` juntos.')
    return 1
  }

  const relatorio = traduzirPrecos(fonte)
  relatar(relatorio, opcoes.amostra)
  relatarConferencia(conferirContraOLegado(fonte, relatorio), opcoes.amostra)

  if (opcoes.soRelatorio) return 0

  if (!opcoes.empresa) {
    throw new Error(
      '--empresa é obrigatório para gerar SQL: é o `tenants.code` que recebe a negociação. ' +
        'Sem ele não há padrão razoável — a cascata de descontos da loja errada não dá erro, ' +
        'dá preço. Para só medir, use --relatorio.',
    )
  }
  if (relatorio.perfis.length === 0) {
    aviso('\nNenhum perfil importável — nada a gerar.')
    return 1
  }

  const sql = gerarSqlDePrecos(relatorio, { empresa: opcoes.empresa, fonte: base })

  if (opcoes.aplicar) {
    // Import dinâmico pelo mesmo motivo de `onboarding.ts` e `negocio.ts`: gerar
    // SQL e ler o relatório não devem exigir banco nenhum, e é isso que deixa o
    // autoteste rodar sem Docker.
    const { Pool } = await import('pg')
    const { urlDoBanco } = await import('../../src/core/db/ambiente.ts')
    // Dono do schema. As três tabelas têm FORCE RLS e a política vale para ele
    // também — quem declara a empresa é o `set_config` do próprio arquivo.
    const pool = new Pool({ connectionString: urlDoBanco('migracao') })
    try {
      await pool.query(sql)
      aviso(
        `\naplicado: ${relatorio.perfis.length} perfil(is) e ${relatorio.indices.length} índice(s) ` +
          `oferecidos à empresa ${opcoes.empresa}.`,
      )
      await conferirDepois(pool, opcoes.empresa, relatorio)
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
// `undefined` — daí a comparação com `argv[1]` como segunda porta. O `/` no
// sufixo não é enfeite: sem ele, `mapa-precos.ts` e `sql-precos.ts` também
// casariam, e importar um deles dispararia a CLI.
const executando =
  (import.meta as { main?: boolean }).main === true ||
  process.argv[1]?.endsWith('/precos.ts') === true

if (executando) {
  principal(process.argv.slice(2))
    .then((codigo) => process.exit(codigo))
    .catch((erro: unknown) => {
      aviso(`\n${erro instanceof Error ? erro.message : String(erro)}`)
      process.exit(1)
    })
}
