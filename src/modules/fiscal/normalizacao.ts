/**
 * NCM e CEST: o que chega mascarado e o que fica guardado.
 *
 * A tela do legado mostra `0000.00.00` e `00.000.00`, e é assim que esses
 * números circulam: quem cadastra copia do site da Receita, da tabela do
 * fornecedor ou de uma planilha, e cola com a pontuação junto. Guardar a
 * pontuação seria guardar duas verdades — `01013000` e `0101.30.00` são o mesmo
 * NCM e não se comparam como texto, então a busca da regra fiscal falharia por
 * causa de um ponto.
 *
 * ## A divergência com o CNPJ, declarada
 *
 * `partners` faz o oposto: exige o documento JÁ sem máscara e devolve 400 se
 * vier pontuado — "quem tira a pontuação é o front, na saída"
 * (`src/modules/parceiros/rotas.ts`). Aqui a normalização é do SERVIDOR, e a
 * diferença é de origem do dado, não de gosto: CNPJ o operador digita num campo
 * com máscara controlada pela tela, enquanto NCM e CEST chegam colados de fora,
 * de fontes que o front não controla. Recusar a colagem transformaria em erro de
 * validação o caminho mais comum de preencher o campo.
 *
 * O que os dois têm em comum é o que importa: **o banco guarda só dígito**, e o
 * `CHECK` da migração `0039` recusa qualquer outra coisa que chegue por outro
 * caminho — seed, ETL ou migração.
 */

import { camposInvalidos, type ErroDeCampo } from '../../core/http/problema.ts'

/** Separadores aceitos na colagem: ponto, hífen, barra e espaço. */
const SEPARADORES = /[.\-/\s]/g

const TAMANHOS = { ncm: 8, cest: 7 } as const

export type CampoFiscal = keyof typeof TAMANHOS

/**
 * Tira a máscara e confere o comprimento.
 *
 * Devolve `null` para vazio — nulo é caso REAL e comum nos dois campos: produto
 * sem NCM cadastrado existe, e CEST só faz sentido em mercadoria sujeita a
 * Substituição Tributária, que é minoria.
 *
 * Devolve `undefined` quando o valor não serve, e quem chama transforma isso em
 * 400 nomeando o campo. Aparar em silêncio é o que não pode acontecer: um NCM de
 * nove dígitos cortado para oito vira OUTRO NCM, válido, de outra mercadoria — e
 * a regra fiscal resolvida a partir dele estaria certa para um produto que não é
 * este.
 */
export function normalizar(bruto: unknown, campo: CampoFiscal): string | null | undefined {
  if (bruto === null || bruto === undefined) return null
  if (typeof bruto !== 'string') return undefined

  const limpo = bruto.replace(SEPARADORES, '')
  if (limpo === '') return null
  if (limpo.length !== TAMANHOS[campo]) return undefined
  if (!/^\d+$/.test(limpo)) return undefined
  return limpo
}

/**
 * A origem da mercadoria: tabela A da NT 2013.005 da Receita, valores 0 a 8.
 *
 * Enum FECHADO e público (0 nacional … 8 nacional com conteúdo de importação
 * acima de 70%), por isso vive como faixa e não como `catalog_lookups`: lookup é
 * para lista que o operador edita, e esta ele não pode editar — quem a edita é a
 * Receita, por norma.
 */
export function normalizarOrigem(bruto: unknown): number | null | undefined {
  if (bruto === null || bruto === undefined) return null
  if (typeof bruto !== 'number' || !Number.isInteger(bruto)) return undefined
  if (bruto < 0 || bruto > 8) return undefined
  return bruto
}

/**
 * Os três campos da aba `Tributação`, validados juntos.
 *
 * Juntos e não um a um porque `fields[]` do problem+json existe para dizer TUDO
 * o que está errado de uma vez: quem colou NCM e CEST errados corrige os dois na
 * mesma ida, em vez de descobrir o segundo depois de consertar o primeiro.
 */
export type TributacaoDoProduto = {
  origin: number | null
  ncm: string | null
  cest: string | null
}

export function conferirTributacao(corpo: {
  origin?: unknown
  ncm?: unknown
  cest?: unknown
}): TributacaoDoProduto {
  const erros: ErroDeCampo[] = []

  const origin = normalizarOrigem(corpo.origin)
  if (origin === undefined) {
    erros.push({ path: 'origin', message: 'Origem da mercadoria vai de 0 a 8.' })
  }

  const ncm = normalizar(corpo.ncm, 'ncm')
  if (ncm === undefined) {
    erros.push({ path: 'ncm', message: 'NCM tem 8 dígitos.' })
  }

  const cest = normalizar(corpo.cest, 'cest')
  if (cest === undefined) {
    erros.push({ path: 'cest', message: 'CEST tem 7 dígitos.' })
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  return { origin: origin ?? null, ncm: ncm ?? null, cest: cest ?? null }
}
