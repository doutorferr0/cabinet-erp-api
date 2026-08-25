/**
 * ETL do HISTÓRICO — 34.136 documentos de venda do Softlux viram orçamento e
 * pedido do Cabinet.
 *
 * ```
 * node scripts/etl/historico.ts --dump-venda v.csv --dump-ambiente a.csv --dump-item i.csv \
 *   --empresa 1=VERTZ --relatorio
 * node scripts/etl/historico.ts ... --empresa 1=VERTZ > historico.sql
 * node scripts/etl/historico.ts ... --empresa 1=VERTZ --aplicar
 * node scripts/etl/autoteste-vendas.ts            # a bateria da fase 4
 * ```
 *
 * Irmão de `negocio.ts`, e a diferença entre os dois é o que esta fase acrescenta
 * ao ETL: `negocio.ts` recebe a empresa na linha de comando porque um cadastro de
 * cliente não sabe de qual loja é. Um documento sabe — `Emp_codigo` está nele ou
 * nos filhos dele —, e é por isso que aqui a bandeira `--empresa` não diz "carregue
 * nesta empresa" e sim "este código do legado é esta empresa do Cabinet".
 *
 * ## Ordem: esta fase é a ÚLTIMA
 *
 * `customer_id` é `NOT NULL` e aponta para `partners`. Documento cujo cliente não
 * está no banco não entra — e não estoura, o que é pior. Rode a fase 2 antes, ou
 * leia a conferência do `--aplicar`, que nomeia cada um.
 *
 * ## O relatório sai no `stderr`
 *
 * Para `node scripts/etl/historico.ts ... > historico.sql` produzir um `.sql` que
 * roda, e não um `.sql` com prosa no meio.
 *
 * ## O que ele NÃO faz
 *
 * - **Não cria cliente, produto, colaborador nem obra.** O que não existe fica
 *   nulo (quando o destino permite) ou impede o documento (quando não permite), e
 *   as duas coisas são contadas.
 * - **Não converte pedido em orçamento nem liga um ao outro.** `orders.quote_id`
 *   fica nulo: se o pedido do legado é cópia do orçamento ou troca de tipo é o
 *   blocker B3 do mapa de migração, e ligá-los por semelhança de número
 *   inventaria a origem de 11 mil pedidos.
 * - **Não desfaz.** Aditivo: não reescreve documento que existe, não remove nada.
 */

import { writeFileSync } from 'node:fs'
import { acharDump, lerDumpDoLegado } from './legado-vendas.ts'
import {
  conferirDump,
  type DocumentoTraduzido,
  type Relatorio,
  traduzirVendas,
} from './mapa-vendas.ts'
import { gerarSqlDeVendas } from './sql-vendas.ts'

type Opcoes = {
  venda?: string
  ambiente?: string
  item?: string
  saida?: string
  empresas: Map<string, string>
  numero: 'ven_codigo' | 'ven_codigopre'
  descricaoDeHoje: boolean
  aplicar: boolean
  soRelatorio: boolean
  amostra: number
}

function lerArgumentos(argv: readonly string[]): Opcoes {
  const opcoes: Opcoes = {
    empresas: new Map(),
    numero: 'ven_codigo',
    descricaoDeHoje: false,
    aplicar: false,
    soRelatorio: false,
    amostra: 20,
  }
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
    else if (arg === '--descricao-de-hoje') opcoes.descricaoDeHoje = true
    else if (arg === '--dump-venda') opcoes.venda = valorDe(arg, argv[++i])
    else if (arg === '--dump-ambiente') opcoes.ambiente = valorDe(arg, argv[++i])
    else if (arg === '--dump-item') opcoes.item = valorDe(arg, argv[++i])
    else if (arg === '--saida') opcoes.saida = valorDe(arg, argv[++i])
    else if (arg === '--amostra') opcoes.amostra = Number(valorDe(arg, argv[++i]))
    else if (arg === '--numero') {
      const valor = valorDe(arg, argv[++i])
      if (valor !== 'ven_codigo' && valor !== 'ven_codigopre') {
        throw new Error(`--numero aceita 'ven_codigo' ou 'ven_codigopre', não ${valor}.`)
      }
      opcoes.numero = valor
    } else if (arg === '--empresa') {
      const valor = valorDe(arg, argv[++i])
      const [codigo, code] = valor.split('=')
      if (!codigo || !code) {
        throw new Error(
          `--empresa é \`<Emp_codigo>=<tenants.code>\`, como \`--empresa 1=VERTZ\`. Recebi ${valor}.`,
        )
      }
      opcoes.empresas.set(codigo.trim(), code.trim())
    } else if (arg === '--ajuda' || arg === '-h') {
      console.error(
        [
          'node scripts/etl/historico.ts --dump-venda <v.csv> --dump-ambiente <a.csv> --dump-item <i.csv> --empresa 1=VERTZ [opções]',
          '  --dump-venda <arq>     o CSV de `Venda` (ou CABINET_DUMP_VENDA)',
          '  --dump-ambiente <arq>  o CSV de `VendaAmbiente` (ou CABINET_DUMP_AMBIENTE)',
          '  --dump-item <arq>      o CSV de `VendaProduto` (ou CABINET_DUMP_ITEM)',
          '  --empresa <n>=<code>   de-para `Emp_codigo` → `tenants.code`. Repetível, obrigatório',
          "  --numero <fonte>       'ven_codigo' (padrão, preserva o impresso) ou 'ven_codigopre'",
          '  --descricao-de-hoje    item sem pré-produto usa a descrição do cadastro ATUAL (B6)',
          '  --saida <arq>          grava o SQL num arquivo em vez do stdout',
          '  --aplicar              roda o SQL no banco de DATABASE_URL_MIGRACAO',
          '  --relatorio            só o relatório, sem gerar SQL',
          '  --amostra <n>          exemplos por lista longa (padrão 20)',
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

function relatar(r: Relatorio, opcoes: Opcoes): void {
  aviso(
    `\ndocumentos: ${r.documentos} · importáveis: ${r.importaveis} · ` +
      `rejeitados: ${r.rejeitados.length}`,
  )
  aviso(
    `  ${r.porDestino.quotes} orçamento(s) → quotes · ${r.porDestino.orders} pedido(s) → orders`,
  )
  aviso(
    `\nempresa resolvida por: ${r.origemDaEmpresa.cabecalho} cabeçalho · ` +
      `${r.origemDaEmpresa.ambiente} ambiente · ${r.origemDaEmpresa.item} item`,
  )
  aviso(
    '  `Emp_codigo` é NULLABLE em `Venda` e NOT NULL em `VendaAmbiente` — daí a segunda coluna.',
  )

  // Os dois caminhos do número, medidos sempre, para a escolha não envelhecer
  // calada. É o mesmo desenho da conferência de ouro da fase 3.
  aviso(`\nnúmero: --numero ${opcoes.numero}`)
  aviso(
    `  por \`Ven_codigo\` (o impresso): ${r.colisoes.venCodigo} documento(s) em colisão · ` +
      `por \`Ven_CodigoPre\` (a PK): ${r.colisoes.venCodigoPre}`,
  )
  if (r.colisoes.venCodigo > 0 && opcoes.numero === 'ven_codigo') {
    aviso(
      '  `uq_quotes_number` é UNIQUE no GRUPO, sem a série junto, e `Ven_codigo` só é único por',
    )
    aviso('  (série, tipo). Com `--numero ven_codigopre` a carga entra inteira e o número IMPRESSO')
    aviso('  muda — não há coluna no destino para guardar o antigo. A escolha é de negócio.')
  }

  if (r.rejeitados.length > 0) {
    aviso('\ndocumentos REJEITADOS (não entram; nada deles entra pela metade):')
    amostrar(
      r.rejeitados,
      opcoes.amostra,
      (x) => `Ven_CodigoPre ${x.chave}${x.numero ? ` (nº ${x.numero})` : ''}: ${x.motivo}`,
    )
  }

  aviso(
    `\nambientes: ${r.ambientes.lidos} lidos · ${r.ambientes.importaveis} importáveis · ` +
      `${r.ambientes.semDocumento} sem documento no dump`,
  )
  aviso(
    `itens: ${r.itens.lidos} lidos · ${r.itens.importaveis} importáveis · ` +
      `${r.itens.semDocumento} sem documento no dump · ${r.itens.semDescricao} sem descrição`,
  )
  if (r.itens.semDescricao > 0 && !opcoes.descricaoDeHoje) {
    aviso(
      '  `description` é NOT NULL no destino e `VendaProduto` NÃO congela descrição — o legado a',
    )
    aviso('  busca em `produtos` na hora de imprimir (blocker B6). Sem `--descricao-de-hoje`, só')
    aviso('  entra o item cuja descrição vem do próprio documento (`VenPro_PreProduto`).')
  }
  if (opcoes.descricaoDeHoje) {
    aviso('  ATENÇÃO: `--descricao-de-hoje` está ligado. O documento de 2020 sai com a descrição')
    aviso('  de hoje sob o preço de 2020. É a alternativa (a) do blocker B6, e ela é declarada')
    aviso('  no cabeçalho do `.sql` — o que o mapa de migração proíbe é migrar calado.')
  }

  if (r.totalDivergente.length > 0) {
    aviso(
      `\n${r.totalDivergente.length} documento(s) em que a soma dos itens não bate com o total do`,
    )
    aviso('cabeçalho. Os totais de `Venda` são `float` (T3), e o dado entra como está — corrigir')
    aviso('seria reescrever o valor que o cliente recebeu:')
    amostrar(
      r.totalDivergente,
      Math.min(opcoes.amostra, 10),
      (x) => `Ven_CodigoPre ${x.chave}: cabeçalho ${x.cabecalho} · itens ${x.itens} (centavos)`,
    )
  }
  if (r.quantidadeTruncada > 0) {
    aviso(
      `\n${r.quantidadeTruncada} item(ns) com quantidade de mais de 3 casas — o teto do destino ` +
        'é `numeric(18,3)` (T4).',
    )
  }
  if (r.carimbosPelaMetade > 0) {
    aviso(
      `\n${r.carimbosPelaMetade} documento(s) com o carimbo de parcelamento PELA METADE. Os três ` +
        'andam juntos (`ck_quotes_carimbo_inteiro`), então nenhum dos três entra neles.',
    )
  }

  aviso('\nFKs sem carga de origem — ficam NULAS, e o dado do legado existe:')
  aviso(`  vendedor (Fun_codigo):        ${r.semCarga.vendedor} — sem carga de colaborador (B4)`)
  aviso(`  profissional (Ind_codigo):    ${r.semCarga.profissional} — sem carga de profissional`)
  aviso(
    `  obra (Obr_codigo):            ${r.semCarga.obra} — \`works\` não guarda código do legado`,
  )
  aviso(`  condição (Ven_formaPag):      ${r.semCarga.condicaoDePagamento} — sem carga de condição`)

  if (r.vocabularioDesconhecido.size > 0) {
    aviso('\nvalores que o vocabulário não conhece:')
    for (const [coluna, porValor] of r.vocabularioDesconhecido) {
      const ordenados = [...porValor.entries()].sort((a, b) => b[1] - a[1])
      aviso(`  ${coluna}:`)
      amostrar(
        ordenados,
        opcoes.amostra,
        ([valor, quantas]) => `${JSON.stringify(valor)} × ${quantas}`,
      )
    }
  }

  if (r.tiposDeVinculo.size > 0) {
    // `Ven_TpVinculo` é o discriminador do que `Ven_CodVinculo` aponta, e o
    // domínio dele está marcado SEM DADO no mapa de migração: ele não aparece
    // comparado a literal em nenhum dos 5.774 comandos SQL extraídos do binário.
    // Contar aqui é de graça e é a única medição que o dump permite.
    const ordenados = [...r.tiposDeVinculo.entries()].sort((a, b) => b[1] - a[1])
    aviso('\n`Ven_TpVinculo` (domínio SEM DADO no mapa de migração), como aparece no dump:')
    amostrar(
      ordenados,
      opcoes.amostra,
      ([valor, quantas]) => `${JSON.stringify(valor)} × ${quantas}`,
    )
  }

  aviso(`\ncolunas de \`Venda\` SEM destino no Cabinet: ${r.colunasSemDestino.length}`)
  aviso('  (o inventário do que o documento do legado guarda e o Cabinet ainda não)')
  for (const c of r.colunasSemDestino.slice(0, opcoes.amostra)) {
    aviso(`  ${c.coluna.padEnd(32)} ${c.motivo}`)
  }
  if (r.colunasSemDestino.length > opcoes.amostra) {
    aviso(`  … e mais ${r.colunasSemDestino.length - opcoes.amostra}`)
  }

  if (r.colunasDesconhecidas.length > 0) {
    aviso(`\ncolunas que o mapa NUNCA VIU: ${r.colunasDesconhecidas.length}`)
    aviso('  Ou o Softlux ganhou coluna, ou a exportação mudou. Decida antes de confiar na carga:')
    for (const c of r.colunasDesconhecidas) aviso(`  ${c}`)
  }
}

/**
 * Depois de aplicar, confere quais documentos de fato POUSARAM.
 *
 * O `INSERT` do documento parte de `partner_tenant`: cliente que não está no
 * banco produz zero linha, sem erro (ver `sql-vendas.ts`). Sem esta conferência a
 * carga diria "aplicado", a contagem do relatório fecharia, e a ausência só
 * apareceria no dia em que alguém procurasse o orçamento pelo número que o
 * Softlux usa.
 *
 * A consulta roda na MESMA conexão que declarou a empresa, e não pelo pool:
 * `app.current_tenant` é de sessão, e as tabelas têm FORCE RLS — noutra conexão a
 * leitura voltaria vazia e a conferência acusaria que TODOS se perderam.
 */
async function conferirDepois(
  pool: import('pg').Pool,
  documentos: readonly DocumentoTraduzido[],
): Promise<void> {
  const porEmpresa = new Map<string, DocumentoTraduzido[]>()
  for (const doc of documentos) {
    porEmpresa.set(doc.empresa, [...(porEmpresa.get(doc.empresa) ?? []), doc])
  }

  const conexao = await pool.connect()
  try {
    const perdidos: DocumentoTraduzido[] = []
    for (const [empresa, docs] of porEmpresa) {
      const { rows: empresas } = await conexao.query<{ id: string }>(
        'SELECT id FROM tenants WHERE code = $1',
        [empresa],
      )
      const alvo = empresas[0]?.id
      if (!alvo) continue
      await conexao.query('SELECT set_config($1, $2, false)', ['app.current_tenant', alvo])
      for (const tabela of ['quotes', 'orders'] as const) {
        const daTabela = docs.filter((d) => d.destino === tabela)
        if (daTabela.length === 0) continue
        const { rows } = await conexao.query<{ number: string }>(
          `SELECT number FROM ${tabela} WHERE tenant_id = $1 AND number = ANY($2::bigint[])`,
          [alvo, daTabela.map((d) => d.numero)],
        )
        const presentes = new Set(rows.map((r) => String(r.number)))
        perdidos.push(...daTabela.filter((d) => !presentes.has(d.numero)))
      }
    }

    if (perdidos.length === 0) {
      aviso(`conferido: os ${documentos.length} documentos estão no banco.`)
      return
    }
    aviso(
      `\nATENÇÃO — ${perdidos.length} documento(s) NÃO entraram. O \`INSERT\` parte de ` +
        '`partner_tenant`, então cliente que não está no banco não gera linha e não dá erro:',
    )
    for (const doc of perdidos.slice(0, 40)) {
      aviso(
        `  ${doc.destino} nº ${doc.numero} (Ven_CodigoPre ${doc.chave}) — cliente ` +
          `${doc.clienteCodigo} "${doc.clienteNome}" na empresa ${doc.empresa}`,
      )
    }
    if (perdidos.length > 40) aviso(`  … e mais ${perdidos.length - 40}`)
    aviso('  Rode a fase 2 (`negocio.ts`) para esses clientes e repita esta carga: ela é aditiva.')
  } finally {
    conexao.release()
  }
}

export async function principal(argv: readonly string[]): Promise<number> {
  const opcoes = lerArgumentos(argv)
  if (opcoes.empresas.size === 0) {
    throw new Error(
      '--empresa é obrigatório, e é o de-para `Emp_codigo`→`tenants.code` (ex.: `--empresa ' +
        '1=VERTZ`). Sem ele não há padrão razoável: 99,91% do volume estar na empresa 1 não faz ' +
        'os 28 documentos das outras serem dela.',
    )
  }

  const dump = {
    documentos: lerDumpDoLegado(
      acharDump('venda', opcoes.venda, 'CABINET_DUMP_VENDA'),
      'Ven_CodigoPre',
    ),
    ambientes: lerDumpDoLegado(
      acharDump('ambiente', opcoes.ambiente, 'CABINET_DUMP_AMBIENTE'),
      'VenAmb_NDocPre',
    ),
    itens: lerDumpDoLegado(acharDump('item', opcoes.item, 'CABINET_DUMP_ITEM'), 'Ven_CodigoPre'),
  }

  aviso(`dump de venda:    ${dump.documentos.arquivo} (${dump.documentos.linhas.length} linhas)`)
  aviso(`dump de ambiente: ${dump.ambientes.arquivo} (${dump.ambientes.linhas.length} linhas)`)
  aviso(`dump de item:     ${dump.itens.arquivo} (${dump.itens.linhas.length} linhas)`)
  aviso(`de-para de empresa: ${[...opcoes.empresas].map(([k, v]) => `${k}=${v}`).join(' · ')}`)

  // A conferência vem ANTES da tradução, como nas fases 1 e 2: mapa e dump
  // separados produzem uma carga que roda inteira e grava campo em branco sem
  // avisar.
  const problemas = conferirDump(dump)
  if (problemas.length > 0) {
    aviso('\nO MAPA NÃO BATE COM O DUMP — nada foi gerado:')
    for (const p of problemas) aviso(`  ${p.arquivo}.${p.coluna}: ${p.queixa}`)
    aviso('\nExporte com a receita do `LEIA-ME.md`, ou corrija `mapa-vendas.ts`.')
    return 1
  }

  const { documentos, relatorio } = traduzirVendas(dump, {
    empresas: opcoes.empresas,
    numero: opcoes.numero,
    descricaoDeHoje: opcoes.descricaoDeHoje,
  })
  relatar(relatorio, opcoes)

  if (opcoes.soRelatorio) return 0
  if (documentos.length === 0) {
    aviso('\nNenhum documento importável — nada a gerar.')
    return 1
  }

  const sql = gerarSqlDeVendas(documentos, {
    fonte: dump.documentos.arquivo,
    documentos: relatorio.documentos,
    importaveis: relatorio.importaveis,
    rejeitados: relatorio.rejeitados.length,
    quotes: relatorio.porDestino.quotes,
    orders: relatorio.porDestino.orders,
    itens: relatorio.itens.importaveis,
    ambientes: relatorio.ambientes.importaveis,
    numero: opcoes.numero,
    descricaoDeHoje: opcoes.descricaoDeHoje,
  })

  if (opcoes.aplicar) {
    // Import dinâmico pelo mesmo motivo das fases anteriores: gerar SQL e ler o
    // relatório não devem exigir banco nenhum, e é isso que deixa o autoteste
    // rodar sem Docker.
    const { Pool } = await import('pg')
    const { urlDoBanco } = await import('../../src/core/db/ambiente.ts')
    const pool = new Pool({ connectionString: urlDoBanco('migracao') })
    try {
      await pool.query(sql)
      aviso(`\naplicado: ${documentos.length} documento(s) oferecidos ao banco.`)
      await conferirDepois(pool, documentos)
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
  process.argv[1]?.endsWith('historico.ts') === true

if (executando) {
  principal(process.argv.slice(2))
    .then((codigo) => process.exit(codigo))
    .catch((erro: unknown) => {
      aviso(`\n${erro instanceof Error ? erro.message : String(erro)}`)
      process.exit(1)
    })
}
