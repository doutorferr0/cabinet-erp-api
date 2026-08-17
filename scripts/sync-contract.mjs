/**
 * O contrato não nasce aqui. Ele nasce no `cabinet-erp-web`, e este repositório
 * é quem tem de IMPLEMENTAR o que está escrito lá.
 *
 * `pnpm sync:contract` traz a cópia da `main` do front. `pnpm check:contract`
 * confere que a cópia commitada é idêntica à de lá — é o passo do CI que faz
 * cópia divergente reprovar o build, em vez de virar backend implementando um
 * contrato que ninguém mais enxerga.
 *
 * Byte a byte, não JSON semanticamente equivalente: reformatar o arquivo aqui já
 * é um jeito de a cópia começar a andar sozinha.
 */

import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const FONTE =
  process.env.CONTRATO_FONTE_URL ??
  'https://raw.githubusercontent.com/doutorferr0/cabinet-erp-web/main/contracts/openapi-v1.json'

const DESTINO = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')

const conferir = process.argv.includes('--check')

const resposta = await fetch(FONTE)
if (!resposta.ok) {
  console.error(`Não deu para ler o contrato em ${FONTE}: HTTP ${resposta.status}`)
  process.exit(2)
}
const daFonte = await resposta.text()
const shaFonte = sha(daFonte)

const local = await readFile(DESTINO, 'utf8').catch(() => null)
const shaLocal = local === null ? null : sha(local)

if (conferir) {
  if (shaLocal === shaFonte) {
    console.log(`✓ contrato em dia com o front (sha256 ${shaFonte.slice(0, 12)})`)
    process.exit(0)
  }
  console.error(
    [
      '✗ a cópia do contrato divergiu do `cabinet-erp-web`.',
      `  aqui:  ${shaLocal?.slice(0, 12) ?? '(arquivo ausente)'}`,
      `  front: ${shaFonte.slice(0, 12)}`,
      '',
      '  O front é o dono. Rode `pnpm sync:contract`, refaça o codegen',
      '  (`pnpm codegen`) e commite os dois no mesmo PR. Se a mudança que você',
      '  quer é NO contrato, ela entra por PR no `cabinet-erp-web` — não aqui.',
    ].join('\n'),
  )
  process.exit(1)
}

if (shaLocal === shaFonte) {
  console.log(`· contrato já estava em dia (sha256 ${shaFonte.slice(0, 12)})`)
  process.exit(0)
}
await writeFile(DESTINO, daFonte)
console.log(`✓ contrato atualizado do front (sha256 ${shaFonte.slice(0, 12)})`)
console.log('  Rode `pnpm codegen` e commite `contracts/` + `src/api/contrato.ts` juntos.')

function sha(texto) {
  return createHash('sha256').update(texto).digest('hex')
}
