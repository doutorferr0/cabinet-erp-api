/**
 * O schema TIPADO não é escrito: é PUXADO do banco já migrado.
 *
 * A fonte da verdade do schema deste repositório é `migrations/` — SQL cru, com
 * procedência, RLS e prova negativa. `src/core/db/schema.gerado.ts` é uma FOTO
 * dela, do jeito que o Drizzle enxerga, e serve a uma coisa só: dar tipo estático
 * às consultas. Ele não cria, não altera e não descreve intenção nenhuma.
 *
 * Daí a direção do fluxo ser irreversível aqui: **só `pull`**. `drizzle-kit
 * generate|migrate|push` fariam o caminho inverso — TS vira DDL — e nesse caminho
 * o Drizzle não sabe nada do que este repo considera obrigatório: as três linhas
 * de procedência, `FORCE ROW LEVEL SECURITY`, as quatro políticas, o `GRANT` ao
 * papel `cabinet_app`, o índice com `tenant_id` na frente. Uma tabela nascida de
 * `push` passaria no teste de comportamento e chegaria à produção sem trava.
 * `tests/drizzle.test.ts` reprova quem tentar; este comentário só diz o porquê.
 *
 * Três detalhes que o formato do código responde:
 *
 * - **A saída do `drizzle-kit` vai para um diretório TEMPORÁRIO, e não para cá.**
 *   Além do `schema.ts` ele escreve um `NNNN_*.sql` e um `meta/` — artefatos de
 *   migração POR DRIZZLE. Deixá-los no repositório criaria um segundo diretório
 *   de migrações, e a próxima pessoa teria duas respostas para "de onde vem o
 *   schema". Só o `schema.ts` é aproveitado.
 * - **`_table` nos blocos que não usam o parâmetro.** O gerador emite
 *   `(table) => [...]` sempre, mesmo quando o corpo só tem `sql`...``; com
 *   `noUnusedParameters` ligado isso é erro de `tsc` num arquivo que ninguém pode
 *   editar à mão. O corte por `export const ` é seguro porque nenhuma definição
 *   de tabela contém essa sequência no meio.
 * - **Formatação pelo Biome, na geração.** Sem ela o arquivo reprova em
 *   `pnpm check:ci`, e a saída seria pô-lo na lista de ignorados — o que deixaria
 *   a guarda de drift comparando um arquivo que ninguém formata. Formatar aqui
 *   mantém os dois lados do diff idênticos por construção.
 *
 * Quem chama isto é `scripts/conferir-schema.ts`, sempre contra um Postgres LIMPO
 * — nunca contra o banco de dev. Não é preciosismo: MEDIDO em 2026-08-21, o pull
 * do banco de dev desta máquina e o do container recém-migrado, com as MESMAS 23
 * migrações, saíram com a ordem das FKs de `partners` e a das políticas de
 * `projects`/`quotes` trocadas. Mesmo conteúdo, ordem diferente — e um arquivo
 * gerado cuja ordem depende de qual banco foi lido não serve de guarda: o CI
 * ficaria vermelho por causa da máquina de quem rodou o pull. O container limpo é
 * o único banco que a `main` sabe reconstruir.
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const DESTINO = path.resolve(import.meta.dirname, 'schema.gerado.ts')

const RAIZ = path.resolve(import.meta.dirname, '../../..')
const BIN = path.join(RAIZ, 'node_modules', '.bin')

/** Caminho relativo à raiz — é por ele que o Biome resolve a configuração. */
const RELATIVO = path.relative(RAIZ, DESTINO)

const CABECALHO = `// ARQUIVO GERADO por \`pnpm db:pull\` — NÃO EDITAR À MÃO.
//
// Foto do banco já migrado, lida por \`drizzle-kit pull\`. Quem manda no schema é
// \`migrations/\`; mudança começa por um arquivo SQL novo lá e chega aqui pelo pull.
// Editar este arquivo à mão faz a guarda de drift do CI reprovar — e com razão:
// o tipo diria uma coisa e o banco faria outra.
`

/**
 * Roda o `drizzle-kit pull` contra `url` e devolve o conteúdo final do arquivo.
 *
 * `url` é a do DONO do schema: a introspecção lê o catálogo inteiro, políticas de
 * RLS inclusive — que o gerador emite como `pgPolicy`. É por isso que a guarda de
 * drift também pega tabela que PERDEU política, e não só coluna que mudou.
 */
export async function gerarSchema(url: string): Promise<string> {
  const saida = await mkdtemp(path.join(tmpdir(), 'cabinet-drizzle-pull-'))
  try {
    await rodar(path.join(BIN, 'drizzle-kit'), [
      'pull',
      '--dialect',
      'postgresql',
      '--url',
      url,
      '--out',
      saida,
      // `preserve`: o identificador em TS é o nome REAL da coluna. O contrato
      // aceita `sortBy` pelo nome em inglês do banco, e um alias camelCase aqui
      // abriria a chance de os dois deixarem de ser a mesma palavra.
      '--introspect-casing',
      'preserve',
    ])
    const bruto = await readFile(path.join(saida, 'schema.ts'), 'utf8')
    return await formatar(`${CABECALHO}\n${semParametroOcioso(bruto)}`)
  } finally {
    await rm(saida, { recursive: true, force: true })
  }
}

/**
 * `(table) => [` vira `(_table) => [` nos blocos que não citam `table.`.
 *
 * O corte é por `export const `, que no arquivo gerado só aparece no começo de
 * cada declaração de topo.
 */
function semParametroOcioso(texto: string): string {
  return texto
    .split('\nexport const ')
    .map((bloco) =>
      bloco.includes('(table) => [') && !bloco.includes('table.')
        ? bloco.replace('(table) => [', '(_table) => [')
        : bloco,
    )
    .join('\nexport const ')
}

async function formatar(texto: string): Promise<string> {
  return await rodar(
    path.join(BIN, 'biome'),
    ['check', '--write', `--stdin-file-path=${RELATIVO}`],
    texto,
  )
}

export type Resultado = { mudou: boolean; gerado: string; commitado: string | null }

/** Gera e compara. Sem `conferir`, também grava. */
export async function conferirOuEscrever(url: string, conferir: boolean): Promise<Resultado> {
  const gerado = await gerarSchema(url)
  const commitado = await readFile(DESTINO, 'utf8').catch(() => null)
  const mudou = commitado !== gerado
  if (!conferir && mudou) await writeFile(DESTINO, gerado)
  return { mudou, gerado, commitado }
}

function rodar(comando: string, argumentos: string[], entrada?: string): Promise<string> {
  return new Promise((resolver, rejeitar) => {
    const filho = spawn(comando, argumentos, { cwd: RAIZ, stdio: ['pipe', 'pipe', 'pipe'] })
    let saida = ''
    let erro = ''
    filho.stdout.on('data', (pedaco: Buffer) => {
      saida += pedaco.toString()
    })
    filho.stderr.on('data', (pedaco: Buffer) => {
      erro += pedaco.toString()
    })
    filho.on('error', rejeitar)
    filho.on('close', (codigo) => {
      if (codigo === 0) resolver(saida)
      else rejeitar(new Error(`${path.basename(comando)} saiu com ${codigo}:\n${erro || saida}`))
    })
    if (entrada !== undefined) filho.stdin.end(entrada)
    else filho.stdin.end()
  })
}
