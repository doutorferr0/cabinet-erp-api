/**
 * O job `qualidade` reprovava com `Process completed with exit code 1` e nada
 * mais: a causa ficava no log, a centenas de linhas de distância, e o Summary do
 * run — a única coisa que aparece na PR sem abrir o job — ficava vazio.
 *
 * Este script roda `if: failure()`, depois de todas as guardas. Cada passo grava
 * a própria saída em `$RUNNER_TEMP/<id>.log`; aqui a gente lê SÓ os que
 * reprovaram (`$PASSOS` traz o `conclusion` de cada um) e escreve, no Summary, o
 * que quebrou e o comando que conserta.
 *
 * Também emite `::error::` por passo reprovado — é o que troca a annotation
 * genérica do run pela causa de verdade.
 */

import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * O conserto mora aqui, e não no YAML, de propósito: no YAML ele viraria bloco
 * de `echo` repetido cinco vezes, e a quinta cópia é a que envelhece calada.
 */
const CONSERTOS = {
  lint: {
    titulo: 'Lint e formatação (biome)',
    conserto:
      'Rode `pnpm check` — `--write` aplica o que é seguro. O CI roda `biome ci`, que não aplica fix nenhum.',
  },
  tipos: {
    titulo: 'Tipos (tsc)',
    conserto:
      'Rode `pnpm check-types`. Import relativo precisa da extensão `.ts`, e sintaxe não-apagável (enum, namespace, parameter property) é proibida.',
  },
  procedencia: {
    titulo: 'Procedência das tabelas',
    conserto:
      'Todo `CREATE TABLE` nasce com `fonte:`/`tomado:`/`divergido:` nas três linhas IMEDIATAMENTE acima — linha em branco no meio corta o bloco. Fonte externa citada tem de estar no `NOTICE`.',
  },
  contrato: {
    titulo: 'Contrato divergente do `cabinet-erp-web`',
    conserto:
      'O front é o dono. `pnpm sync:contract` + `pnpm codegen`, os dois commitados no MESMO PR. Mudança no contrato entra por PR no `cabinet-erp-web`, nunca editando a cópia daqui. PR de contrato aberta lá deixa toda PR daqui vermelha até ela mergear.',
  },
  codegen: {
    titulo: '`src/api/contrato.ts` desatualizado',
    conserto:
      'O arquivo é GERADO — nunca editar à mão. Rode `pnpm codegen` e commite junto com `contracts/openapi-v1.json`.',
  },
}

/** Teto por passo. O Summary do GitHub corta em 1 MiB, e um diff de codegen enche isso sozinho. */
const LINHAS = 60

/**
 * Montada em runtime, e não como literal `/\[…/`: o ESC é caractere de
 * controle, e o biome reprova literal de regex que contenha um
 * (`noControlCharactersInRegex`). O `pnpm` colore mesmo fora de TTY, então o
 * strip precisa existir — dentro de ``` a sequência ANSI vira lixo visível.
 */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

const summary = process.env.GITHUB_STEP_SUMMARY
const temp = process.env.RUNNER_TEMP ?? '.'

const reprovados = (process.env.PASSOS ?? '')
  .split(/\s+/)
  .filter(Boolean)
  .map((par) => par.split(':'))
  .filter(([, conclusao]) => conclusao === 'failure')
  .map(([id]) => id)

// Falhou fora das guardas — `pnpm install`, cache, rede. Dizer isso é melhor que
// escrever Summary vazio, que é indistinguível de ninguém ter olhado.
if (reprovados.length === 0) {
  escrever([
    '## O job `qualidade` reprovou fora das guardas',
    '',
    'Nenhum passo de verificação falhou. Veja `Set up job` / `pnpm install --frozen-lockfile` no log do job.',
  ])
  process.exit(0)
}

const partes = ['## Por que o job `qualidade` reprovou', '']

for (const id of reprovados) {
  const { titulo, conserto } = CONSERTOS[id] ?? {
    titulo: id,
    conserto: 'Passo sem conserto registrado em `scripts/resumo-qualidade.mjs`.',
  }
  console.log(`::error title=${titulo}::${conserto}`)
  partes.push(`### ${titulo}`, '', conserto, '')

  const saida = ler(path.join(temp, `${id}.log`))
  if (saida !== null) partes.push('```', saida, '```', '')
}

escrever(partes)

function ler(arquivo) {
  let texto
  try {
    texto = readFileSync(arquivo, 'utf8')
  } catch {
    return null
  }
  const limpo = texto.replace(ANSI, '').trimEnd()
  if (limpo === '') return null
  const linhas = limpo.split('\n')
  if (linhas.length <= LINHAS) return limpo
  return [
    `… (${linhas.length - LINHAS} linhas antes desta, no log do passo)`,
    ...linhas.slice(-LINHAS),
  ].join('\n')
}

function escrever(linhas) {
  const texto = `${linhas.join('\n')}\n`
  if (summary) appendFileSync(summary, texto)
  else console.log(texto)
}
