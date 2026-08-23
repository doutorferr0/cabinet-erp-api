/**
 * O que um recurso publica para ordenar e filtrar.
 *
 * **Este tipo descreve UMA whitelist; quem tem duas é o `PlanoDeLista`** —
 * `campos` para `sortBy`, `filtraveis` para `filters`. O texto que estava aqui
 * dizia que a whitelist era uma só para os dois, e isso valia na maioria dos
 * recursos por coincidência, não por regra: sete das treze listagens publicam
 * `sortBy` sem publicar `filters`, e `/api/crm/opportunities` publica os dois com
 * listas DIFERENTES por decisão escrita no contrato (issue #62).
 *
 * Onde as duas coincidem, o recurso passa o mesmo mapa duas vezes — e continua
 * valendo o motivo do texto antigo: duas listas iguais escritas em lugares
 * diferentes saem de sincronia sem ninguém notar. O que mudou é que a igualdade
 * passou a ser declarada em vez de presumida.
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
  /** Vocabulário fechado quando o contrato publica um enum. */
  valores?: readonly string[]
}

/** Chave = nome do campo NO DTO, que é o nome que viaja. Nunca o nome da coluna. */
export type MapaDeCampos = Record<string, CampoListavel>
