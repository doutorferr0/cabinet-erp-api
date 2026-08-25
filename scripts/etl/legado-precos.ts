/**
 * ESTÁGIO 1 — EXTRAIR. O cadastro de PREÇO do Softlux: perfil de custo e índice.
 *
 * Duas tabelas, `Custo` (385 linhas) e `Indice_preco` (376), e as duas vivem em
 * `docs/legado/config/` — versionadas no repositório do front desde 2026-08-11.
 * Isso põe esta fase do lado do RBAC e não do lado do cliente: **não há dump para
 * o usuário exportar**, não há dado pessoal, e `--fonte` aponta para uma pasta
 * que já está no disco de quem clonou os dois repositórios.
 *
 * É por isso que este arquivo é curto e `legado-clientes.ts` não é: ele reaproveita
 * `lerCsv` de `fonte.ts` inteiro, com o BOM, o `;` e a guarda de aspas que já
 * estavam pagos. O que sobra aqui é a única coisa que `fonte.ts` não pode saber —
 * QUAIS colunas este trilho lê, e o que fazer quando o dump não as tem.
 *
 * ## A conferência vem antes da tradução, e não é zelo
 *
 * `lerCsv` devolve `Record<string, string>`: coluna que não existe lê `undefined`,
 * e `undefined` num campo numérico vira zero em silêncio. Um perfil de custo cheio
 * de zeros não parece defeito — parece um fornecedor sem negociação. Ele entraria
 * nos 385, passaria em todo `NOT EXISTS`, e o preço de venda sairia igual ao preço
 * de tabela para sempre.
 *
 * `conferirFonte` compara o cabeçalho REAL com a lista que o mapa lê, e devolve o
 * que falta. Quem chama para a carga inteira — nada entra pela metade.
 *
 * ## Por que a lista de colunas mora aqui e não no mapa
 *
 * O mapa (`mapa-precos.ts`) decide o que cada coluna VIRA. Este arquivo decide o
 * que o arquivo PRECISA ter. São perguntas diferentes: uma coluna que o mapa lê e
 * ignora (`Cus_TributacaoICMS`, que só classifica o caso de ouro) é obrigatória
 * aqui e não tem destino lá.
 */

import { type LinhaCsv, lerCsv } from './fonte.ts'

/** `custo.csv` — 385 perfis, um por condição comercial de fornecedor. */
export const ARQUIVO_CUSTO = 'custo.csv'

/** `indice_preco.csv` — 376 índices, um por perfil (medido: 376 `Ipr_custo` distintos). */
export const ARQUIVO_INDICE = 'indice_preco.csv'

/**
 * As colunas de `custo.csv` que este trilho lê.
 *
 * As três últimas não têm destino em `cost_profiles` e estão aqui assim mesmo:
 * `Cus_codigo` é a chave que `Indice_preco.Ipr_custo` referencia, e
 * `Cus_TributacaoICMS`/`Cus_Icms` são o que separa os 41 casos de ouro dos 335 que
 * dependem da decisão do contador. Sem elas, a conferência não sabe o que conferir.
 */
export const COLUNAS_DE_CUSTO = [
  'Cus_codigo',
  'for_codigo',
  'Cus_Nome',
  'Cus_desconto1',
  'Cus_desconto2',
  'Cus_desconto3',
  'Cus_desconto4',
  'Cus_IPI',
  'Cus_Frete',
  'Cus_Embalagens',
  'Cus_Financeira',
  'Cus_Simples',
  'Cus_outros',
  'Cus_PorcCartao',
  'Cus_CreditoICMS',
  'Cus_CreditoPIS',
  'Cus_CreditoCOFINS',
  'Cus_CustoFixo',
  'Cus_Desconto',
  'Cus_FreteemCompra',
  'Cus_situacao',
  'Cus_TributacaoICMS',
  'Cus_Icms',
] as const

/**
 * As colunas de `indice_preco.csv` que este trilho lê.
 *
 * As cinco de dinheiro (`Ipr_vl_*` e `Ipr_Lucro`) não viram coluna de banco
 * nenhuma: elas são a ENTRADA e a SAÍDA da mesma conta, gravadas pelo legado ao
 * longo de onze anos. São o teste de ouro — o dado que confere a aritmética em vez
 * de ser conferido por ela.
 */
export const COLUNAS_DE_INDICE = [
  'for_codigo',
  'Ipr_descricao',
  'Ipr_custo',
  'Ipr_Indice',
  'Ipr_situacao',
  'Ipr_vl_Tabela',
  'Ipr_vl_Custo',
  'Ipr_vl_venda',
  'Ipr_vl_Lucro',
  'Ipr_Lucro',
  'Ipr_vl_com_inter',
  'Ipr_vl_com_exter',
] as const

/** O que foi lido, e de onde — o relatório cita o caminho, não "o legado". */
export type FonteDePrecos = {
  base: string
  perfis: LinhaCsv[]
  indices: LinhaCsv[]
  colunasDeCusto: string[]
  colunasDeIndice: string[]
}

export function lerPrecos(base: string): FonteDePrecos {
  const perfis = lerCsv(base, ARQUIVO_CUSTO)
  const indices = lerCsv(base, ARQUIVO_INDICE)
  return {
    base,
    perfis,
    indices,
    colunasDeCusto: Object.keys(perfis[0] ?? {}),
    colunasDeIndice: Object.keys(indices[0] ?? {}),
  }
}

export type ProblemaDeFonte = { arquivo: string; coluna: string; queixa: string }

/**
 * As colunas que o mapa lê estão no arquivo?
 *
 * Só a AUSÊNCIA é problema. Coluna a mais é o normal — `custo.csv` tem 40 e este
 * trilho lê 23; as 17 restantes viram o inventário de "o que falta construir", que
 * o relatório imprime nomeado.
 */
export function conferirFonte(fonte: FonteDePrecos): ProblemaDeFonte[] {
  const problemas: ProblemaDeFonte[] = []
  const conferir = (arquivo: string, tem: readonly string[], precisa: readonly string[]): void => {
    const presentes = new Set(tem)
    for (const coluna of precisa) {
      if (!presentes.has(coluna)) {
        problemas.push({ arquivo, coluna, queixa: 'não está no cabeçalho do dump' })
      }
    }
  }
  conferir(ARQUIVO_CUSTO, fonte.colunasDeCusto, COLUNAS_DE_CUSTO)
  conferir(ARQUIVO_INDICE, fonte.colunasDeIndice, COLUNAS_DE_INDICE)

  if (fonte.perfis.length === 0) {
    problemas.push({ arquivo: ARQUIVO_CUSTO, coluna: '(arquivo)', queixa: 'nenhuma linha' })
  }
  if (fonte.indices.length === 0) {
    problemas.push({ arquivo: ARQUIVO_INDICE, coluna: '(arquivo)', queixa: 'nenhuma linha' })
  }
  return problemas
}
