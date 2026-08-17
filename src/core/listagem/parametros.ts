/**
 * Acumulador de parâmetros ligados (`$1`, `$2`, …).
 *
 * Existe para que montar SQL por partes continue usando bind, e não
 * interpolação: cada pedaço da consulta pede o próximo marcador e nunca escreve
 * o valor. Concatenar um valor vindo do cliente numa string de SQL é a diferença
 * entre um filtro e uma injeção — e num montador de filtro dinâmico é
 * exatamente onde o descuido cabe.
 *
 * O que NÃO passa por aqui: nome de coluna e direção de ordenação. Esses não
 * aceitam bind em lugar nenhum, e por isso só entram na consulta vindos de
 * whitelist — nunca do texto que o cliente mandou.
 */
export class Parametros {
  readonly valores: unknown[] = []

  /** Guarda o valor e devolve o marcador que o representa na consulta. */
  proximo(valor: unknown): string {
    this.valores.push(valor)
    return `$${this.valores.length}`
  }
}
