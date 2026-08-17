/**
 * O que um recurso publica para ordenar e filtrar.
 *
 * **A whitelist é uma só para `sortBy` e para `filters`** — é assim que o
 * contrato a descreve, e é assim que o front a lê (`FILTRAVEIS` é alias de
 * `ORDENAVEIS`). Duas listas iguais em lugares diferentes saem de sincronia sem
 * ninguém notar.
 *
 * O `variante` é do SERVIDOR, não da tela. O contrato não carrega o tipo do campo
 * — `variante` lá é decisão de qual controle desenhar e fica de fora de propósito
 * —, então quem sabe que `active` é booleano e `parentId` é uuid é aqui. Sem
 * isso, `eq` num booleano viraria comparação de texto contra `'true'`.
 */

export type Variante = 'text' | 'number' | 'boolean' | 'date' | 'uuid'

export type CampoListavel = {
  /** Expressão SQL da coluna, já qualificada pela tabela (`p.legal_name`). */
  coluna: string
  variante: Variante
}

/** Chave = nome do campo NO DTO, que é o nome que viaja. Nunca o nome da coluna. */
export type MapaDeCampos = Record<string, CampoListavel>
