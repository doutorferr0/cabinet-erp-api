/**
 * Re-mede, contra o dump do SoftLux, os números que `decisao-custo-e-indice.md`
 * usa para decidir. Roda sem banco, sem rede e sem dependência.
 *
 *   node docs/precos/medir-legado.mjs [caminho/para/docs/legado/config]
 *
 * **Por que um script e não uma tabela no documento.** Medição em prosa não tem
 * quem a invalide: o número envelhece calado e o documento continua parecendo
 * medido. Aqui, quem duvidar de qualquer linha do §1 ao §5 roda isto e confere.
 *
 * **De onde vêm os dados.** `custo.csv` (385 perfis de `Custo`) e
 * `indice_preco.csv` (376 linhas de `Indice_preco`) vivem em `docs/legado/config/`
 * do repositório `cabinet-erp-web` — dump de tabela real, versionado, sem dado
 * pessoal. Não estão neste repositório, e é por isso que o caminho é argumento.
 *
 * O que este script NÃO faz: conferir custo e lucro. Isso já é medido por
 * `scripts/etl/conferencia-precos.ts` (41 de 41 ao centavo) e não se repete aqui.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

const CAMINHOS_PROVAVEIS = [
  process.argv[2],
  '../cabinet-erp-web/docs/legado/config',
  '../../projetos/cabinet-erp-web/docs/legado/config',
  path.join(process.env.HOME ?? '', 'projetos/cabinet-erp-web/docs/legado/config'),
].filter(Boolean)

/** Falha em VOZ ALTA: dump ausente não pode virar relatório de zeros. */
function acharDiretorio() {
  for (const candidato of CAMINHOS_PROVAVEIS) {
    try {
      readFileSync(path.join(candidato, 'indice_preco.csv'))
      return candidato
    } catch {
      // caminho seguinte
    }
  }
  throw new Error(
    `não achei \`indice_preco.csv\`. Tentei: ${CAMINHOS_PROVAVEIS.join(', ')}. ` +
      'Passe o diretório `docs/legado/config` do `cabinet-erp-web` como argumento.',
  )
}

const DIR = acharDiretorio()

/**
 * CSV do SQL Server: separador `;`, BOM no começo, decimal com vírgula.
 *
 * A guarda de aspas de `scripts/etl/fonte.ts` não cabe aqui e não faz falta:
 * `indice_preco.csv` tem sete campos com `"` no meio do texto (`54"`,
 * `CONECTOR EM "I"`) e nenhum `;` dentro de aspas.
 */
function ler(arquivo) {
  const texto = readFileSync(path.join(DIR, arquivo), 'utf8').replace(/^﻿/, '')
  const linhas = texto.split(/\r?\n/).filter((l) => l.trim() !== '')
  const cabecalho = linhas[0].split(';')
  return linhas.slice(1).map((linha) => {
    const celulas = linha.split(';')
    return Object.fromEntries(cabecalho.map((coluna, i) => [coluna, celulas[i] ?? '']))
  })
}

const numero = (v) => (v === undefined || v === '' ? null : Number(String(v).replace(',', '.')))
const percentual = (v) => (numero(v) ?? 0) / 100
const centavo = (x) => Math.round(x * 100) / 100

const indices = ler('indice_preco.csv')
const perfis = ler('custo.csv')
const porChave = new Map(perfis.map((p) => [`${p.for_codigo}|${p.Cus_codigo}`, p]))

const secao = (titulo) => console.log(`\n== ${titulo} ==`)

// ---------------------------------------------------------------------------
secao('§1 volume e chave')

const ativos = indices.filter((r) => r.Ipr_situacao === 'A')
const fornecedores = new Set(indices.map((r) => r.for_codigo))
console.log(
  `índices: ${indices.length} (${ativos.length} ativos) · perfis de custo: ${perfis.length}`,
)
console.log(`fornecedores distintos: ${fornecedores.size}`)

const porFornecedor = new Map()
for (const r of ativos) {
  if (!porFornecedor.has(r.for_codigo)) porFornecedor.set(r.for_codigo, [])
  porFornecedor.get(r.for_codigo).push(r)
}
const ambiguos = [...porFornecedor].filter(([, linhas]) => linhas.length > 1)
const divergentes = ambiguos.filter(([, l]) => new Set(l.map((r) => r.Ipr_Indice)).size > 1)
const presos = ambiguos.reduce((soma, [, l]) => soma + l.length, 0)
console.log(`fornecedores com mais de um índice ATIVO: ${ambiguos.length}`)
console.log(`  desses, com valores de índice DIVERGENTES: ${divergentes.length}`)
console.log(
  `  maior número de índices num fornecedor só: ${Math.max(...ambiguos.map(([, l]) => l.length))}`,
)
console.log(
  `com a chave (empresa, fornecedor): entram ${ativos.length - presos}, ficam de fora ${presos}`,
)

const pares = new Set(indices.map((r) => `${r.for_codigo}|${r.Ipr_custo}`))
const orfaos = indices.filter((r) => !porChave.has(`${r.for_codigo}|${r.Ipr_custo}`))
console.log(`pares (fornecedor, perfil de custo) distintos: ${pares.size} de ${indices.length}`)
console.log(`  índices apontando para perfil inexistente: ${orfaos.length}`)
console.log(`descrições de índice distintas: ${new Set(indices.map((r) => r.Ipr_descricao)).size}`)

// ---------------------------------------------------------------------------
secao('§2 o ramo vivo da fórmula')

let diferem = 0
let maisPertoDaTabela = 0
let maisPertoDoLiquido = 0
let piorQueda = { fracao: 0 }
for (const r of indices) {
  const perfil = porChave.get(`${r.for_codigo}|${r.Ipr_custo}`)
  const tabela = numero(r.Ipr_vl_Tabela)
  const indice = numero(r.Ipr_Indice)
  const venda = numero(r.Ipr_vl_venda)
  if (!perfil || !tabela || indice === null || venda === null) continue

  let liquido = tabela
  for (const desconto of [
    perfil.Cus_desconto1,
    perfil.Cus_desconto2,
    perfil.Cus_desconto3,
    perfil.Cus_desconto4,
  ]) {
    liquido *= 1 - percentual(desconto)
  }
  liquido *=
    1 -
    (percentual(perfil.Cus_CreditoICMS) +
      percentual(perfil.Cus_CreditoPIS) +
      percentual(perfil.Cus_CreditoCOFINS))

  const porTabela = centavo(tabela * indice)
  const porLiquido = centavo(liquido * indice)
  if (Math.abs(porTabela - porLiquido) < 0.01) continue

  diferem++
  if (Math.abs(venda - porTabela) < Math.abs(venda - porLiquido)) maisPertoDaTabela++
  else maisPertoDoLiquido++

  const queda = (porTabela - porLiquido) / porTabela
  if (queda > piorQueda.fracao) {
    piorQueda = { fracao: queda, indice: r.Ipr_descricao, tabela, porTabela, porLiquido }
  }
}
console.log(`os dois ramos DIFEREM em ${diferem} de ${indices.length}`)
console.log(
  `  venda gravada mais perto da TABELA: ${maisPertoDaTabela} · do LÍQUIDO: ${maisPertoDoLiquido}`,
)
console.log(
  `  pior queda ao usar o ramo do câmbio: ${(piorQueda.fracao * 100).toFixed(1)}% ` +
    `(${piorQueda.indice}: R$ ${piorQueda.porTabela} vira R$ ${piorQueda.porLiquido})`,
)
console.log(
  `perfis com Cus_Cambio preenchido: ${perfis.filter((p) => p.Cus_Cambio.trim() !== '').length}`,
)
console.log(
  `perfis com Cus_Importacao > 0: ${perfis.filter((p) => (numero(p.Cus_Importacao) ?? 0) > 0).length}`,
)

// ---------------------------------------------------------------------------
secao('§3 o índice é entrada ou resultado')

let derivados = 0
let comparaveis = 0
for (const r of indices) {
  const tabela = numero(r.Ipr_vl_Tabela)
  const venda = numero(r.Ipr_vl_venda)
  const indice = numero(r.Ipr_Indice)
  if (!tabela || venda === null || indice === null) continue
  comparaveis++
  if (Math.abs(centavo(venda / tabela) - indice) < 1e-9) derivados++
}
console.log(`Ipr_Indice == round(venda ÷ tabela, 2) em ${derivados} de ${comparaveis}`)

const casasUsadas = indices.filter(
  (r) => (r.Ipr_Indice.split(',')[1] ?? '').replace(/0+$/, '').length > 2,
)
console.log(`índices que usam mais de 2 casas decimais: ${casasUsadas.length} (a coluna tem 4)`)

const ordenados = indices
  .map((r) => numero(r.Ipr_Indice))
  .filter((v) => v !== null)
  .sort((a, b) => a - b)
const quantil = (p) => ordenados[Math.floor(p * (ordenados.length - 1))]
console.log(
  `índice: mín ${ordenados[0]} · p25 ${quantil(0.25)} · mediana ${quantil(0.5)} · ` +
    `p75 ${quantil(0.75)} · máx ${ordenados[ordenados.length - 1]}`,
)

const neutros = indices.filter((r) => numero(r.Ipr_Indice) === 1)
console.log(
  `índices em 1,0000: ${neutros.length} (ativos: ${neutros.filter((r) => r.Ipr_situacao === 'A').length})`,
)
console.log(`  ${neutros.map((r) => r.Ipr_descricao).join(' · ')}`)
console.log(`Ipr_desconto > 0: ${indices.filter((r) => (numero(r.Ipr_desconto) ?? 0) > 0).length}`)

// ---------------------------------------------------------------------------
secao('§4 densidade das colunas do perfil de custo')

const COLUNAS = [
  'Cus_desconto1',
  'Cus_desconto2',
  'Cus_desconto3',
  'Cus_desconto4',
  'Cus_IPI',
  'Cus_Icms',
  'Cus_Frete',
  'Cus_Embalagens',
  'Cus_Financeira',
  'Cus_Simples',
  'Cus_outros',
  'Cus_PorcCartao',
  'Cus_CustoFixo',
  'Cus_Desconto',
  'Cus_CreditoICMS',
  'Cus_CreditoPIS',
  'Cus_CreditoCOFINS',
]
for (const coluna of COLUNAS) {
  const preenchidos = perfis.filter((p) => (numero(p[coluna]) ?? 0) > 0).length
  console.log(`  ${coluna.padEnd(20)} ${String(preenchidos).padStart(3)} de ${perfis.length}`)
}

const tributacao = {}
for (const p of perfis) {
  const chave = p.Cus_TributacaoICMS || '(vazio)'
  tributacao[chave] = (tributacao[chave] ?? 0) + 1
}
console.log(`Cus_TributacaoICMS: ${JSON.stringify(tributacao)}`)
