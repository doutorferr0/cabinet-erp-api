/**
 * ETL de negócio — o cadastro real da Vertz vira parceiro do Cabinet.
 *
 * ```
 * node scripts/etl/negocio.ts --dump clientes.csv --empresa VERTZ --relatorio
 * node scripts/etl/negocio.ts --dump clientes.csv --empresa VERTZ > clientes.sql
 * node scripts/etl/negocio.ts --dump clientes.csv --empresa VERTZ --aplicar
 * ```
 *
 * Irmão de `onboarding.ts`, e separado dele de propósito: um lê configuração
 * versionada e não tem argumento obrigatório; o outro lê dado pessoal que vive
 * fora da árvore e EXIGE dizer de onde vem e para qual empresa vai. Juntá-los num
 * script só faria o caminho perigoso ficar a um esquecimento de distância do
 * inofensivo.
 *
 * ## O relatório sai no `stderr`, como no RBAC
 *
 * Para `node scripts/etl/negocio.ts ... > clientes.sql` produzir um `.sql` que
 * roda, e não um `.sql` com prosa no meio.
 *
 * ## O que ele NÃO faz
 *
 * - **Não cria empresa.** `--empresa` é o `code` de um `tenants` que já existe;
 *   se não existe, o SQL para com `RAISE`. Criar a empresa aqui inventaria o
 *   CNPJ e o nome dela.
 * - **Não traz fornecedor, profissional, produto nem venda.** Fase 2 é cliente.
 *   `is_supplier` e `is_professional` entram `false` — e quando o dump de
 *   fornecedor existir, o parceiro que já estiver aqui é REAPROVEITADO pelo
 *   documento, não duplicado.
 * - **Não desfaz.** Aditivo em todos os sentidos: não reescreve parceiro que
 *   existe, não remove nada, não desativa quem sumiu do dump.
 */

import { writeFileSync } from 'node:fs'
import { acharDumpDeClientes, lerDumpDeClientes } from './legado-clientes.ts'
import { conferirDump, type Relatorio, traduzirClientes } from './mapa-clientes.ts'
import { gerarSqlDeClientes } from './sql-clientes.ts'

type Opcoes = {
  dump?: string
  empresa?: string
  saida?: string
  aplicar: boolean
  soRelatorio: boolean
  /** Quantos exemplos mostrar por lista longa. O relatório é para ler. */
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
    else if (arg === '--dump') opcoes.dump = valorDe(arg, argv[++i])
    else if (arg === '--empresa') opcoes.empresa = valorDe(arg, argv[++i])
    else if (arg === '--saida') opcoes.saida = valorDe(arg, argv[++i])
    else if (arg === '--amostra') opcoes.amostra = Number(valorDe(arg, argv[++i]))
    else if (arg === '--ajuda' || arg === '-h') {
      console.error(
        [
          'node scripts/etl/negocio.ts --dump <arq.csv> --empresa <code> [opções]',
          '  --dump <arq>     o CSV de clientes (ou CABINET_DUMP_NEGOCIO)',
          '  --empresa <code> `tenants.code` que recebe os clientes',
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

const aviso = (texto: string) => process.stderr.write(`${texto}\n`)

/** Lista longa vira as `n` primeiras mais a contagem do que ficou fora. */
function amostrar<T>(itens: readonly T[], n: number, escrever: (item: T) => string): void {
  for (const item of itens.slice(0, n)) aviso(`    ${escrever(item)}`)
  if (itens.length > n) aviso(`    … e mais ${itens.length - n}`)
}

function relatar(relatorio: Relatorio, amostra: number): void {
  const r = relatorio
  aviso(
    `\nlinhas: ${r.linhas} · importáveis: ${r.importaveis} · rejeitadas: ${r.rejeitadas.length}`,
  )

  if (r.rejeitadas.length > 0) {
    aviso('\nlinhas REJEITADAS (não entram; nada delas entra pela metade):')
    amostrar(r.rejeitadas, amostra, (x) => `linha ${x.linha}, Cli_Codigo ${x.codigo}: ${x.motivo}`)
  }

  aviso(
    `\ntipo de pessoa: ${r.pessoa.individual} física · ${r.pessoa.company} jurídica · ` +
      `${r.pessoa.semTipo} sem tipo`,
  )
  if (r.ieSemTipoDePessoa > 0) {
    aviso(
      `  ${r.ieSemTipoDePessoa} IE/RG foram para \`state_registration\` por falta de tipo — ` +
        'ver `mapa-clientes.ts`',
    )
  }
  if (r.vocabularioDesconhecido.size > 0) {
    aviso('\nvalores que o vocabulário não conhece (o campo fica em branco):')
    for (const [coluna, porValor] of r.vocabularioDesconhecido) {
      const ordenados = [...porValor.entries()].sort((a, b) => b[1] - a[1])
      aviso(`  ${coluna}:`)
      amostrar(ordenados, amostra, ([valor, quantas]) => `${JSON.stringify(valor)} × ${quantas}`)
    }
    aviso('  Se algum for grafia legítima, acrescente ao VOCABULARIO_PESSOA e rode de novo.')
  }

  aviso(
    `\ndocumentos: ${r.documentos.cpf} CPF · ${r.documentos.cnpj} CNPJ · ${r.documentos.sem} sem`,
  )
  if (r.divergenciaDePessoa.length > 0) {
    aviso(
      `  ${r.divergenciaDePessoa.length} cadastro(s) em que o tipo declarado e o tamanho do ` +
        'documento discordam. Vale o tipo — o documento NÃO decide (ver o contrato):',
    )
    amostrar(r.divergenciaDePessoa, amostra, (x) => `${x.codigo}: ${x.tipo} com ${x.documento}`)
  }
  if (r.documentosRepetidos.length > 0) {
    aviso(
      `\n${r.documentosRepetidos.length} documento(s) em mais de um Cli_Codigo. O primeiro fica ` +
        'com ele; os outros entram SEM documento, para alguém fundir pela tela:',
    )
    amostrar(r.documentosRepetidos, amostra, (x) => `${x.documento}: ${x.codigos.join(', ')}`)
  }

  if (r.recusados.length > 0) {
    // Agrupa por coluna, e não por motivo: o motivo carrega os tamanhos daquele
    // valor (`43 caracteres para mobile_phone`), então duas recusas da mesma
    // coluna quase nunca têm o texto igual. Mascarar os números para agrupar
    // deixaria a contagem certa e a mensagem ilegível (`teto N`), que é o pior
    // dos dois mundos — o relatório existe para ser lido.
    const porColuna = new Map<string, typeof r.recusados>()
    for (const rec of r.recusados) {
      const lista = porColuna.get(rec.coluna) ?? []
      lista.push(rec)
      porColuna.set(rec.coluna, lista)
    }
    aviso(`\n${r.recusados.length} valor(es) que NÃO couberam. Nada foi truncado — o campo fica`)
    aviso('em branco, e a linha entra assim mesmo:')
    for (const [coluna, lista] of [...porColuna].sort((a, b) => b[1].length - a[1].length)) {
      aviso(`  ${coluna} — ${lista.length}`)
      amostrar(
        lista,
        Math.min(amostra, 3),
        (x) => `Cli_Codigo ${x.codigo}: ${JSON.stringify(x.valor)} — ${x.motivo}`,
      )
    }
  }

  aviso(`\ncolunas do dump SEM destino no Cabinet: ${r.colunasSemDestino.length}`)
  aviso('  (o inventário do cadastro de cliente que ainda falta construir)')
  for (const c of r.colunasSemDestino) aviso(`  ${c.coluna.padEnd(24)} ${c.motivo}`)

  if (r.colunasDesconhecidas.length > 0) {
    aviso(`\ncolunas que o mapa NUNCA VIU: ${r.colunasDesconhecidas.length}`)
    aviso('  Ou o Softlux ganhou coluna, ou a exportação mudou. Decida antes de confiar na carga:')
    for (const c of r.colunasDesconhecidas) aviso(`  ${c}`)
  }

  if (r.camposSemFonte.length > 0) {
    aviso(`\ncampos de \`partners\` que o dump de cliente não alimenta: ${r.camposSemFonte.length}`)
    for (const c of r.camposSemFonte) aviso(`  ${c}`)
  }
}

/**
 * Depois de aplicar, confere quais códigos de fato POUSARAM como vínculo.
 *
 * `partner_tenant` tem uma coluna `code` por `(empresa, parceiro)`. Quando o
 * parceiro foi reaproveitado pelo documento e já tinha vínculo com esta empresa
 * sob outro código — o `FOR-001` do cadastro de fornecedor —, o `Cli_Codigo` não
 * tem onde entrar (ver `sql-clientes.ts`). O cliente ENTROU: existe, está ligado
 * à empresa e agora tem `is_customer`. O que não existe é o código, e sem esta
 * conferência ninguém saberia — a carga diz "aplicado", a contagem fecha, e a
 * ausência só apareceria no dia em que alguém procurasse o cliente pelo número
 * que o Softlux usa.
 *
 * E confere uma segunda coisa, que é a que quase passou batido: quando o parceiro
 * é reaproveitado pelo DOCUMENTO, o cadastro do dump inteiro é descartado — nome,
 * endereço, telefone, IE. É o "aditivo" funcionando (quem está no banco vence),
 * mas é um cadastro que o operador acha que importou e não importou. Comparar o
 * nome que ficou com o nome que veio nomeia esses casos SEMPRE, e não só quando o
 * código também se perde.
 *
 * A consulta roda na MESMA conexão que declarou a empresa, e não pelo pool:
 * `app.current_tenant` é de sessão, e `partner_tenant` tem FORCE RLS — noutra
 * conexão a leitura voltaria vazia e a conferência acusaria que TODOS os códigos
 * se perderam.
 */
async function conferirDepois(
  pool: import('pg').Pool,
  empresa: string,
  parceiros: readonly { codigo: string; legalName: string }[],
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
    const { rows } = await conexao.query<{ code: string; legal_name: string }>(
      `SELECT pt.code, p.legal_name
       FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id
       WHERE pt.tenant_id = $1 AND pt.code = ANY($2::text[])`,
      [alvo, parceiros.map((p) => p.codigo)],
    )
    const nomeGravado = new Map(rows.map((r) => [r.code, r.legal_name]))
    const perdidos = parceiros.filter((p) => !nomeGravado.has(p.codigo))
    const absorvidos = parceiros.filter((p) => {
      const gravado = nomeGravado.get(p.codigo)
      return gravado !== undefined && gravado !== p.legalName
    })

    if (perdidos.length === 0 && absorvidos.length === 0) {
      aviso(
        `conferido: os ${parceiros.length} códigos estão em partner_tenant, com o nome do dump.`,
      )
      return
    }

    if (absorvidos.length > 0) {
      aviso(
        `\nATENÇÃO — ${absorvidos.length} cadastro(s) foram ABSORVIDOS por um parceiro que já ` +
          'existia com o mesmo documento. O que está no banco venceu, e o cadastro do dump ' +
          '(nome, endereço, telefone) foi descartado:',
      )
      for (const p of absorvidos) {
        aviso(
          `  Cli_Codigo ${p.codigo}: veio "${p.legalName}", ficou "${nomeGravado.get(p.codigo)}"`,
        )
      }
      aviso('  Se o documento estiver certo, são a mesma pessoa. Se não, um dos dois está errado.')
    }

    if (perdidos.length > 0) {
      aviso(
        `\nATENÇÃO — ${perdidos.length} cliente(s) entraram SEM o Cli_Codigo. O parceiro já tinha ` +
          'vínculo com esta empresa sob outro código, e `partner_tenant` guarda um só:',
      )
      for (const p of perdidos) aviso(`  Cli_Codigo ${p.codigo} — ${p.legalName}`)
      aviso('  Eles existem e são clientes; o que falta é achá-los pelo número do Softlux.')
    }
  } finally {
    conexao.release()
  }
}

export async function principal(argv: readonly string[]): Promise<number> {
  const opcoes = lerArgumentos(argv)
  if (!opcoes.empresa) {
    throw new Error(
      '--empresa é obrigatório: é o `tenants.code` que recebe os clientes. Sem ele não há ' +
        'padrão razoável — carregar 9 mil cadastros na empresa errada não dá erro, dá dado.',
    )
  }

  const caminho = acharDumpDeClientes(opcoes.dump)
  const dump = lerDumpDeClientes(caminho)
  aviso(`dump: ${dump.arquivo}`)
  aviso(`empresa: ${opcoes.empresa}`)
  aviso(`colunas: ${dump.colunas.length} · linhas: ${dump.clientes.length}`)

  // A conferência vem ANTES da tradução, como no RBAC: mapa e dump separados
  // produzem uma carga que roda inteira e grava campo em branco sem avisar.
  const problemas = conferirDump(dump.colunas)
  if (problemas.length > 0) {
    aviso('\nO MAPA NÃO BATE COM O DUMP — nada foi gerado:')
    for (const p of problemas) aviso(`  ${p.coluna}: ${p.queixa}`)
    aviso('\nExporte o dump com a receita do `LEIA-ME.md`, ou corrija `mapa-clientes.ts`.')
    return 1
  }

  const { parceiros, relatorio } = traduzirClientes(dump)
  relatar(relatorio, opcoes.amostra)

  if (opcoes.soRelatorio) return 0
  if (parceiros.length === 0) {
    aviso('\nNenhuma linha importável — nada a gerar.')
    return 1
  }

  const sql = gerarSqlDeClientes(parceiros, {
    empresa: opcoes.empresa,
    fonte: dump.arquivo,
    linhas: relatorio.linhas,
    importaveis: relatorio.importaveis,
    rejeitadas: relatorio.rejeitadas.length,
    colunasSemDestino: relatorio.colunasSemDestino.length,
    documentosRepetidos: relatorio.documentosRepetidos.length,
    valoresRecusados: relatorio.recusados.length,
  })

  if (opcoes.aplicar) {
    // Import dinâmico pelo mesmo motivo de `onboarding.ts`: gerar SQL e ler o
    // relatório não devem exigir banco nenhum, e é isso que deixa o autoteste
    // rodar sem Docker.
    const { Pool } = await import('pg')
    const { urlDoBanco } = await import('../../src/core/db/ambiente.ts')
    // Dono do schema. `partner_tenant` tem FORCE RLS e a política vale para ele
    // também — quem declara a empresa é o `set_config` do próprio arquivo.
    const pool = new Pool({ connectionString: urlDoBanco('migracao') })
    try {
      await pool.query(sql)
      aviso(`\naplicado: ${parceiros.length} cliente(s) oferecidos à empresa ${opcoes.empresa}.`)
      await conferirDepois(pool, opcoes.empresa, parceiros)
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
  process.argv[1]?.endsWith('negocio.ts') === true

if (executando) {
  principal(process.argv.slice(2))
    .then((codigo) => process.exit(codigo))
    .catch((erro: unknown) => {
      aviso(`\n${erro instanceof Error ? erro.message : String(erro)}`)
      process.exit(1)
    })
}
