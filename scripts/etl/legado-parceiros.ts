/**
 * ESTÁGIO 1 — EXTRAIR. Os dumps de NEGÓCIO da fase 4, que não são versionados.
 *
 * Irmão de `legado-clientes.ts`, e ele não foi tocado: a fase 2 lê `Clientes` e
 * continua lendo `Clientes` do mesmo jeito. O que muda aqui é que a fase 4 tem
 * DUAS fontes com a mesma forma — `fornecedor` (868 linhas) e `Indicacoes`
 * (1.316) —, e um leitor por tabela seriam duas cópias do mesmo arquivo com o
 * nome da coluna âncora trocado.
 *
 * Então a âncora vira PARÂMETRO e o leitor é um só. A diferença entre as duas
 * fontes é dado (`PerfilDeLeitura`), não um `if` no meio da leitura — a mesma
 * regra que `mapa-clientes.ts` aplica ao mapa de colunas.
 *
 * ## O que NÃO muda, porque é do formato e o formato é o mesmo
 *
 * As três armadilhas do dialeto continuam valendo (BOM, `;` como separador,
 * campo vazio que não é `-`), mais a quarta que a fase 2 pagou: **texto livre
 * digitado por gente**. `for_obs` é `text` no Softlux — a mesma caixa de
 * observação que `Cli_OBS`, com dez anos de ponto-e-vírgula e quebra de linha
 * dentro. A receita de exportação carrega o `REPLACE` por isso.
 *
 * `Indicacoes` **não tem coluna `text`**: as 40 colunas são `int`, `char`,
 * `varchar` e `nvarchar` curtos. O `REPLACE` continua na receita mesmo assim,
 * sobre as colunas de texto livre que sobraram (`Ind_vinculo`, `Ind_profissao`),
 * porque "o campo é curto" não é o mesmo que "o campo não aceita `;`" — e o
 * custo de descobrir a diferença é uma carga desalinhada em toda coluna à
 * direita.
 *
 * ## A guarda de forma da âncora é o que diagnostica
 *
 * `For_codigo` e `Ind_codigo` são `int NOT NULL` no legado, como `Cli_Codigo`.
 * Primeiro campo que não é número quer dizer que a linha não é o começo de um
 * registro — é a CAUDA de um texto livre partido por quebra de linha. Ela vem
 * ANTES da contagem de campos porque é a que EXPLICA: "31 campos para 58
 * colunas" não conta a ninguém que o problema está numa observação.
 *
 * Sozinha não basta, e a fase 2 mediu isso: cauda que começa por dígito (o `15`
 * de "desconto de\n15") passa por aqui, e quem a pega é a contagem. As duas
 * juntas fecham o buraco; qualquer uma sozinha deixa metade dele aberto.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LinhaCsv } from './fonte.ts'

/** O que distingue uma fonte da outra na LEITURA. O resto é o mesmo arquivo. */
export type PerfilDeLeitura = {
  /** Como o dump se chama para o operador (`fornecedor`, `profissional`). */
  rotulo: string
  /** A coluna âncora — `int NOT NULL` no legado, e o `code` do vínculo aqui. */
  ancora: string
  /**
   * A variável de ambiente que aponta o arquivo, quando não vem por `--dump`.
   *
   * Uma por fonte, e não uma só: quem exporta os dois dumps na mesma sessão de
   * terminal apontaria a variável única para o último e carregaria fornecedor
   * como profissional — sem erro, porque as duas leituras têm a mesma forma.
   */
  variavel: string
  /** As colunas de texto livre que o `REPLACE` da receita tem de limpar. */
  textoLivre: readonly string[]
}

/** Uma linha do dump, com o número da linha no arquivo para o relatório apontar. */
export type LinhaDoLegado = {
  /** O valor da coluna âncora. Ver `PerfilDeLeitura`. */
  codigo: string
  /** Linha no arquivo (1 é o cabeçalho), para a queixa dizer onde olhar. */
  linha: number
  campos: LinhaCsv
}

export type DumpDeParceiros = {
  arquivo: string
  perfil: PerfilDeLeitura
  /** O cabeçalho, na ordem em que veio — é contra ele que o mapa é conferido. */
  colunas: readonly string[]
  linhas: readonly LinhaDoLegado[]
}

/**
 * Resolve o arquivo do dump, ou explica como produzi-lo.
 *
 * Sem descoberta automática, pelo mesmo motivo da fase 2: a fonte do RBAC é
 * versionada e só existe num lugar, então procurar o vizinho de disco é seguro.
 * Um arquivo com dado pessoal não se adivinha — quem roda diz onde está.
 */
export function acharDump(perfil: PerfilDeLeitura, informado?: string): string {
  const explicito = informado ?? process.env[perfil.variavel]
  if (!explicito) {
    throw new Error(
      `Não sei onde está o dump de ${perfil.rotulo}, e não vou procurar: ele tem dado de ` +
        'pessoa e não é versionado.\n' +
        `Aponte com \`--dump <arquivo.csv>\` ou \`${perfil.variavel}=<arquivo.csv>\`.\n` +
        'A receita de exportação está em `scripts/etl/LEIA-ME.md`, seção "Fase 4".',
    )
  }
  const caminho = resolve(explicito)
  if (!existsSync(caminho) || !statSync(caminho).isFile()) {
    throw new Error(`Não achei o arquivo do dump: ${caminho}`)
  }
  return caminho
}

/**
 * Lê o dump e devolve as linhas com as colunas nomeadas.
 *
 * **Toda linha tem de ter EXATAMENTE a contagem do cabeçalho.** É mais estrito
 * que `fonte.ts`, e de propósito: lá, linha curta é tolerada porque o dump de
 * configuração tem linhas assim e recusá-las custaria a configuração inteira por
 * um detalhe do exportador. Aqui a fonte é uma consulta que ESTE repositório
 * escreve, com as colunas nomeadas uma a uma — linha curta não é detalhe de
 * exportação, é um registro partido ao meio.
 */
export function lerDumpDeParceiros(caminho: string, perfil: PerfilDeLeitura): DumpDeParceiros {
  const bruto = readFileSync(caminho, 'utf8').replace(/^﻿/, '')
  const linhasBrutas = bruto.split(/\r?\n/)

  const cabecalho = linhasBrutas[0]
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
    throw new Error(`Coluna repetida no cabeçalho: ${[...new Set(repetidas)].join(', ')}`)
  }

  // A âncora tem de ser a PRIMEIRA coluna, e não só existir: a guarda de forma
  // lê `campos[0]`, e a receita ordena por ela. Um dump com as colunas noutra
  // ordem passaria pela guarda lendo o primeiro campo como se fosse o código —
  // e um `For_Sigla` vazio não é número, então a carga inteira seria recusada
  // com uma mensagem falando de quebra de linha que não existe.
  if (colunas[0] !== perfil.ancora) {
    throw new Error(
      `A primeira coluna de ${caminho} é \`${colunas[0]}\`, e o ETL de ${perfil.rotulo} ` +
        `espera \`${perfil.ancora}\`. Use a consulta de \`scripts/etl/amostra/\` sem trocar ` +
        'a ordem das colunas — a âncora é lida por posição na guarda de forma.',
    )
  }

  const linhas: LinhaDoLegado[] = []
  for (let i = 1; i < linhasBrutas.length; i++) {
    const linha = linhasBrutas[i]
    if (linha === undefined || linha.trim() === '') continue
    const campos = linha.split(';')
    const codigo = (campos[0] ?? '').trim()

    if (!/^\d+$/.test(codigo)) {
      throw new Error(
        `${caminho}, linha ${i + 1}: o primeiro campo é ${JSON.stringify(codigo.slice(0, 40))}, ` +
          `que não é um \`${perfil.ancora}\`. Provável quebra de linha dentro de ` +
          `${perfil.textoLivre.map((c) => `\`${c}\``).join(' ou ')} — o dump precisa do ` +
          '`REPLACE` da receita (`LEIA-ME.md`, seção "Fase 4").',
      )
    }

    if (campos.length !== colunas.length) {
      const diagnostico =
        campos.length > colunas.length
          ? 'Ou o `REPLACE` da receita não foi aplicado, ou um valor tem `;` dentro — a linha ' +
            'inteira está desalinhada depois dele.'
          : 'Provável quebra de linha dentro de um valor: este é o começo de um registro que ' +
            'foi partido em dois. Aceitá-lo gravaria o parceiro com todas as colunas ' +
            'seguintes em branco.'
      throw new Error(
        `${caminho}, linha ${i + 1} (${perfil.ancora} ${codigo}): ${campos.length} campos ` +
          `para ${colunas.length} colunas. ${diagnostico} ` +
          'Ver `LEIA-ME.md`, seção "Fase 4".',
      )
    }

    // `campos.length === colunas.length` é garantido acima; o `?? ''` é só o que
    // o `noUncheckedIndexedAccess` exige, não uma rede para linha curta.
    const registro = Object.fromEntries(
      colunas.map((c, j) => [c, (campos[j] ?? '').trim()]),
    ) as LinhaCsv
    linhas.push({ codigo, linha: i + 1, campos: registro })
  }

  return { arquivo: caminho, perfil, colunas, linhas }
}
