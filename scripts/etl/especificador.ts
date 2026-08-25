/**
 * SEGUNDA PASSADA — o cliente aponta para o profissional que o indicou.
 *
 * ```
 * node scripts/etl/especificador.ts --dump clientes.csv --empresa VERTZ --relatorio
 * node scripts/etl/especificador.ts --dump clientes.csv --empresa VERTZ > especificador.sql
 * node scripts/etl/especificador.ts --dump clientes.csv --empresa VERTZ --aplicar
 * ```
 *
 * `Clientes.Ind_codigo` é o profissional que trouxe aquele cliente — o
 * ESPECIFICADOR. `PartnerDto.specifierId` o descreve assim, em voz alta: *"O
 * ESPECIFICADOR — o profissional que indicou este cliente (`Ind_codigo` no
 * legado). **É um `partners.id`, e não item de lista de apoio.**"*
 *
 * A fase 2 declarou esta dívida e disse por que não a pagava: `specifier_id` é
 * uuid de OUTRO parceiro, e o profissional não existia no Cabinet. Agora existe.
 * Esta é a passada que fecha o triângulo — e ela é o motivo pelo qual carregar os
 * três papéis vale mais do que carregar cada um por si.
 *
 * ## Por que uma passada PRÓPRIA, e não uma coluna no mapa da fase 2
 *
 * Porque o valor não está no dump. `Ind_codigo` é `10`; `specifier_id` quer o
 * uuid que o banco sorteou para o profissional `10` quando ele entrou. Só o banco
 * sabe fazer essa conta, e só depois de o profissional ter entrado. Um mapa de
 * coluna→coluna não tem como expressá-la — e foi por isso que a fase 2 a deixou
 * em `SEM_DESTINO` com o motivo escrito em vez de inventar um `legacy_id`.
 *
 * ## Um `UPDATE` só, com uma lista de valores
 *
 * Não são 9.322 comandos: é UM, com os pares `(código do cliente, código do
 * profissional)` numa `VALUES`. Nove mil comandos numa transação fazem o
 * planejador do Postgres trabalhar nove mil vezes pela mesma decisão, e o arquivo
 * fica ilegível para quem quiser conferir antes de aplicar.
 *
 * ## As CINCO guardas do `WHERE`, e o que cada uma impede
 *
 * 1. **`cliente.specifier_id IS NULL`** — a idempotência E o "aditivo". Rodar
 *    duas vezes dá o mesmo estado, e o especificador que o operador corrigiu pela
 *    tela não é sobrescrito pelo dump congelado. Sem ela, cada execução desfaria
 *    a correção da anterior, calada.
 * 2. **`profissional.is_professional`** — o código do profissional é procurado em
 *    `partner_tenant.code`, que é o MESMO espaço de nomes do cliente e do
 *    fornecedor. O `Ind_codigo` `10` e o `Cli_Codigo` `10` são strings iguais em
 *    tabelas diferentes do legado; aqui elas disputam a mesma coluna. Sem esta
 *    guarda, um cliente seria apontado como especificador de outro cliente — e o
 *    dado teria cara de dado, não de erro.
 * 3. **`profissional.id <> cliente.id`** — `partners_specifier_id_fkey` aponta
 *    para a própria tabela, então o banco ACEITA um parceiro ser especificador de
 *    si mesmo. Isso acontece de verdade quando o mesmo documento entrou pelas
 *    duas portas e virou um cadastro só.
 * 4. **`cliente.is_customer`** — o lado de CÁ também precisa dizer o papel.
 *    `Ind_codigo` sai da tabela `Clientes`, então o alvo é o CLIENTE daquele
 *    número. Medido contra Postgres real com as 59 migrações: sem ela, os TRÊS
 *    parceiros que dividiam `code = '2'` — um cliente, um fornecedor e um
 *    profissional — receberam o mesmo `specifier_id`, e dois deles não eram
 *    clientes de ninguém. O `UPDATE` não reclama: `JOIN` que casa três linhas
 *    escreve em três.
 * 5. **O `JOIN` com os dois vínculos** — quem não tem vínculo nesta empresa não
 *    entra na conta. O par que não casar não vira erro: vira linha no relatório,
 *    porque a causa mais provável é o código do legado ter se perdido na fase
 *    anterior (`partner_tenant` guarda UM `code` por parceiro), e isso é
 *    informação, não falha.
 *
 * ## `Ind_codigo = 0` é "sem indicação"
 *
 * O Delphi grava zero onde o Cabinet gravaria nulo — a coluna é `int` e o
 * formulário nasce com o campo em branco. Tratar `0` como um código faria 9 mil
 * clientes procurarem um profissional que não existe, e o relatório contaria
 * milhares de "não achei" que não são um problema. As linhas com `0` e as vazias
 * são contadas juntas, como "sem especificador", e não entram na `VALUES`.
 */

import { writeFileSync } from 'node:fs'
import { acharDumpDeClientes, lerDumpDeClientes } from './legado-clientes.ts'
import { texto } from './sql.ts'

type Opcoes = {
  dump?: string
  empresa?: string
  saida?: string
  aplicar: boolean
  soRelatorio: boolean
  amostra: number
}

/** Um par pronto para virar linha da `VALUES`. */
type Indicacao = {
  /** `Cli_Codigo` — o cliente que recebe o `specifier_id`. */
  cliente: string
  /** `Ind_codigo` — o profissional apontado. */
  profissional: string
  linha: number
}

export type RelatorioDeEspecificador = {
  linhas: number
  /** `Ind_codigo` vazio ou `0` — o caso normal, não um problema. */
  semEspecificador: number
  /** Pares que entram na `VALUES`. */
  indicacoes: Indicacao[]
  /** `Ind_codigo` que não é número — o legado não deveria produzir isto. */
  codigoEstranho: { cliente: string; valor: string; linha: number }[]
  /** Quantos profissionais distintos são apontados. */
  profissionaisDistintos: number
  /** Cliente apontando para si mesmo NO LEGADO (mesmo código nas duas colunas). */
  autoIndicacao: string[]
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
    else if (arg === '--dump') opcoes.dump = valorDe(arg, argv[++i])
    else if (arg === '--empresa') opcoes.empresa = valorDe(arg, argv[++i])
    else if (arg === '--saida') opcoes.saida = valorDe(arg, argv[++i])
    else if (arg === '--amostra') opcoes.amostra = Number(valorDe(arg, argv[++i]))
    else if (arg === '--ajuda' || arg === '-h') {
      console.error(
        [
          'node scripts/etl/especificador.ts --dump <clientes.csv> --empresa <code> [opções]',
          '  --dump <arq>     o CSV de CLIENTES (o mesmo da fase 2)',
          '  --empresa <code> `tenants.code` onde os dois lados já entraram',
          '  --saida <arq>    grava o SQL num arquivo em vez do stdout',
          '  --aplicar        roda o SQL no banco de DATABASE_URL_MIGRACAO',
          '  --relatorio      só o relatório, sem gerar SQL',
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

const aviso = (t: string) => process.stderr.write(`${t}\n`)

function amostrar<T>(itens: readonly T[], n: number, escrever: (item: T) => string): void {
  for (const item of itens.slice(0, n)) aviso(`    ${escrever(item)}`)
  if (itens.length > n) aviso(`    … e mais ${itens.length - n}`)
}

/** Lê os pares do dump de cliente. Só isto — o resto é do banco. */
export function lerIndicacoes(dump: {
  clientes: readonly { codigo: string; linha: number; campos: Record<string, string> }[]
}): RelatorioDeEspecificador {
  const relatorio: RelatorioDeEspecificador = {
    linhas: dump.clientes.length,
    semEspecificador: 0,
    indicacoes: [],
    codigoEstranho: [],
    profissionaisDistintos: 0,
    autoIndicacao: [],
  }

  for (const cliente of dump.clientes) {
    const bruto = (cliente.campos.Ind_codigo ?? '').trim()
    // Vazio e `0` são a MESMA coisa: "sem indicação". Ver o cabeçalho.
    if (bruto === '' || /^0+$/.test(bruto)) {
      relatorio.semEspecificador++
      continue
    }
    if (!/^\d+$/.test(bruto)) {
      relatorio.codigoEstranho.push({ cliente: cliente.codigo, valor: bruto, linha: cliente.linha })
      continue
    }
    // `007` e `7` são o mesmo `int` no legado e strings diferentes aqui. O
    // `partner_tenant.code` do profissional foi gravado como o dump o trouxe, e o
    // dump vem do mesmo `int` — então normalizar dos dois lados é o que faz o
    // JOIN casar. `Number()` já apaga o zero à esquerda na leitura do outro dump.
    const profissional = String(Number(bruto))
    if (profissional === cliente.codigo) {
      // Não é impedimento — os dois códigos vivem em tabelas diferentes do
      // legado e coincidirem é acaso. Mas se os dois cadastros tiverem virado UM
      // parceiro (mesmo documento), a guarda 3 do `WHERE` o descarta em silêncio,
      // e sem esta contagem ninguém saberia por que aquele cliente ficou sem
      // especificador.
      relatorio.autoIndicacao.push(cliente.codigo)
    }
    relatorio.indicacoes.push({ cliente: cliente.codigo, profissional, linha: cliente.linha })
  }

  relatorio.profissionaisDistintos = new Set(relatorio.indicacoes.map((i) => i.profissional)).size
  return relatorio
}

const EMPRESA = `current_setting('app.current_tenant')::uuid`

function comentar(linhas: readonly string[]): string {
  return linhas.map((l) => `-- ${l}`).join('\n')
}

export function gerarSqlDoEspecificador(
  indicacoes: readonly Indicacao[],
  empresa: string,
  fonte: string,
): string {
  const pares = indicacoes.map((i) => `  (${texto(i.cliente)}, ${texto(i.profissional)})`)

  return [
    comentar([
      'ESPECIFICADOR — segunda passada, gerada por `scripts/etl/especificador.ts`.',
      'Não editar à mão: a próxima execução reescreve o arquivo, não o banco.',
      '',
      `fonte: ${fonte}`,
      `empresa: ${empresa}`,
      `${indicacoes.length} par(es) cliente→profissional`,
      '',
      'ADITIVO: só grava onde `specifier_id` está NULO. O que o operador ajustou',
      'pela tela sobrevive, e rodar duas vezes dá o mesmo estado.',
    ]),
    '',
    'BEGIN;',
    '',
    'DO $etl$',
    'DECLARE',
    '  empresa uuid;',
    'BEGIN',
    `  SELECT id INTO empresa FROM tenants WHERE code = ${texto(empresa)};`,
    '  IF empresa IS NULL THEN',
    `    RAISE EXCEPTION 'Empresa % não existe em tenants. Rode o semeador antes.', ${texto(
      empresa,
    )};`,
    '  END IF;',
    "  PERFORM set_config('app.current_tenant', empresa::text, true);",
    'END',
    '$etl$;',
    '',
    'WITH indicacao (codigo_cliente, codigo_profissional) AS (',
    '  VALUES',
    pares.join(',\n'),
    ')',
    'UPDATE partners AS cliente',
    'SET specifier_id = profissional.id',
    'FROM indicacao i',
    'JOIN partner_tenant vinculo_do_cliente',
    `  ON vinculo_do_cliente.tenant_id = ${EMPRESA}`,
    ' AND vinculo_do_cliente.code = i.codigo_cliente',
    'JOIN partner_tenant vinculo_do_profissional',
    `  ON vinculo_do_profissional.tenant_id = ${EMPRESA}`,
    ' AND vinculo_do_profissional.code = i.codigo_profissional',
    'JOIN partners profissional',
    '  ON profissional.id = vinculo_do_profissional.partner_id',
    // Guarda 2: o espaço de nomes de `code` é um só nesta empresa. Ver o cabeçalho.
    ' AND profissional.is_professional',
    'WHERE cliente.id = vinculo_do_cliente.partner_id',
    // Guarda 5: o LADO DE CÁ também precisa dizer o papel. `Ind_codigo` sai da
    // tabela `Clientes`, então o alvo é o CLIENTE daquele código — e o mesmo
    // número pode pertencer a um fornecedor e a um profissional na mesma empresa.
    // Medido contra Postgres real: sem ela, os três parceiros de `code = '2'`
    // receberam o MESMO especificador, e dois deles não eram clientes de ninguém.
    '  AND cliente.is_customer',
    // Guarda 1: idempotência e "aditivo".
    '  AND cliente.specifier_id IS NULL',
    // Guarda 3: a FK aponta para a própria tabela e aceitaria isto.
    '  AND profissional.id <> cliente.id;',
    '',
    'COMMIT;',
    '',
  ].join('\n')
}

/**
 * Depois de aplicar, conta quantos pares de fato POUSARAM.
 *
 * O `UPDATE` não tem como reclamar de um par que não casou — `JOIN` que não acha
 * linha simplesmente não produz linha. Sem esta conferência, "aplicado: 3.100
 * pares" seria verdade sobre o arquivo e mentira sobre o banco.
 *
 * A causa mais provável de um par não casar não é erro de dado: é o código do
 * legado ter se perdido, porque `partner_tenant` guarda UM `code` por parceiro e
 * o profissional que também é cliente ficou com o `Cli_Codigo`. Por isso os
 * ausentes saem NOMEADOS, dos dois lados.
 */
async function conferirDepois(
  pool: import('pg').Pool,
  empresa: string,
  indicacoes: readonly Indicacao[],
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

    // `bool_or` e `GROUP BY`, e não uma linha por vínculo: `code` é um espaço de
    // nomes SÓ por empresa, então o mesmo número pode pertencer a um cliente, a
    // um fornecedor e a um profissional ao mesmo tempo. Lendo linha a linha, o
    // `Map` ficaria com a ÚLTIMA — e a conferência acusaria "não é profissional"
    // sobre um código que tem, sim, um profissional, só que noutra linha.
    const { rows: presentes } = await conexao.query<{ code: string; profissional: boolean }>(
      `SELECT pt.code, bool_or(p.is_professional) AS profissional
       FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id
       WHERE pt.tenant_id = $1 AND pt.code = ANY($2::text[])
       GROUP BY pt.code`,
      [alvo, [...new Set(indicacoes.flatMap((i) => [i.cliente, i.profissional]))]],
    )
    const achado = new Map(presentes.map((r) => [r.code, r.profissional]))

    const semCliente = [
      ...new Set(indicacoes.filter((i) => !achado.has(i.cliente)).map((i) => i.cliente)),
    ]
    const semProfissional = [
      ...new Set(indicacoes.filter((i) => !achado.has(i.profissional)).map((i) => i.profissional)),
    ]
    const naoEhProfissional = [
      ...new Set(
        indicacoes.filter((i) => achado.get(i.profissional) === false).map((i) => i.profissional),
      ),
    ]

    // `is_customer` recorta pelo mesmo motivo: o `UPDATE` só toca o CLIENTE
    // daquele código, e contar todos os parceiros que o dividem inflaria a conta.
    const { rows: ligados } = await conexao.query<{ quantos: string }>(
      `SELECT count(DISTINCT pt.code)::text AS quantos
       FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id
       WHERE pt.tenant_id = $1 AND pt.code = ANY($2::text[])
         AND p.is_customer AND p.specifier_id IS NOT NULL`,
      [alvo, indicacoes.map((i) => i.cliente)],
    )
    aviso(
      `conferido: ${ligados[0]?.quantos ?? '?'} dos ${indicacoes.length} clientes indicados ` +
        'têm `specifier_id` preenchido.',
    )

    if (semCliente.length > 0) {
      aviso(
        `\n${semCliente.length} Cli_Codigo não têm vínculo nesta empresa — a fase 2 não os ` +
          'carregou, ou o código se perdeu para outro papel:',
      )
      amostrar(semCliente, 20, (c) => c)
    }
    if (semProfissional.length > 0) {
      aviso(
        `\n${semProfissional.length} Ind_codigo não têm vínculo nesta empresa. Rode a carga de ` +
          'profissional antes desta passada, ou o código se perdeu para outro papel:',
      )
      amostrar(semProfissional, 20, (c) => c)
    }
    if (naoEhProfissional.length > 0) {
      aviso(
        `\nATENÇÃO — ${naoEhProfissional.length} código(s) casaram com um parceiro que NÃO tem ` +
          '`is_professional`. O `code` é um espaço de nomes só por empresa, e o `Ind_codigo` ' +
          'bateu com o `Cli_Codigo`/`For_codigo` de outra pessoa. A guarda os descartou:',
      )
      amostrar(naoEhProfissional, 20, (c) => c)
    }
  } finally {
    conexao.release()
  }
}

export async function principal(argv: readonly string[]): Promise<number> {
  const opcoes = lerArgumentos(argv)
  if (!opcoes.empresa) {
    throw new Error(
      '--empresa é obrigatório: é o `tenants.code` onde cliente e profissional já entraram.',
    )
  }

  const caminho = acharDumpDeClientes(opcoes.dump)
  const dump = lerDumpDeClientes(caminho)
  aviso(`dump de CLIENTES: ${dump.arquivo}`)
  aviso(`empresa: ${opcoes.empresa}`)

  if (!dump.colunas.includes('Ind_codigo')) {
    aviso(
      '\nO dump não tem a coluna `Ind_codigo`, que é a fonte do especificador. Exporte com a ' +
        'receita de `amostra/consulta-clientes.sql`, que traz as 97 colunas.',
    )
    return 1
  }

  const r = lerIndicacoes(dump)
  aviso(`\nlinhas: ${r.linhas} · com especificador: ${r.indicacoes.length}`)
  aviso(
    `sem especificador (Ind_codigo vazio ou 0): ${r.semEspecificador} — o caso normal, não um problema`,
  )
  aviso(`profissionais distintos apontados: ${r.profissionaisDistintos}`)

  if (r.codigoEstranho.length > 0) {
    aviso(
      `\n${r.codigoEstranho.length} \`Ind_codigo\` que não são número. Não entram — a coluna é ` +
        '`int` no legado, e isto é sinal de dump desalinhado:',
    )
    amostrar(
      r.codigoEstranho,
      opcoes.amostra,
      (x) => `linha ${x.linha}, Cli_Codigo ${x.cliente}: ${JSON.stringify(x.valor)}`,
    )
  }
  if (r.autoIndicacao.length > 0) {
    aviso(
      `\n${r.autoIndicacao.length} cliente(s) cujo Cli_Codigo e Ind_codigo são o MESMO número. ` +
        'São tabelas diferentes no legado, então isso costuma ser acaso — mas se os dois ' +
        'cadastros viraram um parceiro só, a guarda de auto-referência os descarta:',
    )
    amostrar(r.autoIndicacao, opcoes.amostra, (c) => c)
  }

  if (opcoes.soRelatorio) return 0
  if (r.indicacoes.length === 0) {
    aviso('\nNenhuma indicação no dump — nada a gerar.')
    return 1
  }

  const sql = gerarSqlDoEspecificador(r.indicacoes, opcoes.empresa, dump.arquivo)

  if (opcoes.aplicar) {
    const { Pool } = await import('pg')
    const { urlDoBanco } = await import('../../src/core/db/ambiente.ts')
    const pool = new Pool({ connectionString: urlDoBanco('migracao') })
    try {
      await pool.query(sql)
      aviso(`\naplicado: ${r.indicacoes.length} par(es) oferecidos à empresa ${opcoes.empresa}.`)
      await conferirDepois(pool, opcoes.empresa, r.indicacoes)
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

const executando =
  (import.meta as { main?: boolean }).main === true ||
  process.argv[1]?.endsWith('especificador.ts') === true

if (executando) {
  principal(process.argv.slice(2))
    .then((codigo) => process.exit(codigo))
    .catch((erro: unknown) => {
      aviso(`\n${erro instanceof Error ? erro.message : String(erro)}`)
      process.exit(1)
    })
}
