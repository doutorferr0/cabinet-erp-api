/**
 * Procedência de modelagem: verificável, não declarada.
 *
 * "Modelar a partir de OFBiz/Saleor/Medusa/InvenTree" é decisão gravada na
 * memória. Sem uma guarda ela é intenção — e intenção não reprova build. Este
 * script é a guarda. Ele NÃO julga o texto: exige que a decisão esteja escrita
 * onde ela é tomada, colada no `CREATE TABLE`.
 *
 *   -- fonte: OFBiz .../party-entitymodel.xml — Party/PartyRole (Apache-2.0)
 *   -- tomado: um cadastro, N papéis — o mesmo CNPJ é cliente e fornecedor
 *   -- divergido: papel como flag, não linha em PartyRole
 *   CREATE TABLE partners (
 *
 * Tabela sem origem externa declara `fonte: propria — <motivo>`; `tomado` e
 * `divergido` aceitam `nenhum`. Fonte externa citada TEM de aparecer no
 * `NOTICE`: Apache-2.0 e BSD-3 exigem atribuição, então isto é obrigação de
 * licença, não capricho de documentação.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Os DOIS conjuntos de migração. O de controle entrou junto com o banco de
 * controle: tabela nova lá é tabela de credencial, sessão ou roteamento — o tipo
 * de decisão que menos pode nascer sem a procedência escrita ao lado dela.
 */
const DIRS = ['migrations', 'migrations-controle']
// `filter(existsSync)` abaixo: a guarda é rodada também contra repositórios
// MÍNIMOS, montados por `tests/procedencia.test.ts` para exercitar cada motivo de
// reprova sem criar migração de mentira aqui. Um deles ter só `migrations/` não é
// estado a denunciar — denunciar seria trocar a mensagem sobre a procedência por
// um ENOENT do `node:fs`, que é o que este arquivo existe para não fazer.
const CAMPOS = ['fonte', 'tomado', 'divergido']
const CRIA_TABELA = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?/i

const notice = readFileSync('NOTICE', 'utf8').toLowerCase()
const falhas = []

for (const [DIR, arquivo] of DIRS.filter(existsSync).flatMap((dir) =>
  readdirSync(dir)
    .filter((nome) => nome.endsWith('.sql'))
    .sort()
    .map((nome) => [dir, nome]),
)) {
  const linhas = readFileSync(path.join(DIR, arquivo), 'utf8').split('\n')

  linhas.forEach((linha, i) => {
    const achou = CRIA_TABELA.exec(linha)
    if (!achou) return

    const onde = `${DIR}/${arquivo}:${i + 1} (${achou[1]})`

    // Bloco = comentários IMEDIATAMENTE acima. Linha em branco corta: cabeçalho
    // solto três parágrafos acima não é procedência daquela tabela.
    const bloco = []
    for (let j = i - 1; j >= 0 && linhas[j].trimStart().startsWith('--'); j--) {
      bloco.unshift(linhas[j].trim().replace(/^--\s?/, ''))
    }

    const valor = (campo) => {
      const achada = bloco.find((l) => l.toLowerCase().startsWith(`${campo}:`))
      return achada ? achada.slice(campo.length + 1).trim() : null
    }

    const faltando = CAMPOS.filter((campo) => !valor(campo))
    if (faltando.length > 0) {
      const lista = faltando.map((campo) => `\`${campo}:\``).join(', ')
      falhas.push(`${onde} — sem ${lista} no bloco acima`)
      return
    }

    // Coerência com o NOTICE: a primeira palavra da fonte é o nome do projeto.
    const projeto = valor('fonte')
      .split(/[\s—:(]/)[0]
      .toLowerCase()
    if (projeto !== 'propria' && !notice.includes(projeto)) {
      falhas.push(`${onde} — fonte "${projeto}" não está no NOTICE (atribuição é licença)`)
    }
  })
}

if (falhas.length > 0) {
  console.error('Procedência ausente ou incoerente:\n')
  for (const falha of falhas) console.error(`  ✗ ${falha}`)
  console.error(`\n${falhas.length} problema(s). Ver CLAUDE.md e a issue #1.`)
  process.exit(1)
}

console.log('Procedência: todas as tabelas declaram fonte, tomado e divergido.')
