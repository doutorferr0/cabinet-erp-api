/**
 * FILTRO ESTRUTURADO — `filters` + `joinOperator` do contrato, virando SQL.
 *
 * O contrato publica o parâmetro em `/api/products`, `/api/partners`,
 * `/api/crm/opportunities` e `/api/quotes`. Publicar e ignorar é **pior que não
 * ter**: a condição sai da tela, chega aqui, é descartada em silêncio, e a
 * listagem devolve tudo enquanto o painel mostra o filtro aplicado. O operador lê
 * "3 registros atendem" numa lista de 40 e não tem como saber de quem é o erro.
 *
 * Por isso três coisas são **400** e nenhuma é silêncio:
 *
 *   campo fora da whitelist · operador fora do vocabulário · recurso que não
 *   publica `filters`
 *
 * As mensagens são as MESMAS do servidor falso do front
 * (`src/mocks/api/filtro-do-servidor.ts`) — a fronteira é uma regra só, e regra
 * em duas cópias com textos diferentes vira duas regras.
 */

import { pedidoInvalido, TIPO } from '../http/problema.ts'
import type { CampoListavel, MapaDeCampos, Variante } from './campos.ts'
import type { Parametros } from './parametros.ts'

export const OPERADORES = [
  'iLike',
  'notILike',
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'isBetween',
  'inArray',
  'notInArray',
  'isEmpty',
  'isNotEmpty',
] as const

export type Operador = (typeof OPERADORES)[number]

export type Juncao = 'and' | 'or'

type Condicao = { field?: string; operator?: string; value?: unknown }

/**
 * `filters` (array JSON url-encoded) + `joinOperator` → uma expressão SQL, ou
 * `null` quando não veio filtro nenhum.
 *
 * `campos` indefinido = **o recurso não publica `filters`** (é o
 * `PlanoDeLista.filtraveis` ausente). Aí o filtro que chegar é 400, em vez de
 * resposta larga demais.
 */
export function sqlDoFiltro(
  bruto: string | undefined,
  juncaoBruta: string | undefined,
  campos: MapaDeCampos | undefined,
  p: Parametros,
): string | null {
  // A recusa vem ANTES do atalho de "não veio filtro", e a ordem é o que faz
  // `joinOperator` sozinho também ser 400 em recurso que não publica nenhum dos
  // dois. Invertida, ele passaria calado: `bruto` é `undefined`, a função
  // devolveria `null` e o parâmetro não publicado teria sido aceito — que é
  // metade do defeito da #62, e a metade que não deixa rastro na resposta.
  if (campos === undefined) {
    if (bruto === undefined && juncaoBruta === undefined) return null
    throw pedidoInvalido('Este recurso não publica o parâmetro filters.', TIPO.filtroInvalido)
  }
  if (bruto === undefined || bruto === '') return null

  let pedidos: unknown
  try {
    pedidos = JSON.parse(bruto)
  } catch {
    throw pedidoInvalido('filters não é JSON válido.', TIPO.filtroInvalido)
  }
  if (!Array.isArray(pedidos)) {
    throw pedidoInvalido('filters é um array JSON de condições.', TIPO.filtroInvalido)
  }
  if (pedidos.length === 0) return null

  const partes = (pedidos as Condicao[]).map((pedido) => umaCondicao(pedido, campos, p))
  // Junção ÚNICA para a lista inteira, como o contrato manda: junção por
  // condição permitiria `A e B ou C`, cuja precedência ninguém lê corretamente
  // numa lista sem parênteses.
  const juncao: Juncao = juncaoBruta === 'or' ? 'or' : 'and'
  return `(${partes.join(juncao === 'or' ? ' OR ' : ' AND ')})`
}

function umaCondicao(pedido: Condicao, campos: MapaDeCampos, p: Parametros): string {
  const campo = campos[pedido.field ?? '']
  if (campo === undefined) {
    throw pedidoInvalido(
      `Campo não filtrável: ${pedido.field}. A whitelist é ${Object.keys(campos).join(', ')}.`,
      TIPO.filtroInvalido,
    )
  }
  // Operador fora do vocabulário é 400 pela mesma razão do campo fora da
  // whitelist: a condição não recortaria nada e a listagem devolveria TUDO com a
  // tela mostrando o filtro aplicado.
  if (!(OPERADORES as readonly string[]).includes(pedido.operator ?? '')) {
    throw pedidoInvalido(
      `Operador inválido: ${pedido.operator}. O vocabulário é ${OPERADORES.join(', ')}.`,
      TIPO.filtroInvalido,
    )
  }

  const operador = pedido.operator as Operador
  const coluna = campo.coluna

  if (campo.valores !== undefined && operador !== 'isEmpty' && operador !== 'isNotEmpty') {
    // **Entrada vazia sai da conta ANTES de validar.** `String(valor ?? '')`
    // mapeava `null` para `''`, que nunca está na whitelist — e os ramos logo
    // abaixo descartam `undefined | null | ''` de propósito: em `inArray` para
    // não montar `IN ()`, em `isBetween` porque a ponta aberta é legítima. Sem
    // este filtro, `["active", null]` virava 400 num pedido que o próprio
    // operador aceita.
    const recebidos = (Array.isArray(pedido.value) ? pedido.value : [pedido.value])
      .filter((valor) => valor !== undefined && valor !== null && valor !== '')
      .map(String)
    const invalidos = recebidos.filter((valor) => !campo.valores?.includes(valor))
    if (invalidos.length > 0) {
      throw pedidoInvalido(
        `Valor inválido para ${pedido.field}: ${invalidos.join(', ')}. Aceitos: ${campo.valores.join(', ')}.`,
        TIPO.filtroInvalido,
      )
    }
  }

  if (operador === 'isEmpty') return `(${coluna} IS NULL OR ${coluna}::text = '')`
  if (operador === 'isNotEmpty') return `(${coluna} IS NOT NULL AND ${coluna}::text <> '')`

  if (operador === 'inArray' || operador === 'notInArray') {
    const lista = (Array.isArray(pedido.value) ? pedido.value : [pedido.value])
      .filter((v) => v !== undefined && v !== null && v !== '')
      .map(String)
    // Lista vazia não recorta nada — e "não recorta nada" tem de ser explícito,
    // não um `IN ()` que o Postgres recusa com erro de sintaxe.
    if (lista.length === 0) return operador === 'inArray' ? 'false' : 'true'
    const casa = `sem_acento(${coluna}::text) = ANY (SELECT sem_acento(v) FROM unnest(${p.proximo(
      lista,
    )}::text[]) AS v)`
    return operador === 'inArray' ? casa : `NOT (${casa})`
  }

  if (operador === 'isBetween') {
    const [de = '', ate = ''] = Array.isArray(pedido.value)
      ? (pedido.value as unknown[]).map((v) => (v === null || v === undefined ? '' : String(v)))
      : [String(pedido.value ?? ''), '']
    // Ponta em branco = extremo aberto, nas duas pontas. Exigir as duas travaria
    // o filtro no meio da digitação, que é quando a faixa ainda está sendo
    // montada. Faixa FECHADA nos dois extremos: "entre 01/08 e 05/08" inclui o 5.
    const limites: string[] = []
    if (de !== '') limites.push(`${ordenavel(campo)} >= ${valor(campo, de, p)}`)
    if (ate !== '') limites.push(`${ordenavel(campo)} <= ${valor(campo, ate, p)}`)
    return limites.length === 0 ? 'true' : `(${limites.join(' AND ')})`
  }

  const texto = escalar(pedido.value)

  switch (operador) {
    case 'iLike':
      return `sem_acento(${coluna}::text) LIKE ${trecho(texto, p)}`
    case 'notILike':
      // `NOT LIKE` sozinho deixaria de fora a linha com valor NULL, que a
      // pergunta "não contém X" claramente inclui.
      return `(${coluna} IS NULL OR sem_acento(${coluna}::text) NOT LIKE ${trecho(texto, p)})`
    case 'eq':
      return campo.variante === 'text'
        ? `sem_acento(${coluna}) = sem_acento(${p.proximo(texto)})`
        : `${coluna} = ${valor(campo, texto, p)}`
    case 'ne':
      return campo.variante === 'text'
        ? `(${coluna} IS NULL OR sem_acento(${coluna}) <> sem_acento(${p.proximo(texto)}))`
        : `(${coluna} IS NULL OR ${coluna} <> ${valor(campo, texto, p)})`
    case 'lt':
      return `${ordenavel(campo)} < ${valor(campo, texto, p)}`
    case 'lte':
      return `${ordenavel(campo)} <= ${valor(campo, texto, p)}`
    case 'gt':
      return `${ordenavel(campo)} > ${valor(campo, texto, p)}`
    default:
      return `${ordenavel(campo)} >= ${valor(campo, texto, p)}`
  }
}

/**
 * Lado esquerdo das comparações de ordem, no tipo em que a ordem faz sentido.
 *
 * **Campo numérico entra CRU.** `coluna::numeric` convertia a coluna, e coluna
 * convertida não é alcançável por índice: `ix_quotes_tenant_number` existe desde
 * a `0016` e ficava de fora, com `Filter: ((number)::numeric = ...)` varrendo
 * 75.005 linhas para devolver uma. Quem se ajusta é o lado DIREITO, em `valor`.
 */
function ordenavel(campo: CampoListavel): string {
  if (campo.variante === 'number') return campo.coluna
  if (campo.variante === 'date') return `${campo.coluna}::date`
  return `${campo.coluna}::text`
}

/**
 * Lado direito, convertido pelo tipo do campo — não pelo que o cliente mandou.
 *
 * **Número inteiro vira `bigint`, não `numeric`.** Com `numeric` dos dois lados,
 * o Postgres promove a COLUNA e o índice sai do plano. Com `bigint` à direita,
 * a coluna fica intacta nos três casos que o repositório tem: `bigint = bigint`
 * usa o índice; `integer = bigint` tem operador nativo e também usa; e
 * `numeric(18,3) = bigint` converte o lado direito, que é o barato.
 *
 * Valor com casa decimal continua em `numeric`: ali a promoção é inevitável, e
 * era o comportamento de antes — filtrar `1.5` numa coluna inteira devolve
 * lista vazia, não erro.
 */
function valor(campo: CampoListavel, bruto: string, p: Parametros): string {
  const cast: Record<Variante, string> = {
    text: '::text',
    number: '::numeric',
    boolean: '::boolean',
    date: '::date',
    uuid: '::uuid',
  }
  if (campo.variante === 'number' && /^-?\d+$/.test(bruto.trim())) {
    return `${p.proximo(bruto)}::bigint`
  }
  return `${p.proximo(bruto)}${cast[campo.variante]}`
}

/**
 * Trecho do `iLike`, com os curingas do LIKE escapados.
 *
 * Sem o escape, um `%` digitado pelo operador casaria com tudo e a listagem
 * responderia demais — resultado errado, em silêncio, que é o modo de falhar que
 * este contrato evita em todo lugar.
 */
function trecho(bruto: string, p: Parametros): string {
  const escapado = bruto.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
  return `'%' || sem_acento(${p.proximo(escapado)}) || '%' ESCAPE '\\'`
}

function escalar(valorBruto: unknown): string {
  if (Array.isArray(valorBruto)) return String(valorBruto[0] ?? '')
  return valorBruto === null || valorBruto === undefined ? '' : String(valorBruto)
}
