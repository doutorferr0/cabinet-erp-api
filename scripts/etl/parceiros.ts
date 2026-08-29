/**
 * ETL de negócio, fase 4 — FORNECEDOR e PROFISSIONAL viram parceiro do Cabinet.
 *
 * ```
 * node scripts/etl/parceiros.ts --tipo fornecedor   --dump fornecedores.csv  --empresa VERTZ --relatorio
 * node scripts/etl/parceiros.ts --tipo profissional --dump profissionais.csv --empresa VERTZ > profissionais.sql
 * node scripts/etl/parceiros.ts --tipo fornecedor   --dump fornecedores.csv  --empresa VERTZ --aplicar
 * ```
 *
 * Irmão de `negocio.ts` (fase 2, cliente), e separado dele porque as fontes são
 * outras — não porque o destino seja. O destino é o MESMO par de tabelas, e é
 * disso que sai o ganho: o parceiro que a fase 2 criou como cliente é
 * REAPROVEITADO aqui pelo documento, e ganha a flag do papel novo em vez de um
 * segundo cadastro.
 *
 * Um `--tipo` em vez de dois scripts porque a diferença entre eles é DADO
 * (`perfil-fornecedor.ts`, `perfil-profissional.ts`) e não comportamento: o
 * mesmo leitor, o mesmo tradutor, o mesmo carregador. Dois arquivos divergiriam
 * na primeira correção feita num só.
 *
 * ## A ORDEM importa, e o script não a impõe
 *
 * Cliente (fase 2) → fornecedor → profissional é a ordem em que a operação de
 * fato conhece o cadastro, mas qualquer ordem funciona: as duas portas de procura
 * de `sql-parceiros.ts` reconhecem quem já entrou, venha ele de onde vier. O que
 * MUDA com a ordem é qual cadastro fica no banco quando o mesmo documento aparece
 * duas vezes — o primeiro vence, e o `--aplicar` nomeia cada absorção.
 *
 * ## O relatório sai no `stderr`, como nas fases 1, 2 e 3
 *
 * Para `node scripts/etl/parceiros.ts … > fornecedores.sql` produzir um `.sql`
 * que roda, e não um `.sql` com prosa no meio.
 *
 * ## O que ele NÃO faz
 *
 * - **Não cria empresa.** `--empresa` é o `code` de um `tenants` que já existe;
 *   se não existe, o SQL para com `RAISE`.
 * - **Não liga o profissional ao cliente que ele indicou.** Isso é
 *   `especificador.ts`, que roda DEPOIS destes dois e lê o dump de CLIENTE.
 * - **Não traz produto, variante, preço, venda nem estoque.**
 * - **Não desfaz.** Aditivo em todos os sentidos: não reescreve parceiro que
 *   existe, não remove nada, não desativa quem sumiu do dump.
 */

import { writeFileSync } from 'node:fs'
import { acharDump, lerDumpDeParceiros, type PerfilDeLeitura } from './legado-parceiros.ts'
import {
  conferirDump,
  type PerfilDeMapa,
  type RelatorioDeParceiros,
  traduzirParceiros,
} from './mapa-parceiros.ts'
import { LEITURA_DE_FORNECEDOR, PERFIL_FORNECEDOR } from './perfil-fornecedor.ts'
import { LEITURA_DE_PROFISSIONAL, PERFIL_PROFISSIONAL } from './perfil-profissional.ts'
import { gerarSqlDeParceiros } from './sql-parceiros.ts'

/** Os dois tipos que esta fase carrega, com o par leitura+mapa de cada um. */
const TIPOS = new Map<string, { leitura: PerfilDeLeitura; mapa: PerfilDeMapa }>([
  ['fornecedor', { leitura: LEITURA_DE_FORNECEDOR, mapa: PERFIL_FORNECEDOR }],
  ['profissional', { leitura: LEITURA_DE_PROFISSIONAL, mapa: PERFIL_PROFISSIONAL }],
])

type Opcoes = {
  tipo?: string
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
    else if (arg === '--tipo') opcoes.tipo = valorDe(arg, argv[++i])
    else if (arg === '--dump') opcoes.dump = valorDe(arg, argv[++i])
    else if (arg === '--empresa') opcoes.empresa = valorDe(arg, argv[++i])
    else if (arg === '--saida') opcoes.saida = valorDe(arg, argv[++i])
    else if (arg === '--amostra') opcoes.amostra = Number(valorDe(arg, argv[++i]))
    else if (arg === '--ajuda' || arg === '-h') {
      console.error(
        [
          'node scripts/etl/parceiros.ts --tipo <t> --dump <arq.csv> --empresa <code> [opções]',
          `  --tipo <t>       ${[...TIPOS.keys()].join(' | ')}`,
          '  --dump <arq>     o CSV do cadastro (ou a variável do tipo escolhido)',
          '  --empresa <code> `tenants.code` que recebe o cadastro',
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

function relatar(r: RelatorioDeParceiros, perfil: PerfilDeMapa, amostra: number): void {
  aviso(
    `\nlinhas: ${r.linhas} · importáveis: ${r.importaveis} · rejeitadas: ${r.rejeitadas.length}`,
  )
  aviso(`vínculos ativos: ${r.ativos.ativos} · inativos: ${r.ativos.inativos}`)

  // A LISTA DE REJEIÇÃO POR LINHA, com o motivo. Ela vem primeiro porque é a
  // única parte do relatório que fala de dado que NÃO vai entrar: tudo o mais
  // descreve o que entra. Enterrada no fim, ninguém a leria.
  if (r.rejeitadas.length > 0) {
    aviso('\nlinhas REJEITADAS (não entram; nada delas entra pela metade):')
    amostrar(
      r.rejeitadas,
      amostra,
      (x) => `linha ${x.linha}, ${perfil.ancora} ${x.codigo}: ${x.motivo}`,
    )
  }

  if (perfil.colunaTipoPessoa) {
    aviso(
      `\ntipo de pessoa (${perfil.colunaTipoPessoa}): ${r.pessoa.individual} física · ` +
        `${r.pessoa.company} jurídica · ${r.pessoa.semTipo} sem tipo`,
    )
  }
  if (r.ieSemTipoDePessoa > 0) {
    aviso(
      `  ${r.ieSemTipoDePessoa} IE/RG foram para \`state_registration\` por falta de tipo — ` +
        'ver `mapa-parceiros.ts`',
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
  if (r.documentos.sem > 0) {
    aviso(
      '  Quem entra SEM documento não pode ser reconhecido pela segunda porta de procura: se a' +
        '\n  mesma pessoa já estiver no banco por outro papel, este cadastro vira um SEGUNDO.' +
        '\n  `uq_partners_document` é parcial, então eles não colidem entre si.',
    )
  }
  if (r.divergenciaDePessoa.length > 0) {
    aviso(
      `  ${r.divergenciaDePessoa.length} cadastro(s) em que o tipo declarado e o tamanho do ` +
        'documento discordam. Vale o tipo — o documento NÃO decide (ver o contrato):',
    )
    amostrar(r.divergenciaDePessoa, amostra, (x) => `${x.codigo}: ${x.tipo} com ${x.documento}`)
  }
  if (r.documentosRepetidos.length > 0) {
    aviso(
      `\n${r.documentosRepetidos.length} documento(s) em mais de um ${perfil.ancora}. O primeiro ` +
        'fica com ele; os outros entram SEM documento, para alguém fundir pela tela:',
    )
    amostrar(r.documentosRepetidos, amostra, (x) => `${x.documento}: ${x.codigos.join(', ')}`)
  }

  if (r.nomeDeReserva.length > 0) {
    aviso(
      `\n${r.nomeDeReserva.length} cadastro(s) sem \`${perfil.colunasDeNome[0]}\`: o nome veio da ` +
        'coluna de reserva. Entram — o que não entraria é um parceiro sem nome nenhum:',
    )
    amostrar(
      r.nomeDeReserva,
      amostra,
      (x) => `${x.codigo}: ${x.coluna} = ${JSON.stringify(x.nome)}`,
    )
  }

  if (r.ativoDivergente.length > 0) {
    aviso(
      `\n${r.ativoDivergente.length} cadastro(s) em que as duas colunas de estado DISCORDAM. ` +
        `A carga usou \`${perfil.colunaSituacao}\`:`,
    )
    amostrar(
      r.ativoDivergente,
      amostra,
      (x) =>
        `${x.codigo}: ${perfil.colunaSituacao} = ${JSON.stringify(x.situacao)}, ` +
        `${perfil.conferenciaDeAtivo?.coluna ?? '?'} = ${JSON.stringify(x.conferencia)}`,
    )
  }

  if (r.recusados.length > 0) {
    // Agrupa por coluna, e não por motivo: o motivo carrega os tamanhos daquele
    // valor, então duas recusas da mesma coluna quase nunca têm o texto igual.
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
        (x) => `${perfil.ancora} ${x.codigo}: ${JSON.stringify(x.valor)} — ${x.motivo}`,
      )
    }
  }

  if (r.inventario.size > 0) {
    aviso('\nINVENTÁRIO — as perguntas que só o dado responde:')
    for (const [coluna, balde] of r.inventario) {
      const ordenados = [...balde.valores.entries()].sort((a, b) => b[1] - a[1])
      aviso(`  ${coluna} — ${ordenados.length} valor(es) distinto(s)`)
      aviso(`    (${balde.motivo})`)
      amostrar(ordenados, amostra, ([valor, quantas]) => `${JSON.stringify(valor)} × ${quantas}`)
    }
  }

  aviso(`\ncolunas do dump SEM destino no Cabinet: ${r.colunasSemDestino.length}`)
  aviso(`  (o inventário do cadastro de ${perfil.rotulo} que ainda falta construir)`)
  for (const c of r.colunasSemDestino) aviso(`  ${c.coluna.padEnd(26)} ${c.motivo}`)

  if (r.colunasDesconhecidas.length > 0) {
    aviso(`\ncolunas que o mapa NUNCA VIU: ${r.colunasDesconhecidas.length}`)
    aviso('  Ou o Softlux ganhou coluna, ou a exportação mudou. Decida antes de confiar na carga:')
    for (const c of r.colunasDesconhecidas) aviso(`  ${c}`)
  }

  if (r.camposSemFonte.length > 0) {
    aviso(
      `\ncampos de \`partners\` que o dump de ${perfil.rotulo} não alimenta: ` +
        `${r.camposSemFonte.length}`,
    )
    for (const c of r.camposSemFonte) aviso(`  ${c}`)
  }
}

/**
 * Depois de aplicar, confere quais códigos de fato POUSARAM como vínculo.
 *
 * `partner_tenant` tem UMA coluna `code` por `(empresa, parceiro)`. Quando o
 * parceiro foi reaproveitado pelo documento e já tinha vínculo com esta empresa
 * sob outro código — o `Cli_Codigo` que a fase 2 gravou —, o código do fornecedor
 * não tem onde entrar. O parceiro ENTROU: existe, está ligado à empresa e agora
 * tem a flag do papel. O que não existe é o código, e sem esta conferência
 * ninguém saberia: a carga diz "aplicado", a contagem fecha, e a ausência só
 * apareceria no dia em que alguém procurasse pelo número do Softlux.
 *
 * **Nesta fase o caso deixa de ser exceção e vira o normal**, porque a fase 2 já
 * passou: todo fornecedor que também é cliente cai aqui. Não é defeito — é o
 * padrão Party/Role funcionando —, mas é a diferença entre uma lista lida agora e
 * uma busca frustrada daqui a meses.
 *
 * A consulta roda na MESMA conexão que declarou a empresa, e não pelo pool:
 * `app.current_tenant` é de sessão, e `partner_tenant` tem FORCE RLS — noutra
 * conexão a leitura voltaria vazia e a conferência acusaria que TODOS os códigos
 * se perderam.
 */
async function conferirDepois(
  pool: import('pg').Pool,
  empresa: string,
  perfil: PerfilDeMapa,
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
      // O recorte por PAPEL é o mesmo da primeira porta de `sql-parceiros.ts`:
      // dois parceiros podem dividir o `code` nesta empresa (um fornecedor e um
      // profissional de mesmo número), e sem ele a conferência leria o nome do
      // outro e acusaria absorção que não houve.
      `SELECT pt.code, p.legal_name
       FROM partner_tenant pt
       JOIN partners p ON p.id = pt.partner_id
       WHERE pt.tenant_id = $1 AND pt.code = ANY($2::text[]) AND p.${perfil.papel}`,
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
          `  ${perfil.ancora} ${p.codigo}: veio "${p.legalName}", ficou "${nomeGravado.get(p.codigo)}"`,
        )
      }
      aviso('  Se o documento estiver certo, são a mesma pessoa. Se não, um dos dois está errado.')
    }

    if (perdidos.length > 0) {
      aviso(
        `\nATENÇÃO — ${perdidos.length} cadastro(s) entraram SEM o ${perfil.ancora}. O parceiro ` +
          'já tinha vínculo com esta empresa sob outro código, e `partner_tenant` guarda um só:',
      )
      for (const p of perdidos) aviso(`  ${perfil.ancora} ${p.codigo} — ${p.legalName}`)
      aviso(
        `  Eles existem e têm \`${perfil.papel}\`; o que falta é achá-los pelo número do Softlux.`,
      )
    }
  } finally {
    conexao.release()
  }
}

export async function principal(argv: readonly string[]): Promise<number> {
  const opcoes = lerArgumentos(argv)
  const escolhido = opcoes.tipo ? TIPOS.get(opcoes.tipo) : undefined
  if (!escolhido) {
    throw new Error(
      `--tipo é obrigatório e precisa ser um de: ${[...TIPOS.keys()].join(', ')}. ` +
        'Cada um lê um dump diferente e acende uma flag de papel diferente.',
    )
  }
  if (!opcoes.empresa) {
    throw new Error(
      '--empresa é obrigatório: é o `tenants.code` que recebe o cadastro. Sem ele não há ' +
        'padrão razoável — carregar na empresa errada não dá erro, dá dado.',
    )
  }

  const { leitura, mapa } = escolhido
  const caminho = acharDump(leitura, opcoes.dump)
  const dump = lerDumpDeParceiros(caminho, leitura)
  aviso(`tipo: ${mapa.rotulo} (acende partners.${mapa.papel})`)
  aviso(`dump: ${dump.arquivo}`)
  aviso(`empresa: ${opcoes.empresa}`)
  aviso(`colunas: ${dump.colunas.length} · linhas: ${dump.linhas.length}`)

  // A conferência vem ANTES da tradução, como nas fases 1 e 2: mapa e dump
  // separados produzem uma carga que roda inteira e grava campo em branco sem
  // avisar — a falha mais cara daqui, porque o SQL roda e o relatório fecha.
  const problemas = conferirDump(dump.colunas, mapa)
  if (problemas.length > 0) {
    aviso('\nO MAPA NÃO BATE COM O DUMP — nada foi gerado:')
    for (const p of problemas) aviso(`  ${p.coluna}: ${p.queixa}`)
    aviso(`\nExporte com a receita do \`LEIA-ME.md\`, ou corrija \`perfil-${mapa.rotulo}.ts\`.`)
    return 1
  }

  const { parceiros, relatorio } = traduzirParceiros(dump, mapa)
  relatar(relatorio, mapa, opcoes.amostra)

  if (opcoes.soRelatorio) return 0
  if (parceiros.length === 0) {
    aviso('\nNenhuma linha importável — nada a gerar.')
    return 1
  }

  const sql = gerarSqlDeParceiros(parceiros, mapa, {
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
    // Import dinâmico pelo mesmo motivo de `onboarding.ts` e `negocio.ts`: gerar
    // SQL e ler o relatório não devem exigir banco nenhum, e é isso que deixa o
    // autoteste rodar sem Docker.
    const { Pool } = await import('pg')
    const { urlDoBanco } = await import('../../src/core/db/ambiente.ts')
    // Dono do schema. `partner_tenant` tem FORCE RLS e a política vale para ele
    // também — quem declara a empresa é o `set_config` do próprio arquivo.
    const pool = new Pool({ connectionString: urlDoBanco('migracao') })
    try {
      await pool.query(sql)
      aviso(
        `\naplicado: ${parceiros.length} ${mapa.rotulo}(es) oferecidos à empresa ${opcoes.empresa}.`,
      )
      await conferirDepois(pool, opcoes.empresa, mapa, parceiros)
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
  process.argv[1]?.endsWith('parceiros.ts') === true

if (executando) {
  principal(process.argv.slice(2))
    .then((codigo) => process.exit(codigo))
    .catch((erro: unknown) => {
      aviso(`\n${erro instanceof Error ? erro.message : String(erro)}`)
      process.exit(1)
    })
}
