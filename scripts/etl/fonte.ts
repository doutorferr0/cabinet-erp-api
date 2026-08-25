/**
 * ESTÁGIO 1 — EXTRAIR. De onde o dado do legado vem, e o que ele é quando chega.
 *
 * O Softlux vive num SQL Server Express na rede da loja (`192.168.18.11:1433`,
 * conta `SA` com senha em texto plano num `.ini` legível por qualquer usuário do
 * terminal server). **Este ETL não fala com ele, e isso é desenho, não limitação.**
 * Um pipeline que conecta no banco de produção do sistema que ainda está em uso
 * só roda quando a rede está de pé, não roda no CI, não roda na máquina de quem
 * entra no projeto amanhã, e transforma cada execução numa consulta ao vivo a um
 * banco vivo — três coisas que "onboarding repetível" precisa justamente não ser.
 *
 * O que ele lê são os CSVs que a engenharia reversa de 2026-08-11 versionou em
 * `cabinet-erp-web/docs/legado/config/`: a configuração REAL da operação, tirada
 * uma vez, revisada, e desde então imóvel. Fonte imóvel é o que faz duas
 * execuções darem o mesmo resultado.
 *
 * ## O formato, e as três armadilhas que ele tem
 *
 * Os CSVs saíram do SQL Server Management Studio com as escolhas de uma máquina
 * brasileira, e cada uma delas quebra um parser ingênuo:
 *
 * 1. **BOM UTF-8 no primeiro byte.** Sem removê-lo, o nome da primeira coluna vira
 *    `﻿id` e todo acesso por nome devolve `undefined` — silenciosamente, que é
 *    o pior jeito.
 * 2. **Separador `;`, não vírgula**, porque a vírgula é o separador DECIMAL.
 *    `Cus_desconto1` vale `65,5100`.
 * 3. **Campo vazio não é a mesma coisa que `-`.** Em `sispermissao`, a flag de uma
 *    ação vem `X` (concedida), `-` (negada explicitamente) ou vazia (nunca
 *    tocada). As duas últimas significam a mesma coisa na prática, e a leitura
 *    trata só `X` como sim — mas o vocabulário fica registrado aqui, porque
 *    "vazio = não" é uma decisão, não uma obviedade.
 *
 * Nenhum campo dos dumps é DELIMITADO por aspas — conferido campo a campo nos 12
 * arquivos. Um parser com suporte a aspas seria código para um caso que a fonte
 * não produz; se um dump futuro trouxer um campo entre aspas, `lerCsv` avisa em
 * vez de partir a linha no lugar errado.
 *
 * **Aspas DENTRO de um valor são outra coisa, e existem.** `indice_preco.csv` tem
 * sete: `PENDENTE "PLAZA"`, `TELA DOUBLESCREEN EM VIDRO 54"`, `CONECTOR EM "I"`.
 * São polegadas e ênfase, no meio de `Ipr_produto` — não delimitam campo nenhum, e
 * não há `;` dentro delas. A guarda mede o que importa: um campo que COMEÇA com
 * aspas. Recusar toda aspa recusaria estes sete arquivos por causa de uma medida
 * em polegadas, e o autor seguinte "consertaria" apagando a guarda inteira.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Uma linha de CSV, já com as colunas nomeadas pelo cabeçalho. */
export type LinhaCsv = Record<string, string>

/**
 * Onde os dumps moram, em ordem de preferência.
 *
 * `CABINET_LEGADO_DIR` primeiro: é o que permite apontar para uma cópia nova sem
 * mexer em código. Depois os vizinhos de disco — e são DOIS caminhos relativos de
 * propósito, porque este repositório roda tanto no checkout normal quanto dentro
 * de `.claude/worktrees/<nome>/`, e ali `../..` cai no lugar errado. Descobrir a
 * raiz subindo até achar `package.json` seria mais esperto e menos previsível: o
 * dia em que houvesse um `package.json` no meio do caminho, o ETL leria outra
 * pasta sem dizer nada.
 */
const CANDIDATOS = [
  // De `<repo>/scripts/etl` até o vizinho do repositório.
  '../../../cabinet-erp-web/docs/legado',
  // De `<repo>/.claude/worktrees/<nome>/scripts/etl` até o mesmo lugar: três
  // níveis a mais, que é exatamente o que o worktree acrescenta ao caminho.
  '../../../../../../cabinet-erp-web/docs/legado',
]

const AQUI = dirname(fileURLToPath(import.meta.url))

/**
 * Resolve a pasta `docs/legado`, ou explica onde ela deveria estar.
 *
 * A mensagem de erro lista os caminhos tentados porque a falha mais provável não
 * é "o arquivo sumiu" — é "o repositório do front não está clonado ao lado", e
 * quem vê isso pela primeira vez não tem por que adivinhar que a fonte mora em
 * OUTRO repositório.
 */
export function acharLegado(informado?: string): string {
  const explicito = informado ?? process.env.CABINET_LEGADO_DIR
  if (explicito) {
    const caminho = resolve(explicito)
    if (!existsSync(join(caminho, 'config'))) {
      throw new Error(
        `A pasta informada não parece ser o \`docs/legado\`: ${caminho} não tem \`config/\`.`,
      )
    }
    return caminho
  }

  const tentados: string[] = []
  for (const candidato of CANDIDATOS) {
    const caminho = resolve(AQUI, candidato)
    tentados.push(caminho)
    if (existsSync(join(caminho, 'config'))) return caminho
  }

  throw new Error(
    'Não achei os dumps do legado. Eles moram no repositório do FRONT, em ' +
      '`cabinet-erp-web/docs/legado/` (versionados desde 2026-08-11).\n' +
      `Tentei:\n${tentados.map((t) => `  - ${t}`).join('\n')}\n` +
      'Aponte com `--fonte <caminho>` ou `CABINET_LEGADO_DIR=<caminho>`.',
  )
}

/**
 * Lê um CSV de `config/` e devolve as linhas com as colunas nomeadas.
 *
 * Linha com menos campos que o cabeçalho completa com vazio, em vez de estourar:
 * o dump tem linhas assim (coluna final `Emp_codigo` sem valor, sem o `;` final),
 * e recusá-las custaria a configuração inteira por um detalhe de exportação.
 * Linha com MAIS campos, não — isso é separador dentro de valor, e aí a linha
 * está desalinhada em toda coluna depois dele. Adivinhar ali é escolher em qual
 * campo o dado fica errado.
 */
export function lerCsv(base: string, nome: string): LinhaCsv[] {
  const caminho = join(base, 'config', nome)
  const bruto = readFileSync(caminho, 'utf8').replace(/^﻿/, '')

  // Um campo entre aspas só pode COMEÇAR no início da linha ou logo depois de um
  // `;`. Aspa em qualquer outra posição é conteúdo (polegada, ênfase) e não muda
  // onde a linha se parte — ver o cabeçalho.
  if (/(^|[;\r\n])"/.test(bruto)) {
    throw new Error(
      `${nome} tem campo DELIMITADO por aspas, e este leitor não as interpreta — os dumps de ` +
        '2026-08-11 não têm nenhum. Um campo entre aspas com `;` dentro seria partido no lugar ' +
        'errado, em silêncio. Ensine o leitor a lidar com aspas antes de seguir.',
    )
  }

  const linhas = bruto.split(/\r?\n/).filter((l) => l.trim() !== '')
  const cabecalho = linhas[0]
  if (!cabecalho) throw new Error(`${nome} está vazio.`)
  const colunas = cabecalho.split(';').map((c) => c.trim())

  return linhas.slice(1).map((linha, i) => {
    const campos = linha.split(';')
    if (campos.length > colunas.length) {
      throw new Error(
        `${nome}, linha ${i + 2}: ${campos.length} campos para ${colunas.length} colunas. ` +
          'Provável `;` dentro de um valor — a linha inteira estaria desalinhada.',
      )
    }
    return Object.fromEntries(colunas.map((c, j) => [c, (campos[j] ?? '').trim()]))
  })
}

/** `X` é sim. `-` e vazio são não — ver o cabeçalho sobre por que os três existem. */
export function ehSim(valor: string | undefined): boolean {
  return valor === 'X'
}

/** O legado marca situação ativa com `A`. Qualquer outra coisa é inativo. */
export function ehAtivo(valor: string | undefined): boolean {
  return valor === 'A'
}

/** Tira a decoração de indentação do menu (`----------> Acabamentos`). */
export function semDecoracao(caption: string): string {
  return caption.replace(/^-+>?\s*/, '').trim()
}
