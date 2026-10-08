/**
 * ESTÁGIO 3 — CARREGAR. O documento, os ambientes dele e a grade.
 *
 * Mesmo princípio de `sql.ts` e `sql-clientes.ts`, do qual este arquivo
 * reaproveita só o `texto()`: **idempotente por PROCURA, não por `ON CONFLICT`**.
 * `DO UPDATE` reescreveria o que o operador ajustou pela tela; `DO NOTHING`
 * esconderia que houve conflito. `WHERE NOT EXISTS` diz o que se quer dizer.
 *
 * O que muda em relação ao cliente é que aqui a unidade tem TRÊS níveis, e a
 * âncora de cada um é diferente:
 *
 * | nível | âncora | por quê |
 * |---|---|---|
 * | documento | `(tenant_id, number)` | `uq_quotes_number` já o exige único; é a única coluna do destino que carrega identidade vinda do legado |
 * | ambiente | `(tenant_id, quote_id, code)` | é a PK |
 * | item | `(tenant_id, quote_id, line_number)` | é a PK |
 *
 * **O destino não tem coluna para `Ven_CodigoPre`.** É por isso que a âncora do
 * documento é o número: não há outro lugar onde a identidade do legado pouse. A
 * consequência prática está no `LEIA-ME.md` — trocar `--numero` entre duas
 * execuções faz a segunda não reconhecer nada da primeira e tentar carregar tudo
 * de novo, com outro número. A transação única transforma isso num erro de chave
 * em vez de num histórico dobrado, e é a segunda razão de ela existir.
 *
 * ## Três níveis, três comandos — e por que não um só com CTEs
 *
 * Daria para escrever documento, ambientes e itens num comando só com CTEs que
 * escrevem. Não está escrito assim porque o item aponta para o ambiente por FK
 * composta, e a visibilidade de uma CTE que escreve para as OUTRAS CTEs do mesmo
 * comando é justamente o canto do Postgres onde "funciona no meu banco" mora.
 * Comandos separados dentro da mesma transação enxergam o que o anterior gravou,
 * sem depender de ordem de gatilho.
 *
 * O preço é o volume: são ~4 comandos por documento, e o arquivo do histórico
 * inteiro tem seis dígitos de comandos. Os itens de um documento entram TODOS num
 * comando (`VALUES` com uma linha por item da grade), que é o que mantém isso na
 * casa de 136 mil em vez de 700 mil.
 *
 * ## O cliente é PROCURADO, e não encontrá-lo não estoura nada
 *
 * `customer_id` é `NOT NULL` e aponta para `partners`; o legado tem
 * `Ven_CodVinculo`, que é o `Cli_Codigo`. O `INSERT` do documento é um
 * `INSERT ... SELECT FROM partner_tenant`: cliente que não está no banco produz
 * **zero linha**, sem erro. É deliberado — a fase 2 pode não ter rodado, ou ter
 * rejeitado aquele cadastro — e é perigoso pelo mesmo motivo: uma carga que
 * grava metade e diz "aplicado".
 *
 * Por isso o `--aplicar` CONFERE depois e nomeia o que não pousou (`historico.ts`).
 * Ambientes e itens desses documentos também entram zero linha, pela mesma
 * junção, e não por acaso: o `INSERT` deles parte de `quotes`/`orders`, então
 * documento ausente é grade ausente, nunca item órfão pendurado em nada.
 *
 * ## `SET LOCAL` da empresa, e por que há MAIS DE UM neste arquivo
 *
 * `quotes`, `orders` e as tabelas filhas têm `FORCE ROW LEVEL SECURITY` — a
 * política vale até para o dono do schema, que é quem roda isto. Sem a empresa
 * declarada, o `SELECT` de dentro do `NOT EXISTS` não enxergaria o que já entrou,
 * e a segunda execução tentaria carregar tudo de novo.
 *
 * A diferença para a fase 2 é que lá a empresa era UMA, dita na linha de comando.
 * Aqui ela vem do dado, documento a documento, e um arquivo pode carregar Vertz e
 * Via HF na mesma transação. Então os documentos saem AGRUPADOS por empresa, cada
 * grupo precedido do seu `set_config` — que é local à transação e vale até o
 * próximo. Ordenar por empresa não é estética: é o que permite um `set_config`
 * por grupo em vez de um por documento.
 *
 * O uuid da empresa não é escrito no arquivo: é resolvido pelo `code` dentro da
 * transação. Gravar o uuid tornaria o `.sql` válido só naquele banco, e a
 * primeira vez que alguém o rodasse noutro ele carregaria o histórico para a
 * empresa errada — ou para nenhuma, o que é pior, porque não dá erro.
 *
 * ## As sequências, no fim e não no começo
 *
 * `quote_number_seq` e `order_number_seq` numeram o documento NOVO. Carregar
 * 34.136 documentos históricos com número explícito não as move, e o primeiro
 * orçamento feito pela tela depois da carga sairia com o número 1 — que já
 * existe. `uq_quotes_number` o recusaria, e a tela responderia erro 500 até
 * alguém descobrir por quê.
 *
 * O `setval` do fim resolve, e ele **não lê `MAX(number)` da tabela**: com FORCE
 * RLS ligado, `MAX` enxergaria só a empresa declarada no momento, e a sequência é
 * do GRUPO. O máximo vem de quem gerou este arquivo, que viu os dois lados, e
 * o `GREATEST` com `last_value` garante que uma carga parcial (ou uma segunda
 * execução com menos documentos) nunca ANDE A SEQUÊNCIA PARA TRÁS.
 */

import type { DocumentoTraduzido, ItemTraduzido } from './mapa-vendas.ts'
import { texto } from './sql.ts'

/** Comenta as linhas de um bloco para o SQL continuar sendo SQL. */
function comentar(linhas: readonly string[]): string {
  return linhas.map((l) => `-- ${l}`).join('\n')
}

/** A empresa sai de `current_setting`, posto pelo preâmbulo do grupo. */
const EMPRESA = `current_setting('app.current_tenant')::uuid`

/**
 * Literal numérico, conferido aqui porque ele NÃO passa por `texto()`.
 *
 * Todo o resto do arquivo vira string com aspas dobradas; número entra cru, e cru
 * é onde uma injeção caberia. O mapa já garante a forma — esta é a segunda
 * fechadura, na porta por onde o valor de fato sai.
 */
function inteiro(valor: number | string): string {
  const bruto = String(valor)
  if (!/^-?\d+$/.test(bruto)) throw new Error(`Não é inteiro: ${JSON.stringify(bruto)}`)
  return bruto
}

/** Quantidade é `numeric(18,3)`; o mapa já a entrega com três casas. */
function decimal(valor: string): string {
  if (!/^-?\d+\.\d{3}$/.test(valor)) throw new Error(`Não é quantidade: ${JSON.stringify(valor)}`)
  return valor
}

/** `null` vira `NULL`; o resto vira literal de texto. */
function textoOuNulo(valor: string | null): string {
  return valor === null || valor === '' ? 'NULL' : texto(valor)
}

/** As tabelas de cada destino. O resto do arquivo não sabe os nomes. */
function tabelasDe(destino: DocumentoTraduzido['destino']) {
  return destino === 'quotes'
    ? { documento: 'quotes', ambiente: 'quote_environments', item: 'quote_items', pai: 'quote_id' }
    : { documento: 'orders', ambiente: 'order_environments', item: 'order_items', pai: 'order_id' }
}

/**
 * O `INSERT` do documento: procura o cliente, e só grava se o número não estiver lá.
 *
 * `expires_at` só aparece no orçamento — a `0016` recusou a coluna no pedido, e o
 * mapa já não a entrega para `orders`. Aqui isso é automático: as colunas saem do
 * `valores` que o mapa montou, e o que não está lá não é escrito.
 */
function blocoDoDocumento(doc: DocumentoTraduzido): string {
  const t = tabelasDe(doc.destino)
  const colunas = [
    'tenant_id',
    'number',
    'series',
    'status',
    'customer_id',
    'customer_name',
    ...doc.valores.keys(),
  ]
  const valores = [
    EMPRESA,
    inteiro(doc.numero),
    textoOuNulo(doc.serie),
    texto(doc.status),
    'pt.partner_id',
    texto(doc.clienteNome),
    ...[...doc.valores.entries()].map(([coluna, valor]) =>
      coluna === 'total_cents' || coluna === 'discount_percent' ? inteiro(valor) : texto(valor),
    ),
  ]

  if (doc.carimbo) {
    colunas.push(
      'policy_min_total_to_install_cents',
      'policy_min_installment_cents',
      'policy_max_installments',
    )
    valores.push(
      inteiro(doc.carimbo.acimaDe),
      inteiro(doc.carimbo.minimo),
      inteiro(Math.round(doc.carimbo.maximo)),
    )
  }

  return [
    comentar([
      `Ven_CodigoPre ${doc.chave} — ${doc.destino === 'quotes' ? 'orçamento' : 'pedido'} ` +
        `${doc.numero}${doc.serie ? `/${doc.serie}` : ''} — cliente ${doc.clienteCodigo}`,
      `empresa resolvida por ${doc.origemDaEmpresa}`,
    ]),
    `INSERT INTO ${t.documento} (${colunas.join(', ')})`,
    `SELECT ${valores.join(', ')}`,
    'FROM partner_tenant pt',
    `WHERE pt.tenant_id = ${EMPRESA} AND pt.code = ${texto(doc.clienteCodigo)}`,
    `  AND NOT EXISTS (`,
    `    SELECT 1 FROM ${t.documento} d`,
    `    WHERE d.tenant_id = ${EMPRESA} AND d.number = ${inteiro(doc.numero)}`,
    '  );',
  ].join('\n')
}

/**
 * Os ambientes: o do CATÁLOGO primeiro, a instância no documento depois.
 *
 * `quote_environments.code` é `uuid` e aponta para `catalog_lookups` (kind
 * `AMBIENTE`); a origem é `CodAmbiente int`. Sem uma linha no catálogo não há
 * uuid para pousar, e os 144.674 ambientes do histórico sumiriam — com eles, o
 * agrupamento do impresso, que é o que o cliente lê.
 *
 * Por isso o ambiente do catálogo é criado aqui quando falta, `WHERE NOT EXISTS`
 * por `(kind, code)`, que é a chave única da tabela. É ADITIVO e não colide com a
 * carga de listas de apoio que ainda vai existir: ela usa o mesmo `code` do
 * legado, então quem chegar depois encontra e não duplica.
 *
 * `catalog_lookups` é tabela da ORGANIZAÇÃO — não tem `tenant_id` e não tem RLS.
 * O nome dela é o do catálogo; o nome CONGELADO do documento vai para
 * `quote_environments.name`, como o legado já faz em `VenAmb_Descricao`.
 */
function blocoDosAmbientes(doc: DocumentoTraduzido): string[] {
  if (doc.ambientes.length === 0) return []
  const t = tabelasDe(doc.destino)
  const comandos: string[] = []

  for (const amb of doc.ambientes) {
    comandos.push(
      [
        `INSERT INTO catalog_lookups (kind, code, name)`,
        `SELECT 'AMBIENTE', ${texto(amb.codigo)}, ${texto(amb.nome)}`,
        'WHERE NOT EXISTS (',
        `  SELECT 1 FROM catalog_lookups WHERE kind = 'AMBIENTE' AND code = ${texto(amb.codigo)}`,
        ');',
      ].join('\n'),
    )
  }

  // Os tipos da primeira linha do `VALUES` são os da coluna inteira, e sem os
  // casts o Postgres a resolve como `text` — que casa com `varchar` por acaso e
  // não casaria com `integer`. Declarar na primeira linha é o que o torna
  // independente do que as outras trazem.
  const linhas = doc.ambientes
    .map((a, i) =>
      i === 0
        ? `    (${texto(a.codigo)}::varchar, ${texto(a.nome)}::varchar, ${inteiro(a.ordem)}::integer)`
        : `    (${texto(a.codigo)}, ${texto(a.nome)}, ${inteiro(a.ordem)})`,
    )
    .join(',\n')

  comandos.push(
    [
      `INSERT INTO ${t.ambiente} (tenant_id, ${t.pai}, code, name, sort_order)`,
      `SELECT ${EMPRESA}, d.id, cl.id, v.nome, v.ordem`,
      `FROM ${t.documento} d`,
      'JOIN (VALUES',
      linhas,
      '  ) AS v(codigo, nome, ordem) ON true',
      `JOIN catalog_lookups cl ON cl.kind = 'AMBIENTE' AND cl.code = v.codigo`,
      `WHERE d.tenant_id = ${EMPRESA} AND d.number = ${inteiro(doc.numero)}`,
      '  AND NOT EXISTS (',
      `    SELECT 1 FROM ${t.ambiente} e`,
      `    WHERE e.tenant_id = ${EMPRESA} AND e.${t.pai} = d.id AND e.code = cl.id`,
      '  );',
    ].join('\n'),
  )

  return comandos
}

/**
 * A grade inteira num comando só.
 *
 * O ambiente do item é resolvido por DUPLA junção — catálogo e depois a instância
 * no documento — e não pela primeira sozinha. A FK do destino é composta
 * (`tenant_id, quote_id, environment_code`): um uuid de catálogo que exista mas
 * cujo ambiente não tenha entrado NESTE documento derrubaria a transação. Com o
 * `LEFT JOIN` na instância, o item entra sem ambiente, que é caso previsto pelo
 * contrato ("item fora de ambiente") e é melhor que a grade inteira não entrar.
 *
 * `variant_id` fica NULO: não há carga de produto, e `product_variants` é
 * derivada de três tabelas do legado. O snapshot descritivo cobre a linha — é
 * para isso que ele existe no destino.
 */
function blocoDosItens(doc: DocumentoTraduzido): string | null {
  if (doc.itens.length === 0) return null
  const t = tabelasDe(doc.destino)
  // Casts na PRIMEIRA linha, e aqui eles não são zelo: `ambiente` é nulo na
  // maioria das grades, e um `VALUES` cuja primeira linha traz `NULL` sem tipo
  // deixa a coluna como `unknown`. A junção com `catalog_lookups.code` ainda
  // funcionaria por resolução implícita; `quantity` como `text` contra
  // `numeric(18,3)`, não.
  const linha = (i: ItemTraduzido, primeira: boolean) =>
    primeira
      ? `    (${inteiro(i.linha)}::integer, ${textoOuNulo(i.ambiente)}::varchar, ` +
        `${texto(i.descricao)}::varchar, ${decimal(i.quantidade)}::numeric, ` +
        `${inteiro(i.unitarioCentavos)}::bigint, ${inteiro(i.descontoPercentual)}::integer, ` +
        `${inteiro(i.totalCentavos)}::bigint)`
      : `    (${inteiro(i.linha)}, ${textoOuNulo(i.ambiente)}, ${texto(i.descricao)}, ` +
        `${decimal(i.quantidade)}, ${inteiro(i.unitarioCentavos)}, ` +
        `${inteiro(i.descontoPercentual)}, ${inteiro(i.totalCentavos)})`

  return [
    `INSERT INTO ${t.item} (tenant_id, ${t.pai}, line_number, environment_code, description, quantity, unit_price_cents, discount_percent, total_cents)`,
    `SELECT ${EMPRESA}, d.id, v.linha, e.code, v.descricao, v.quantidade, v.unitario, v.desconto, v.total`,
    `FROM ${t.documento} d`,
    'JOIN (VALUES',
    doc.itens.map((i, indice) => linha(i, indice === 0)).join(',\n'),
    '  ) AS v(linha, ambiente, descricao, quantidade, unitario, desconto, total) ON true',
    `LEFT JOIN catalog_lookups cl ON cl.kind = 'AMBIENTE' AND cl.code = v.ambiente`,
    `LEFT JOIN ${t.ambiente} e ON e.tenant_id = ${EMPRESA} AND e.${t.pai} = d.id AND e.code = cl.id`,
    `WHERE d.tenant_id = ${EMPRESA} AND d.number = ${inteiro(doc.numero)}`,
    '  AND NOT EXISTS (',
    `    SELECT 1 FROM ${t.item} i`,
    `    WHERE i.tenant_id = ${EMPRESA} AND i.${t.pai} = d.id AND i.line_number = v.linha`,
    '  );',
  ].join('\n')
}

/**
 * A empresa vira `app.current_tenant`, e não existir é motivo para parar.
 *
 * Sem o `RAISE`, `set_config` receberia `NULL`, todo `NOT EXISTS` do grupo
 * enxergaria zero linhas e a carga entraria com `tenant_id` nulo — que a
 * `NOT NULL` recusaria, mas com uma mensagem que não diz "você errou o código da
 * empresa no `--empresa`".
 */
function preambuloDaEmpresa(code: string): string {
  return [
    comentar([`empresa ${code}`]),
    'DO $etl$',
    'DECLARE',
    '  empresa uuid;',
    'BEGIN',
    `  SELECT id INTO empresa FROM tenants WHERE code = ${texto(code)};`,
    '  IF empresa IS NULL THEN',
    `    RAISE EXCEPTION 'Empresa % não existe em tenants. Rode o semeador antes.', ${texto(code)};`,
    '  END IF;',
    "  PERFORM set_config('app.current_tenant', empresa::text, true);",
    'END',
    '$etl$;',
  ].join('\n')
}

/**
 * As sequências param depois do maior número carregado. Ver o cabeçalho.
 *
 * `GREATEST` com `last_value` porque a sequência pode já estar adiante — um banco
 * que emitiu documento pela tela antes da carga não pode ter a numeração puxada
 * para trás, que é como duas telas passariam a receber o mesmo número.
 */
function avancarSequencias(documentos: readonly DocumentoTraduzido[]): string[] {
  const comandos: string[] = []
  for (const [destino, sequencia] of [
    ['quotes', 'quote_number_seq'],
    ['orders', 'order_number_seq'],
  ] as const) {
    const numeros = documentos.filter((d) => d.destino === destino).map((d) => Number(d.numero))
    if (numeros.length === 0) continue
    const maior = Math.max(...numeros)
    comandos.push(
      `SELECT setval('${sequencia}', GREATEST(${inteiro(maior)}, (SELECT last_value FROM ${sequencia})));`,
    )
  }
  return comandos
}

export type CabecalhoDeVendas = {
  fonte: string
  documentos: number
  importaveis: number
  rejeitados: number
  quotes: number
  orders: number
  itens: number
  ambientes: number
  numero: 'ven_codigo' | 'ven_codigopre'
  descricaoDeHoje: boolean
}

export function gerarSqlDeVendas(
  documentos: readonly DocumentoTraduzido[],
  cabecalho: CabecalhoDeVendas,
): string {
  // Ordem estável: empresa, destino, número. Duas execuções produzem o mesmo
  // texto — é o que permite comparar o SQL de hoje com o de ontem por `diff` — e
  // é o agrupamento que deixa um `set_config` servir a empresa inteira.
  const ordenados = [...documentos].sort(
    (a, b) =>
      a.empresa.localeCompare(b.empresa) ||
      a.destino.localeCompare(b.destino) ||
      Number(a.numero) - Number(b.numero),
  )

  const corpo: string[] = []
  let empresaAtual: string | null = null
  for (const doc of ordenados) {
    if (doc.empresa !== empresaAtual) {
      corpo.push('', preambuloDaEmpresa(doc.empresa), '')
      empresaAtual = doc.empresa
    }
    corpo.push(blocoDoDocumento(doc))
    corpo.push(...blocoDosAmbientes(doc))
    const itens = blocoDosItens(doc)
    if (itens) corpo.push(itens)
    corpo.push('')
  }

  return [
    comentar([
      'HISTÓRICO DE VENDA DO SOFTLUX — gerado por `scripts/etl/historico.ts`. Não editar à mão:',
      'a próxima execução reescreve o arquivo, não o banco.',
      '',
      `fonte: ${cabecalho.fonte}`,
      `${cabecalho.documentos} documento(s) no dump · ${cabecalho.importaveis} importável(is) · ${cabecalho.rejeitados} rejeitado(s)`,
      `${cabecalho.quotes} orçamento(s) · ${cabecalho.orders} pedido(s)`,
      `${cabecalho.ambientes} ambiente(s) · ${cabecalho.itens} item(ns)`,
      `número: ${cabecalho.numero}`,
      `descrição do item: ${cabecalho.descricaoDeHoje ? 'do cadastro de HOJE (blocker B6 — o documento antigo mostra a descrição atual)' : 'só a do próprio documento (pré-produto)'}`,
      '',
      'ADITIVO: nenhum documento existente é reescrito. Ver `sql-vendas.ts`.',
      'O relatório do `--relatorio` é parte do resultado, não enfeite.',
    ]),
    '',
    'BEGIN;',
    ...corpo,
    ...avancarSequencias(ordenados),
    '',
    'COMMIT;',
    '',
  ].join('\n')
}
