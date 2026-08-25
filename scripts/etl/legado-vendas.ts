/**
 * ESTÁGIO 1 — EXTRAIR. O HISTÓRICO: 34.136 documentos e 549.830 itens.
 *
 * A fase 2 (`legado-clientes.ts`) leu um cadastro: uma linha, uma pessoa, e a
 * linha basta para decidir se entra. Aqui a unidade não é a linha — é o
 * DOCUMENTO, que vive em três arquivos: `Venda` (cabeçalho), `VendaAmbiente`
 * (144.674) e `VendaProduto` (549.830). Um orçamento sem os itens dele não é meio
 * orçamento: é um total sem o que o justifique, e o impresso sai em branco sob um
 * número que o cliente reconhece.
 *
 * Por isso este arquivo lê os três e os COSTURA por `Ven_CodigoPre` antes de
 * qualquer tradução. O que não costura é dito em voz alta em `mapa-vendas.ts` —
 * item cujo documento não veio no dump é item órfão, e ele não some calado.
 *
 * ## As armadilhas do dialeto, e a que só aparece aqui
 *
 * As três da fase 1 continuam (BOM, `;`, campo vazio) e a quarta da fase 2
 * também — texto livre digitado por gente. Ela chega em quatro colunas em vez de
 * uma: `Ven_DescricaoVenda`, `VenAmb_Descricao`, `VenPro_aplicacao` e
 * `VenPro_Obs`, que é `ntext` como o `Cli_OBS` era. O remédio é o mesmo e mora na
 * ORIGEM: o `REPLACE` da receita (`amostra/consulta-vendas.sql`) tira `;` e
 * quebra de linha antes de o arquivo existir. Quando a linha chega partida, o
 * dano já foi feito e não há como saber onde o valor terminava.
 *
 * ## A que é NOVA: a chave não é a primeira coluna
 *
 * Em `Clientes`, `Cli_Codigo` é a coluna 1, e a fase 2 usa isso para farejar a
 * cauda de uma observação partida: primeiro campo que não é número quer dizer que
 * a linha não é o começo de um registro. Em `VendaProduto` a chave
 * (`Ven_CodigoPre`) é a coluna 4, e em `VendaAmbiente` é a 2 — a receita exporta
 * na ordem do catálogo, que é a ordem em que a tabela foi crescendo ao longo de
 * onze anos, e não a ordem que seria conveniente.
 *
 * Então a guarda de forma é pela coluna NOMEADA, achada no cabeçalho. Ela perde
 * um pouco do poder de diagnóstico da versão posicional (uma cauda que caia com a
 * contagem certa e um número naquele índice passaria), e a contagem exata de
 * campos continua sendo a rede embaixo — as duas juntas cobrem o que cada uma
 * sozinha deixa passar, que é exatamente o arranjo que a fase 2 descreve.
 *
 * ## `float` que é chave, e o zero à direita
 *
 * `Ven_CodigoPre` é `float(53)` no SQL Server e vale um inteiro em todas as
 * 34.136 linhas — é a PK. O SSMS o exporta ora `31245`, ora `31245.0`, conforme a
 * configuração de quem exportou, e as duas grafias são o MESMO documento. Se uma
 * chegar no cabeçalho e a outra nos itens, a costura falha inteira e o relatório
 * diz "34 mil documentos sem item", que é a mentira mais cara que este arquivo
 * pode contar. `chaveDeDocumento` normaliza as duas para a mesma string, e recusa
 * o que não for inteiro — `31245.5` não é um `Ven_CodigoPre` e arredondá-lo
 * juntaria dois documentos num só.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LinhaCsv } from './fonte.ts'

/** Uma linha de qualquer um dos três arquivos, com o endereço para a queixa. */
export type LinhaDoLegado = {
  /** `Ven_CodigoPre` normalizado. É por ele que os três arquivos se costuram. */
  chave: string
  /** Linha no arquivo (1 é o cabeçalho), para a queixa dizer onde olhar. */
  linha: number
  campos: LinhaCsv
}

export type DumpDoLegado = {
  arquivo: string
  /** O cabeçalho, na ordem em que veio — é contra ele que o mapa é conferido. */
  colunas: readonly string[]
  linhas: readonly LinhaDoLegado[]
}

/** Os três arquivos que formam o histórico. Nenhum deles é opcional. */
export type DumpDeVendas = {
  documentos: DumpDoLegado
  ambientes: DumpDoLegado
  itens: DumpDoLegado
}

/**
 * `31245`, `31245.0` e ` 31245 ` são o mesmo documento; `31245.5` não é nenhum.
 *
 * Devolve `null` no que não for inteiro, e quem chama decide se isso é uma cauda
 * de texto (recusa a leitura) ou um vínculo torto (rejeita a linha e segue).
 */
export function chaveDeDocumento(bruto: string): string | null {
  const valor = bruto.trim()
  if (valor === '') return null
  const casa = /^(\d+)(?:[.,]0+)?$/.exec(valor)
  return casa ? (casa[1] ?? null) : null
}

/**
 * Resolve o arquivo do dump, ou explica como produzi-lo.
 *
 * Sem descoberta automática, pela razão da fase 2 e por mais uma: o histórico
 * carrega o preço praticado com cada cliente ao longo de onze anos. Um dump que o
 * ETL "acha sozinho" é um dump que alguém deixou numa pasta e ninguém sabe de
 * quando é — e uma carga de dois arquivos de datas diferentes costura documento
 * de agosto com item de julho sem uma linha de erro.
 */
export function acharDump(qual: string, informado: string | undefined, variavel: string): string {
  const explicito = informado ?? process.env[variavel]
  if (!explicito) {
    throw new Error(
      `Não sei onde está o dump de ${qual}, e não vou procurar: ele é dado de operação e não ` +
        'é versionado.\n' +
        `Aponte com a bandeira correspondente ou com \`${variavel}=<arquivo.csv>\`.\n` +
        'A receita de exportação está em `scripts/etl/LEIA-ME.md`, seção "O histórico de venda".',
    )
  }
  const caminho = resolve(explicito)
  if (!existsSync(caminho) || !statSync(caminho).isFile()) {
    throw new Error(`Não achei o arquivo do dump de ${qual}: ${caminho}`)
  }
  return caminho
}

/**
 * Lê um dos três arquivos e devolve as linhas com as colunas nomeadas.
 *
 * `colunaChave` é o nome da coluna que carrega o `Ven_CodigoPre` naquele arquivo
 * — o mesmo dado com três posições diferentes, porque a exportação segue a ordem
 * do catálogo. Não achá-la no cabeçalho é motivo para parar antes de ler a
 * primeira linha: sem chave não há costura, e o resultado seria um histórico de
 * documentos vazios.
 *
 * **Toda linha tem de ter EXATAMENTE a contagem do cabeçalho**, como na fase 2 e
 * pelo mesmo motivo: a fonte é uma consulta que ESTE repositório escreve, com as
 * colunas nomeadas, então linha curta não é um detalhe do exportador — é um
 * registro partido ao meio por uma quebra de linha dentro de `VenPro_Obs`.
 */
export function lerDumpDoLegado(caminho: string, colunaChave: string): DumpDoLegado {
  const bruto = readFileSync(caminho, 'utf8').replace(/^﻿/, '')
  const linhas = bruto.split(/\r?\n/)

  const cabecalho = linhas[0]
  if (cabecalho === undefined || cabecalho.trim() === '') {
    throw new Error(`${caminho} está vazio.`)
  }
  if (cabecalho.includes('"')) {
    throw new Error(
      `O cabeçalho de ${caminho} tem aspas. Isso é o SSMS exportando no modo com citação — ` +
        'o mesmo de `docs/legado/schema/`, que sai `"coluna","coluna"`. Este dialeto não tem ' +
        'citação, então cada valor entraria com as aspas grudadas. Exporte com separador `;` ' +
        'e sem qualificador de texto (ver `LEIA-ME.md`).',
    )
  }
  if (!cabecalho.includes(';') && cabecalho.includes(',')) {
    throw new Error(
      `O cabeçalho de ${caminho} não tem \`;\` e tem \`,\`. O separador deste dialeto é o ` +
        'ponto-e-vírgula, porque a vírgula é o separador DECIMAL do dado brasileiro.',
    )
  }

  const colunas = cabecalho.split(';').map((c) => c.trim())
  const repetidas = colunas.filter((c, i) => colunas.indexOf(c) !== i)
  if (repetidas.length > 0) {
    // Acesso por nome devolveria sempre a última, calado. Melhor recusar.
    throw new Error(
      `Coluna repetida no cabeçalho de ${caminho}: ${[...new Set(repetidas)].join(', ')}`,
    )
  }

  const ondeEstaAChave = colunas.indexOf(colunaChave)
  if (ondeEstaAChave < 0) {
    throw new Error(
      `${caminho} não tem a coluna \`${colunaChave}\`, que é a chave do documento neste ` +
        'arquivo. Sem ela nada se costura com o cabeçalho, e a carga sairia com documentos ' +
        'vazios. Exporte com a receita do `LEIA-ME.md`.',
    )
  }

  const lidas: LinhaDoLegado[] = []
  for (let i = 1; i < linhas.length; i++) {
    const linha = linhas[i]
    if (linha === undefined || linha.trim() === '') continue
    const campos = linha.split(';')

    // A contagem vem PRIMEIRO aqui, ao contrário da fase 2, e a inversão é do
    // formato: lá a chave era a coluna 1, então o campo daquele índice existia
    // mesmo na linha mais partida. Aqui a chave pode ser a coluna 4 — numa cauda
    // de duas colunas, o índice 3 nem existe, e a guarda de forma leria
    // `undefined` e diagnosticaria "vazio" em vez de "linha partida".
    if (campos.length !== colunas.length) {
      const diagnostico =
        campos.length > colunas.length
          ? 'Ou o `REPLACE` da receita não foi aplicado nas colunas de texto livre, ou um valor ' +
            'tem `;` dentro — a linha inteira está desalinhada depois dele.'
          : 'Provável quebra de linha dentro de um valor: este é o começo (ou a cauda) de um ' +
            'registro partido em dois. Aceitá-lo gravaria o documento com as colunas seguintes ' +
            'em branco.'
      throw new Error(
        `${caminho}, linha ${i + 1}: ${campos.length} campos para ${colunas.length} colunas. ` +
          `${diagnostico} Ver \`LEIA-ME.md\`, seção "O histórico de venda".`,
      )
    }

    const chave = chaveDeDocumento(campos[ondeEstaAChave] ?? '')
    if (chave === null) {
      throw new Error(
        `${caminho}, linha ${i + 1}: \`${colunaChave}\` é ` +
          `${JSON.stringify((campos[ondeEstaAChave] ?? '').slice(0, 40))}, que não é um ` +
          '`Ven_CodigoPre` (inteiro). É a chave do documento e ela é `NOT NULL` na origem — ' +
          'provável quebra de linha numa coluna de texto livre.',
      )
    }

    // `campos.length === colunas.length` é garantido acima; o `?? ''` é só o que
    // o `noUncheckedIndexedAccess` exige, não uma rede para linha curta.
    const registro = Object.fromEntries(
      colunas.map((c, j) => [c, (campos[j] ?? '').trim()]),
    ) as LinhaCsv
    lidas.push({ chave, linha: i + 1, campos: registro })
  }

  return { arquivo: caminho, colunas, linhas: lidas }
}

/** Agrupa as linhas de um satélite pelo documento a que pertencem. */
export function agruparPorDocumento(
  dump: DumpDoLegado,
): ReadonlyMap<string, readonly LinhaDoLegado[]> {
  const porChave = new Map<string, LinhaDoLegado[]>()
  for (const linha of dump.linhas) {
    const lista = porChave.get(linha.chave) ?? []
    lista.push(linha)
    porChave.set(linha.chave, lista)
  }
  return porChave
}
