/**
 * ESTÁGIO 1 — EXTRAIR. O dump de NEGÓCIO, que não é versionado e não pode ser.
 *
 * A fase 1 (RBAC) lê `cabinet-erp-web/docs/legado/config/`: doze CSVs de
 * CONFIGURAÇÃO, extraídos uma vez em 2026-08-11, revisados, versionados e desde
 * então imóveis. Grupo de usuário e item de menu são o desenho do sistema, não a
 * operação dele — cabem num repositório público sem nenhum problema.
 *
 * **Cliente é outra coisa.** São 9.322 linhas com nome, CPF, endereço, telefone,
 * data de nascimento e o nome do cônjuge de gente real. Isso não entra em
 * repositório nenhum, nem privado: um `git clone` a espalha para toda máquina que
 * já teve acesso, e `git` não esquece. O dump de negócio **vive fora da árvore**,
 * chega por caminho explícito, e o que o repositório guarda é uma AMOSTRA
 * fabricada (`amostra/clientes.csv`) que exercita as armadilhas sem conter
 * ninguém.
 *
 * ## Por que este arquivo lê CSV em vez de chamar `fonte.ts`
 *
 * `lerCsv` de `fonte.ts` resolve o caminho como `<base>/config/<nome>` — ela sabe
 * ler o que está DENTRO de `docs/legado`, que é exatamente onde o dump de negócio
 * não pode estar. Fazer o usuário criar uma pasta `config/` só para satisfazer a
 * assinatura seria moldar a operação ao código.
 *
 * O que se repete aqui são as três armadilhas do dialeto (BOM, `;`, campo vazio),
 * porque elas são do FORMATO e o formato é o mesmo. O que muda é uma quarta, que
 * a configuração não tinha: **texto livre digitado por gente**.
 *
 * ## A quarta armadilha: `Cli_OBS` é ntext e o dialeto não tem escape
 *
 * O dump de configuração não tem aspas nem `;` dentro de valor — foi conferido
 * campo a campo. Um cadastro de cliente tem: a observação é caixa de texto livre,
 * e em dez anos de uso ela juntou ponto-e-vírgula, aspas e quebra de linha.
 *
 * Três decisões, e as três estão no `LEIA-ME.md` como parte do formato:
 *
 * 1. **`;` e quebra de linha saem na ORIGEM**, pelo `REPLACE` que a receita de
 *    exportação carrega. Não dá para consertar aqui: quando a linha chega, o dano
 *    já foi feito e não há como saber onde o valor terminava.
 * 2. **Aspa é um byte comum**, não delimitador. `fonte.ts` recusa arquivo com
 *    aspas justamente para avisar que não sabe interpretá-las; aqui não há o que
 *    interpretar — o dialeto não tem citação, então `"` num nome é só `"`.
 * 3. **Cabeçalho com aspas ou com vírgula é RECUSADO.** É o sinal de que o
 *    SSMS exportou no outro modo (o de `docs/legado/schema/`, que sai
 *    `"coluna","coluna"`). Sem essa guarda, cada valor entraria com aspas
 *    grudadas e 9.322 nomes seriam gravados errados, em silêncio.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LinhaCsv } from './fonte.ts'

/** Uma linha do dump, com o número da linha no arquivo para o relatório apontar. */
export type ClienteDoLegado = {
  /** `Cli_Codigo` — a âncora. Ver `mapa-clientes.ts`. */
  codigo: string
  /** Linha no arquivo (1 é o cabeçalho), para a queixa dizer onde olhar. */
  linha: number
  campos: LinhaCsv
}

export type DumpDeClientes = {
  arquivo: string
  /** O cabeçalho, na ordem em que veio — é contra ele que o mapa é conferido. */
  colunas: readonly string[]
  clientes: readonly ClienteDoLegado[]
}

/**
 * Resolve o arquivo do dump, ou explica como produzi-lo.
 *
 * Sem descoberta automática, de propósito: o RBAC pode procurar o vizinho de
 * disco porque a fonte dele é versionada e só existe num lugar. Um arquivo com
 * dado pessoal não se adivinha — quem roda diz onde está, e a mensagem de erro
 * manda para a receita em vez de sugerir um caminho que talvez seja o de ontem.
 */
export function acharDumpDeClientes(informado?: string): string {
  const explicito = informado ?? process.env.CABINET_DUMP_NEGOCIO
  if (!explicito) {
    throw new Error(
      'Não sei onde está o dump de clientes, e não vou procurar: ele tem dado pessoal e ' +
        'não é versionado.\n' +
        'Aponte com `--dump <arquivo.csv>` ou `CABINET_DUMP_NEGOCIO=<arquivo.csv>`.\n' +
        'A receita de exportação está em `scripts/etl/LEIA-ME.md`, seção "O dump de negócio".',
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
 * **Toda linha tem de ter EXATAMENTE a contagem do cabeçalho**, e aqui isso é
 * mais estrito que em `fonte.ts`, de propósito. Lá, linha curta é tolerada porque
 * o dump de configuração tem linhas assim (coluna final sem valor e sem o `;`) e
 * recusá-las custaria a configuração inteira por um detalhe de exportação. Aqui
 * a fonte é uma consulta que ESTE repositório escreve
 * (`amostra/consulta-clientes.sql`), com as 97 colunas nomeadas: linha curta não é
 * um detalhe do exportador, é um registro partido ao meio.
 *
 * A diferença é o que fecha o buraco que a contagem sozinha não fechava. Uma
 * quebra de linha dentro de `Cli_OBS` produz DUAS metades: a de cima com 25
 * campos, a de baixo com 73. Tolerando linha curta, a de cima entrava com as 72
 * colunas seguintes em branco — o cliente perdia situação, e-mail, banco e
 * observação, e o relatório contava "importável" do mesmo jeito. A guarda de
 * forma do `Cli_Codigo` só pegava a metade de baixo, e só quando ela não começava
 * por dígito: uma observação terminada em `15` passava inteira.
 *
 * A queixa nomeia a linha e o `Cli_Codigo` porque, num arquivo de 9 mil linhas,
 * "tem um `;` sobrando" sem endereço não é uma pista.
 */
export function lerDumpDeClientes(caminho: string): DumpDeClientes {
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
    throw new Error(`Coluna repetida no cabeçalho: ${[...new Set(repetidas)].join(', ')}`)
  }

  const clientes: ClienteDoLegado[] = []
  for (let i = 1; i < linhas.length; i++) {
    const linha = linhas[i]
    if (linha === undefined || linha.trim() === '') continue
    const campos = linha.split(';')
    const codigo = (campos[0] ?? '').trim()

    // `Cli_Codigo` é `int NOT NULL` no legado. Primeiro campo que não é número
    // quer dizer que esta linha não é o começo de um registro — é a CAUDA de uma
    // observação com quebra de linha que o `REPLACE` da receita não removeu.
    //
    // Ela vem ANTES da contagem porque é a que DIAGNOSTICA: "73 campos para 97
    // colunas" não diz a ninguém que o problema está numa observação. Depois da
    // contagem seria código morto, porque a cauda quase nunca tem a contagem
    // certa — e teste verde sobre guarda inalcançável é pior que guarda nenhuma.
    // Sozinha também não basta: cauda que começa por dígito (o `15` de "desconto
    // de\n15") passa por aqui, e é a contagem que a pega.
    if (!/^\d+$/.test(codigo)) {
      throw new Error(
        `${caminho}, linha ${i + 1}: o primeiro campo é ${JSON.stringify(codigo.slice(0, 40))}, ` +
          'que não é um `Cli_Codigo`. Provável quebra de linha dentro de `Cli_OBS` — o dump ' +
          'precisa do `REPLACE` da receita (`LEIA-ME.md`, seção "O dump de negócio").',
      )
    }

    if (campos.length !== colunas.length) {
      const diagnostico =
        campos.length > colunas.length
          ? 'Ou o `REPLACE` da receita não foi aplicado em `Cli_OBS`, ou um valor tem `;` ' +
            'dentro — a linha inteira está desalinhada depois dele.'
          : 'Provável quebra de linha dentro de um valor: este é o começo de um registro que ' +
            'foi partido em dois. Aceitá-lo gravaria o cliente com todas as colunas seguintes ' +
            'em branco.'
      throw new Error(
        `${caminho}, linha ${i + 1} (Cli_Codigo ${codigo}): ${campos.length} campos ` +
          `para ${colunas.length} colunas. ${diagnostico} ` +
          'Ver `LEIA-ME.md`, seção "O dump de negócio".',
      )
    }

    // `campos.length === colunas.length` é garantido acima; o `?? ''` é só o que o
    // `noUncheckedIndexedAccess` exige, não uma rede para linha curta.
    const registro = Object.fromEntries(
      colunas.map((c, j) => [c, (campos[j] ?? '').trim()]),
    ) as LinhaCsv
    clientes.push({ codigo, linha: i + 1, campos: registro })
  }

  return { arquivo: caminho, colunas, clientes }
}
