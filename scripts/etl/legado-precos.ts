/**
 * ESTÁGIO 1 — EXTRAIR. `Custo` e `Indice_preco` do Softlux, as duas tabelas que
 * formam o preço de venda e que nasceram sem ninguém para carregá-las.
 *
 * `cost_profiles` e `price_indexes` entraram na `0082` e ganharam rotas nas
 * api#187/#189. Nenhum semeador as toca — nem `semear-dev-empresa.ts`, nem
 * `semear-producao.ts`, nem as duas fases anteriores deste ETL. O banco de
 * produção sobe com as duas VAZIAS, e o dado real está versionado ao lado do
 * `sispermissao` que a fase 1 já lê: `custo.csv` (385 perfis) e
 * `indice_preco.csv` (376 índices).
 *
 * ## A escala é convertida por STRING, não por `parseFloat`
 *
 * O percentual do contrato é inteiro com 4 casas implícitas (`97 500` = 9,75%),
 * e a fonte escreve `9,7500`. O caminho óbvio — `parseFloat(v.replace(',','.'))
 * * 10000` — é o errado: `65.51 * 10000` dá `655099.9999999999` em float IEEE, e
 * `Math.round` esconderia o problema em vez de resolvê-lo. Aqui a conversão é
 * aritmética de texto: parte inteira e fração separadas pela vírgula, a fração
 * ajustada para 4 casas, e o inteiro montado por concatenação. Nenhum float
 * participa.
 *
 * **Fração com dígito significativo além da 4ª casa é RECUSADA**, não truncada.
 * Truncar `0,00005%` para `0` seria decidir que o valor não importa; nos 385
 * perfis de hoje isso não acontece (a fonte grava exatamente 4 casas), e o dia em
 * que acontecer é dia de decidir, não de arredondar em silêncio.
 *
 * ## Ponto é motivo de parada
 *
 * O separador decimal da fonte é a vírgula, e o de milhar seria o ponto. Medido:
 * **nenhum** dos 385 perfis nem dos 376 índices tem ponto em campo numérico. Um
 * parser que aceitasse os dois formatos leria `1.234` ora como mil duzentos e
 * trinta e quatro, ora como 1,234 — e as duas leituras produzem inteiros
 * plausíveis. Recusar é o que impede o valor errado de entrar calado.
 */

import { ehAtivo, lerCsv } from './fonte.ts'

/** Um perfil de `Custo` — a condição comercial de um fornecedor. */
export type PerfilDoLegado = {
  /** `Cus_codigo`. É por ele que `Indice_preco.Ipr_custo` aponta. */
  codigo: string
  /** `for_codigo` — o fornecedor no legado. Não há dump dele em `config/`. */
  fornecedor: string
  /** `Cus_Nome` — o nome da condição comercial, não o do fornecedor. */
  nome: string
  ativo: boolean
  /** As colunas cruas, para o mapa traduzir. */
  colunas: Readonly<Record<string, string>>
}

/** Uma linha de `Indice_preco` — o multiplicador de venda de um perfil. */
export type IndiceDoLegado = {
  fornecedor: string
  /** `Ipr_custo` → `Cus_codigo`. Medido: 376 de 376 apontam para perfil existente. */
  perfil: string
  /** `Ipr_descricao`, truncado em 20 no legado. Só para o relatório. */
  descricao: string
  /** `Ipr_Indice` cru, como veio. A escala é aplicada no mapa. */
  indice: string
  ativo: boolean
}

export type DumpDePrecos = {
  perfis: readonly PerfilDoLegado[]
  indices: readonly IndiceDoLegado[]
}

export function lerPrecosDoLegado(base: string): DumpDePrecos {
  const perfis = lerCsv(base, 'custo.csv').map((l) => ({
    codigo: l.Cus_codigo ?? '',
    fornecedor: l.for_codigo ?? '',
    nome: l.Cus_Nome ?? '',
    ativo: ehAtivo(l.Cus_situacao),
    colunas: l,
  }))

  const indices = lerCsv(base, 'indice_preco.csv').map((l) => ({
    fornecedor: l.for_codigo ?? '',
    perfil: l.Ipr_custo ?? '',
    descricao: l.Ipr_descricao ?? '',
    indice: l.Ipr_Indice ?? '',
    ativo: ehAtivo(l.Ipr_situacao),
  }))

  return { perfis, indices }
}

/** Quantas casas decimais a escala do contrato guarda, em percentual e em índice. */
export const CASAS = 4

/**
 * `"9,7500"` → `97500`. Texto para inteiro, sem passar por float.
 *
 * Devolve `null` para vazio — que é diferente de zero e quem chama decide o que
 * fazer com a diferença. Lança para o que não é número, para o que tem ponto e
 * para a fração que não cabe nas 4 casas.
 */
export function escalar(bruto: string, campo: string): number | null {
  const valor = bruto.trim()
  if (valor === '') return null

  if (valor.includes('.')) {
    throw new Error(
      `${campo}: "${valor}" tem ponto. O decimal da fonte é a vírgula e o milhar não aparece em ` +
        'nenhuma das 761 linhas medidas — ler os dois formatos daria inteiros plausíveis e errados.',
    )
  }

  const negativo = valor.startsWith('-')
  const semSinal = negativo ? valor.slice(1) : valor
  const [inteira = '', fracao = ''] = semSinal.split(',')
  if (semSinal.split(',').length > 2 || !/^\d*$/.test(inteira) || !/^\d*$/.test(fracao)) {
    throw new Error(`${campo}: "${valor}" não é número decimal do legado.`)
  }
  if (inteira === '' && fracao === '') {
    throw new Error(`${campo}: "${valor}" não tem dígito nenhum.`)
  }
  if (fracao.length > CASAS && /[1-9]/.test(fracao.slice(CASAS))) {
    throw new Error(
      `${campo}: "${valor}" tem dígito significativo além da ${CASAS}ª casa. Truncar aqui ` +
        'decidiria que ele não importa — a escala do contrato tem 4 casas, e esta é uma decisão.',
    )
  }

  const ajustada = fracao.padEnd(CASAS, '0').slice(0, CASAS)
  const inteiro = Number(`${inteira || '0'}${ajustada}`)
  return negativo ? -inteiro : inteiro
}

/**
 * `Cus_FreteemCompra` e as outras flags: `True` é sim, e **vazio é não**.
 *
 * Medido nos 385: 278 `False` e 107 VAZIOS, zero `True`. O vazio é a coluna que
 * nunca foi tocada desde que entrou no legado, e lê-la como `true` inverteria a
 * base do frete em 28% dos perfis — mudando o valor de compra sem que nada
 * reprovasse. O `DEFAULT false` da coluna e o vazio da fonte concordam.
 */
export function ehVerdadeiro(valor: string | undefined): boolean {
  return valor?.trim().toLowerCase() === 'true'
}
