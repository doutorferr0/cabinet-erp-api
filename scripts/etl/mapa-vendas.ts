/**
 * ESTÁGIO 2 — MAPEAR. `Venda` vira DOIS agregados, e a empresa vem do dado.
 *
 * Este arquivo carrega as três decisões que o histórico obriga a tomar, e nenhuma
 * delas é de implementação: as três estão escritas fora daqui e são só obedecidas.
 *
 * ## 1. `Ven_Tipo` é ROTEAMENTO, não coluna
 *
 * No Softlux orçamento e pedido são a MESMA tabela `Venda`, discriminados por
 * `Ven_Tipo` ('O' 23.033 · 'P' 11.103). No Cabinet são dois AGREGADOS distintos,
 * com tabelas, sequências e ciclo próprios — a `0007` e a `0016` dizem por quê,
 * e o resumo é que converter lá APAGA o orçamento e aqui não pode apagar.
 *
 * Então a letra não vira valor de coluna nenhuma: ela decide para qual FAMÍLIA de
 * tabelas a linha vai. Uma letra que o vocabulário não conhece não vira 'O' por
 * padrão — o documento é rejeitado com o valor no relatório. Um padrão aqui
 * jogaria pedido no orçamento, e as duas telas mostrariam o mesmo documento com
 * dois números.
 *
 * ## 2. A empresa vem do `Emp_codigo`, e o cabeçalho pode não ter
 *
 * `tenant_id` é parte da PK no destino e `NOT NULL`. Na origem, `Emp_codigo` é
 * **NULLABLE em `Venda`** — e é NOT NULL em `VendaAmbiente`. É por isso que a
 * resolução olha o documento E os satélites: o cabeçalho responde quando pode, e
 * quando não pode quem responde é a linha filha, que carrega a mesma empresa.
 *
 * Duas coisas que ela NÃO faz:
 *
 * - **Não adivinha pela maioria.** 99,91% do volume está na empresa 1, e usar
 *   isso como padrão poria os 28 documentos das empresas 3 e 4 na Vertz — e eles
 *   sumiriam da empresa que os emitiu sem nenhum erro. Documento sem empresa em
 *   lugar nenhum é ÓRFÃO, é rejeitado, e sai nomeado no relatório.
 * - **Não escolhe entre satélites que discordam.** Ambiente dizendo 1 e item
 *   dizendo 3 é defeito de origem; carregar por qualquer um dos dois seria
 *   inventar metade de um documento na empresa errada.
 *
 * O de-para `Emp_codigo → tenants.code` é DECLARADO por quem roda (`--empresa
 * 1=VERTZ`), e não deduzido. A 2ª rodada do mapa de migração confirmou que
 * `Emp_codigo` casa com `empresa.CODLANC` por junção explícita no SQL do binário
 * — o que ela não diz é qual CODLANC é a Via HF, e essa é a diferença entre
 * conferir e supor. Código não declarado rejeita o documento, com o número na
 * mão.
 *
 * **`Emp_Codigo` em `VendaAmbiente` tem C maiúsculo**, e `Emp_codigo` em `Venda`
 * e `VendaProduto` tem minúsculo. É literal do catálogo, não descuido de quem
 * escreveu isto: com o nome errado a leitura devolve `undefined`, todo documento
 * de cabeçalho vazio vira órfão e o relatório culpa a origem.
 *
 * ## 3. O NÚMERO: os dois caminhos, medidos os dois
 *
 * `Ven_codigo` é o que se imprime (sempre em par com `ParSV_serie`, em todo
 * relatório do binário) e `Ven_CodigoPre` é a chave interna. No destino,
 * `uq_quotes_number` é `UNIQUE (number)` — único no GRUPO, sem a série junto.
 *
 * As duas colunas são candidatas e as duas custam:
 *
 * | `--numero` | o que preserva | o que custa |
 * |---|---|---|
 * | `ven_codigo` (padrão) | o número que o cliente tem no PDF | `Ven_codigo` só é único por (série, tipo). Onde duas séries repetem o número, o destino não aceita as duas |
 * | `ven_codigopre` | a carga inteira — é a PK, é único por construção | o número impresso MUDA em todo o histórico, e não há coluna no destino onde guardá-lo |
 *
 * O relatório conta as colisões dos DOIS a cada execução, como a conferência de
 * ouro da fase 3 mede os dois ramos do preço: assim o número não envelhece calado
 * e a escolha é feita com o tamanho do problema à vista, não por gosto.
 *
 * Em colisão, **nenhum dos documentos do grupo entra**. Deixar "o primeiro" seria
 * escolher no lugar de quem sabe qual é qual, e o descartado sumiria sem nome.
 *
 * ## O que este mapa NÃO resolve, e por que fica em branco em vez de errado
 *
 * `salesperson_id`, `professional_id`, `work_id` e `payment_term_id` são FKs para
 * cadastros que ainda não têm carga (colaborador, profissional, obra, condição de
 * pagamento). Ficam nulos e CONTADOS. Inventar id seria pior que a ausência, e
 * resolver por nome casaria homônimo — `Fun_Codigo` do legado, ainda por cima, é
 * CPF em 33 das 38 consultas que o binário faz (blocker B4).
 */

import { agruparPorDocumento, type DumpDeVendas, type LinhaDoLegado } from './legado-vendas.ts'

// ─── vocabulários ────────────────────────────────────────────────────────────

/** Para qual família de tabelas a letra manda o documento. */
export type Destino = 'quotes' | 'orders'

/**
 * `Ven_Tipo` → destino. 'V' (venda) existe no vocabulário do legado e tem ZERO
 * linhas na foto de 2026-08-10; não está aqui porque destino para ele não foi
 * decidido, e uma linha 'V' que apareça amanhã deve parar e ser perguntada, não
 * ser roteada por semelhança.
 */
export const DESTINO_POR_TIPO = new Map<string, Destino>([
  ['O', 'quotes'],
  ['P', 'orders'],
])

/**
 * `TpDoc char(3)` dos satélites → `Ven_Tipo char(1)` do cabeçalho.
 *
 * Medido na 2ª rodada do mapa de migração, por co-ocorrência no SQL da aplicação.
 * Serve para CONFERIR: satélite cujo `TpDoc` não corresponde ao tipo do
 * documento é vínculo torto, e entra no relatório em vez de ser costurado.
 */
export const TIPO_POR_TPDOC = new Map<string, string>([
  ['ORC', 'O'],
  ['PRO', 'P'],
  ['VEN', 'V'],
])

/** `Ven_Situacao` → `status`. Documento CANCELA, não desativa. */
export const SITUACAO = new Map<string, 'active' | 'cancelled'>([
  ['A', 'active'],
  ['C', 'cancelled'],
])

/** `Ven_TipoDesc` → `discount_mode`. */
export const MODO_DE_DESCONTO = new Map<string, 'product' | 'general'>([
  ['P', 'product'],
  ['G', 'general'],
])

// ─── o inventário: o que o legado tem e o destino não guarda ─────────────────

/**
 * As colunas de `Venda` que NÃO têm para onde ir, com o motivo.
 *
 * É o gêmeo do `SEM_DESTINO` da fase 2 e serve à mesma coisa: o relatório mede o
 * buraco a cada execução, e o dia em que uma migração abrir destino para uma
 * delas, tirá-la daqui é uma linha. São ~55 das 90 colunas, e a maior parte é
 * fiscal, frete e o par produto×serviço — o Cabinet não tem serviço no documento
 * de venda, e não tem acréscimo.
 */
export const SEM_DESTINO = new Map<string, string>([
  [
    'Ven_Orcamento',
    'o orçamento de origem do pedido. `orders.quote_id` existe e fica NULO: se o pedido do legado é CÓPIA do orçamento ou troca de tipo é o blocker B3, e ligar por semelhança de número inventaria a origem de 11 mil pedidos',
  ],
  ['Ven_DataConclusao', 'o destino tem `closed_at` (fechamento) e não guarda conclusão'],
  ['Ven_Eletricista', 'o Cabinet não tem eletricista no documento'],
  ['Ven_SubTotal', 'o destino guarda o total; subtotal é derivado dos itens'],
  ['Ven_AcrescimoPorc', 'o Cabinet tem desconto e NÃO tem acréscimo'],
  ['Ven_Acrescimo', 'o Cabinet tem desconto e NÃO tem acréscimo'],
  ['Ven_Desconto', 'o destino guarda o desconto em PERCENTUAL, não em valor'],
  ['Ven_PagReduzido', 'sem destino'],
  ['Ven_SubTotalProd', 'split produto×serviço: o destino tem um total só'],
  ['Ven_AcrescimoPorcProd', 'split produto×serviço, e acréscimo não existe no destino'],
  ['Ven_AcrescimoProd', 'split produto×serviço, e acréscimo não existe no destino'],
  ['Ven_DescontoPorcProd', 'split produto×serviço: o destino tem um desconto só'],
  ['Ven_DescontoProd', 'split produto×serviço: o destino tem um desconto só'],
  ['Ven_TotalProd', 'split produto×serviço: o destino tem um total só'],
  ['Ven_SubTotalServ', 'o Cabinet não tem serviço no documento de venda'],
  ['Ven_AcrescimoPorcServ', 'o Cabinet não tem serviço no documento de venda'],
  ['Ven_AcrescimoServ', 'o Cabinet não tem serviço no documento de venda'],
  ['Ven_DescontoPorcServ', 'o Cabinet não tem serviço no documento de venda'],
  ['Ven_DescontoServ', 'o Cabinet não tem serviço no documento de venda'],
  ['Ven_TotalServ', 'o Cabinet não tem serviço no documento de venda'],
  [
    'CatVen_Codigo',
    'categoria de venda: `sale_categories` existe no mapa de migração e `quotes` não tem coluna para ela',
  ],
  ['Ven_DescGanhoVenda', 'ganho sobre venda: sem destino'],
  ['Ven_AcrescGanhoVenda', 'ganho sobre venda: sem destino'],
  ['Ven_RtAutomatico', 'RT automática — blocker B2 do mapa de migração'],
  ['Ven_RtCalcular', 'RT automática — blocker B2 do mapa de migração'],
  ['Ven_LimiteDesconto', 'teto de desconto do documento; o carimbo do destino é o de PARCELAMENTO'],
  ['Ven_Requisicao', 'sem destino'],
  ['Ven_TemFinanceiro', 'flag de existência de financeiro; derivável, não copiável'],
  ['Ven_TemCompra', 'flag de existência de compra; derivável, não copiável'],
  ['Ven_TemEstoque', 'flag de existência de estoque; derivável, não copiável'],
  ['cen_codigo', 'centro de custo: sem destino'],
  ['Ven_FormaPagExtra', 'sem destino'],
  ['Ven_Exportacao', 'sem destino'],
  ['Ven_ValorCredito', 'crédito do cliente: sem destino no documento'],
  ['Ven_Migrado', 'marca a carga do modelo VELHO do próprio Softlux; não é dado do Cabinet'],
  ['Par_ComissaoVincParc', 'comissão: sem destino'],
  [
    'usr_dt_hr_criacao',
    'o destino tem `created_at` com `DEFAULT now()`; carimbo do legado não é o do Cabinet',
  ],
  ['usr_cod_alteracao', 'auditoria do legado: sem destino'],
  ['usr_dt_hr_alteracao', 'auditoria do legado: sem destino'],
  ['usr_cod_criacao', 'auditoria do legado: sem destino'],
  [
    'Mod_codigo',
    'MOTIVO do cancelamento (`Modo`, 26 linhas): `cancel_reason_id` aponta para `catalog_lookups` e não há carga de motivo',
  ],
  ['Ven_formaPagHist', 'sem destino'],
  ['Ven_LimiteDescontoFixo', 'sem destino'],
  ['Ven_LimiteDescontoFixoFormaPag', 'sem destino'],
  ['Ven_LimiteDescFixoFormaPagVl', 'sem destino'],
  ['Ven_CupomFiscalDAV', 'fiscal: sem destino'],
  ['Ven_FixaDescontoComissao', 'comissão: sem destino'],
  ['Ven_ComAmbiente', 'flag de "usa ambiente"; derivável de haver ambiente'],
  ['Ven_ICMSBase', 'fiscal: sem destino'],
  ['Ven_ICMSValor', 'fiscal: sem destino'],
  ['Ven_ICMSSTBase', 'fiscal: sem destino'],
  ['Ven_ImpostoRetido', 'fiscal: sem destino'],
  ['Ven_ICMSSTValor', 'fiscal: sem destino'],
  ['Par_impostofixoRT', 'RT — blocker B2'],
  ['Par_impostofixoComissao', 'comissão: sem destino'],
  ['TEF_CodFormaPag_Venda', 'TEF: sem destino'],
  ['Pco_codigo', 'sem destino'],
  ['Ven_DataEnvioDesm', 'desmontagem: sem destino'],
  ['Ven_ValorDIFAL', 'fiscal: sem destino'],
  ['Ven_ValorFrete', 'frete: sem destino'],
  ['Ven_HabilitarFrete', 'frete: sem destino'],
  ['Ven_PorcentagemFrete', 'frete: sem destino'],
  ['Ven_LiberaSeparacao', 'separação: o ciclo do destino tem estado próprio'],
  ['Ven_LiberaEntrega', 'entrega: o ciclo do destino tem estado próprio'],
  ['Ven_EnviarEmailEstoque', 'sem destino'],
  ['Ven_DataPrevEntrega', 'previsão de entrega: sem destino no cabeçalho'],
  ['Ven_TipoEntrega', 'sem destino'],
  [
    'Ven_TpVinculo',
    'discriminador do que `Ven_CodVinculo` aponta; domínio SEM DADO (não aparece comparado a literal em nenhum dos 5.774 comandos extraídos). As 86 junções são todas com `Clientes`',
  ],
])

/**
 * O terceiro balde: o destino TEM a coluna, e falta a CARGA da origem.
 *
 * Não é "sem destino" — `work_id`, `salesperson_id`, `professional_id` e
 * `payment_term_id` existem em `quotes` e em `orders`, com FK. É que os cadastros
 * de obra, colaborador, profissional e condição de pagamento ainda não têm fase
 * de ETL, e resolver por nome casaria homônimo. Ficam NULAS e são CONTADAS, e o
 * dia em que a carga da origem existir, o conserto é uma junção — não uma
 * migração.
 *
 * Separá-las do `SEM_DESTINO` é o que faz os dois números quererem dizer alguma
 * coisa: um mede o que falta CONSTRUIR no Cabinet, o outro o que falta CARREGAR.
 */
export const SEM_CARGA = new Map<string, string>([
  [
    'Fun_codigo',
    '`salesperson_id` — sem carga de colaborador; e `Fun_Codigo` é CPF em 33 das 38 consultas do binário (blocker B4)',
  ],
  ['Ind_codigo', '`professional_id` — sem carga de profissional'],
  ['Obr_codigo', '`work_id` — sem carga de obra, e `works` não guarda o código do legado'],
  ['Ven_formaPag', '`payment_term_id` — sem carga de condição de pagamento'],
])

/** As colunas de `VendaProduto` sem destino — 35 das 53. */
export const SEM_DESTINO_ITEM = new Map<string, string>([
  ['VenPro_QuantidadeOriginal', 'quantidade antes da alteração: sem destino'],
  ['VenPro_VlDescontoProc', 'desconto em percentual do legado; o destino recalcula do valor'],
  ['VenPro_Vlimposto', 'imposto por item: sem destino'],
  ['VenPro_ProdutoPai', 'composição/kit: sem destino'],
  ['VenPro_ProdutoSubPai', 'composição/kit: sem destino'],
  ['VenPro_ItemPai', 'composição/kit: sem destino'],
  ['VenPro_ItemSubPai', 'composição/kit: sem destino'],
  ['VenPro_Seq', 'composição/kit: sem destino'],
  ['VenPro_SeqItem', 'composição/kit: sem destino'],
  ['Ven_ValorCredito', 'crédito por item: sem destino'],
  ['pld_codindice', 'índice de preço aplicado: sem destino no item'],
  ['usr_dt_hr_criacao', 'auditoria do legado'],
  ['usr_cod_alteracao', 'auditoria do legado'],
  ['usr_dt_hr_alteracao', 'auditoria do legado'],
  ['usr_cod_criacao', 'auditoria do legado'],
  ['VenPro_PreProdFoto', 'foto do pré-produto: sem destino'],
  ['VenPro_circuito', 'circuito elétrico do projeto luminotécnico: sem destino'],
  ['VenPro_DataEntrega', 'sem destino no item'],
  ['VenPro_ICMSBase', 'fiscal por item: sem destino'],
  ['VenPro_ICMSValor', 'fiscal por item: sem destino'],
  ['VenPro_ICMSSTBase', 'fiscal por item: sem destino'],
  ['VenPro_ImpostoRetido', 'fiscal por item: sem destino'],
  ['VenPro_ICMSSTValor', 'fiscal por item: sem destino'],
  ['TbImp_codigo', 'tabela de imposto: sem destino'],
  ['CFOP_codigo', 'fiscal: sem destino no item de orçamento'],
  ['VenPro_CodigoPre', 'chave interna do item no legado'],
  ['prom_codigo', 'promoção: sem destino'],
  ['VenPro_VlPromocao', 'promoção: sem destino'],
  ['VenPro_ProcPromocao', 'promoção: sem destino'],
  ['VenPro_VlCadastroPromocao', 'promoção: sem destino'],
  ['VenPro_codigo', 'chave própria da linha no legado'],
  ['VenPro_tipoprod', 'tipo do produto na linha: sem destino'],
  ['ProdCaract_codigo', 'característica do produto: sem destino'],
  ['VenPro_DataRetornoPrevDesm', 'desmontagem: sem destino'],
  ['VenPro_DataEntregaDesm', 'desmontagem: sem destino'],
  ['VenPro_ValorDIFAL', 'fiscal: sem destino'],
  [
    'VenPro_simbolo',
    'símbolo do item; `unit` do destino ficou SEM ORIGEM no mapa de migração (§7.22) e mudar isso é decisão de lá, não daqui',
  ],
  ['VenPro_aplicacao', 'texto de aplicação: sem destino'],
  ['VenPro_Obs', 'observação da linha (`ntext`): sem destino'],
  ['Ven_Codigo', 'o número impresso, que o item repete do cabeçalho'],
  ['tam_codigo', 'tamanho: compõe a variante no mapa de migração, e não há carga de variante'],
])

// ─── as colunas que o mapa EXIGE em cada arquivo ─────────────────────────────

/** Sem estas, `traduzirVendas` não tem o que ler — e o silêncio seria a carga vazia. */
export const EXIGIDAS_DOCUMENTO = [
  'Ven_CodigoPre',
  'Ven_codigo',
  'ParSV_serie',
  'Ven_Tipo',
  'Ven_Situacao',
  'Emp_codigo',
  'Ven_CodVinculo',
  'Cli_Nome',
  'Ven_DescricaoVenda',
  'Pasta_codigo',
  'Ven_DataEmissao',
  'Ven_DataValidade',
  'Ven_DataFechaVenda',
  'Ven_TipoDesc',
  'Ven_DescontoPorc',
  'Ven_Total',
  'par_ParcelarVlAcima',
  'par_VlMinParcela',
  'par_QuantMaxParcela',
] as const

export const EXIGIDAS_AMBIENTE = [
  'VenAmb_TpDoc',
  'VenAmb_NDocPre',
  'CodAmbiente',
  'Emp_Codigo',
  'VenAmb_Descricao',
  'DescAmbiente',
] as const

export const EXIGIDAS_ITEM = [
  'Ven_CodigoPre',
  'Ven_Tipo',
  'VenPro_Item',
  'Pro_codnosso',
  'CodAmbiente',
  'Emp_codigo',
  'VenPro_Quantidade',
  'VenPro_VlUnitario',
  'VenPro_VlItem',
  'VenPro_Vldesconto',
  'VenPro_PreProduto',
  // Exigida mesmo sem `--descricao-de-hoje`: sem ela na exportação, ligar a
  // bandeira não daria erro — daria 549.830 itens contados como "sem descrição",
  // e o operador leria isso como decisão do B6 em vez de dump incompleto.
  'Pro_descricao',
] as const

export type ProblemaNoDump = { arquivo: string; coluna: string; queixa: string }

/**
 * Confere os três cabeçalhos contra o que o mapa espera.
 *
 * Mesma doença e mesmo remédio da fase 2: mapa e fonte se separam, a carga roda
 * inteira e grava campo em branco sem avisar. Coluna a MAIS não reprova — vira
 * "desconhecida" no relatório, porque recusar a carga porque o Softlux ganhou uma
 * coluna transformaria informação em bloqueio.
 */
export function conferirDump(dump: DumpDeVendas): ProblemaNoDump[] {
  const problemas: ProblemaNoDump[] = []
  const conferir = (arquivo: string, colunas: readonly string[], exigidas: readonly string[]) => {
    const presentes = new Set(colunas)
    for (const coluna of exigidas) {
      if (!presentes.has(coluna)) {
        problemas.push({ arquivo, coluna, queixa: 'o mapa lê esta coluna e o dump não a tem' })
      }
    }
  }
  conferir('documentos', dump.documentos.colunas, EXIGIDAS_DOCUMENTO)
  conferir('ambientes', dump.ambientes.colunas, EXIGIDAS_AMBIENTE)
  conferir('itens', dump.itens.colunas, EXIGIDAS_ITEM)
  return problemas
}

// ─── feitios: o que cada tipo do legado vira ─────────────────────────────────

/**
 * `float` do legado → centavos.
 *
 * **`Ven_Total` e todos os totais de `Venda` são `float`, não `money`** (T3 do
 * mapa de migração), e é isso que faz esta função existir em vez de um
 * `Number(x) * 100`. Duas armadilhas, as duas medidas:
 *
 * 1. **A vírgula é o separador DECIMAL** na exportação brasileira. `1234,56` com
 *    `Number()` dá `NaN`, e `NaN * 100` arredondado vira 0 — um documento de mil
 *    reais entrando como zero, calado.
 * 2. **`x * 100` erra no binário.** `19.99 * 100` é `1998.9999999999998`, e
 *    `Math.trunc` disso é 1998. O `Math.round` conserta o centavo; o que ele não
 *    conserta é a soma dos itens não bater com o total do cabeçalho, que é do
 *    dado e não da conta — por isso a conferência de item×cabeçalho existe.
 *
 * Ponto E vírgula no mesmo valor é recusado: `1.234,56` e `1,234.56` são o mesmo
 * texto com dois significados, e escolher um vira erro de três ordens de
 * grandeza.
 */
export function paraCentavos(bruto: string): number | null | { recusa: string } {
  const valor = bruto.trim()
  if (valor === '') return null
  if (valor.includes('.') && valor.includes(',')) {
    return { recusa: `tem ponto E vírgula (${valor}) — não dá para saber qual é o decimal` }
  }
  const numero = Number(valor.replace(',', '.'))
  if (!Number.isFinite(numero)) return { recusa: `não é número: ${JSON.stringify(valor)}` }
  return Math.round(numero * 100)
}

/** O mesmo, para número solto (quantidade, percentual). */
export function paraNumero(bruto: string): number | null | { recusa: string } {
  const valor = bruto.trim()
  if (valor === '') return null
  if (valor.includes('.') && valor.includes(',')) {
    return { recusa: `tem ponto E vírgula (${valor}) — não dá para saber qual é o decimal` }
  }
  const numero = Number(valor.replace(',', '.'))
  if (!Number.isFinite(numero)) return { recusa: `não é número: ${JSON.stringify(valor)}` }
  return numero
}

/**
 * Percentual do legado → o inteiro de QUATRO casas implícitas do destino.
 *
 * `discount_percent` é `integer` com 10000 = 1% (a `0007` diz por extenso), então
 * 10% do legado vale 100000 aqui. Multiplicar por 100 — o reflexo de quem vem do
 * dinheiro — daria 1000, que o destino lê como 0,1%: um desconto de dez por cento
 * virando um de um décimo de por cento em 34 mil documentos, dentro da faixa que
 * o `CHECK` aceita, invisível.
 */
export function paraPercentual(bruto: string): number | null | { recusa: string } {
  const numero = paraNumero(bruto)
  if (numero === null || typeof numero === 'object') return numero
  if (numero < 0 || numero > 100) return { recusa: `percentual fora de 0–100: ${numero}` }
  return Math.round(numero * 10000)
}

/** `aaaa-mm-dd[ hh:mm:ss]` (datetime do SSMS) ou `dd/mm/aaaa` → ISO. */
export function paraIso(bruto: string): string | null {
  const valor = bruto.trim()
  if (valor === '') return null
  const brasileira = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(valor)
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(valor)
  const texto = brasileira
    ? `${brasileira[3]}-${brasileira[2]}-${brasileira[1]}`
    : iso
      ? `${iso[1]}-${iso[2]}-${iso[3]}`
      : null
  if (texto === null) return null
  // `31/02/2020` casa a expressão e não existe no calendário; e o ano 0, que o
  // JS aceita e o Postgres não, derrubaria a transação inteira por uma data que
  // o legado guardou como texto. Ver `mapa-clientes.ts`, que pagou este.
  const data = new Date(`${texto}T00:00:00Z`)
  if (Number.isNaN(data.getTime()) || data.toISOString().slice(0, 10) !== texto) return null
  const ano = Number(texto.slice(0, 4))
  return ano >= 1800 && ano <= 2200 ? texto : null
}

// ─── o que sai daqui ─────────────────────────────────────────────────────────

export type AmbienteTraduzido = {
  /** `CodAmbiente`, que vira `catalog_lookups.code` do kind `AMBIENTE`. */
  codigo: string
  /** `VenAmb_Descricao` — CONGELADO no documento, como no legado. */
  nome: string
  ordem: number
}

export type ItemTraduzido = {
  /** `VenPro_Item` — a coluna `Item` da grade, e parte da PK do destino. */
  linha: number
  descricao: string
  ambiente: string | null
  quantidade: string
  unitarioCentavos: number
  totalCentavos: number
  descontoPercentual: number
}

export type DocumentoTraduzido = {
  /** `Ven_CodigoPre`. Não vai para coluna nenhuma — é a costura e o endereço. */
  chave: string
  destino: Destino
  /** `tenants.code`, resolvido pelo de-para declarado. */
  empresa: string
  /** Como a empresa foi decidida — entra no relatório, não no banco. */
  origemDaEmpresa: 'cabeçalho' | 'ambiente' | 'item'
  numero: string
  /**
   * `Ven_codigo`, o número que o cliente tem no PDF — SEMPRE, mesmo quando
   * `--numero ven_codigopre` mandou outro para o banco.
   *
   * Ele fica aqui para a medição do caminho NÃO escolhido continuar possível.
   * Sem isso, rodar com `ven_codigopre` deixava de contar as colisões de
   * `Ven_codigo`, e o relatório dizia zero — o número que decide a escolha
   * desaparecia justamente depois de ela ter sido feita.
   */
  numeroImpresso: string
  serie: string | null
  status: 'active' | 'cancelled'
  /** `Ven_CodVinculo` → `partner_tenant.code`. O SQL resolve o uuid. */
  clienteCodigo: string
  clienteNome: string
  valores: ReadonlyMap<string, string>
  /** Os três do carimbo de parcelamento, ou nenhum: a `0048` os prende juntos. */
  carimbo: { acimaDe: number; minimo: number; maximo: number } | null
  ambientes: readonly AmbienteTraduzido[]
  itens: readonly ItemTraduzido[]
}

export type Rejeicao = { chave: string; numero: string; motivo: string }

export type Relatorio = {
  documentos: number
  importaveis: number
  porDestino: { quotes: number; orders: number }
  rejeitados: Rejeicao[]
  /** Como a empresa foi resolvida, contada. Cabeçalho vazio é a regra, não a exceção. */
  origemDaEmpresa: { cabecalho: number; ambiente: number; item: number }
  /** Colisão de número nos DOIS caminhos, sempre medida. Ver o cabeçalho. */
  colisoes: { venCodigo: number; venCodigoPre: number }
  itens: { lidos: number; importaveis: number; semDocumento: number; semDescricao: number }
  ambientes: { lidos: number; importaveis: number; semDocumento: number }
  /** Soma dos itens contra o total do cabeçalho — a conferência que T3 exige. */
  totalDivergente: { chave: string; cabecalho: number; itens: number }[]
  /** Quantidade com mais de 3 casas: o teto do destino corta, e T4 manda medir. */
  quantidadeTruncada: number
  /** FKs sem carga de origem. Ficam nulas, e o relatório diz quantas. */
  semCarga: { vendedor: number; profissional: number; obra: number; condicaoDePagamento: number }
  carimbosPelaMetade: number
  vocabularioDesconhecido: Map<string, Map<string, number>>
  colunasSemDestino: { coluna: string; motivo: string }[]
  colunasDesconhecidas: string[]
  /** `Ven_TpVinculo` é domínio SEM DADO. Medir é de graça e responde o blocker. */
  tiposDeVinculo: Map<string, number>
}

export type OpcoesDeTraducao = {
  /** `Emp_codigo` → `tenants.code`, DECLARADO por quem roda. Ver o cabeçalho. */
  empresas: ReadonlyMap<string, string>
  /** De onde sai `number`. Ver a tabela do cabeçalho. */
  numero: 'ven_codigo' | 'ven_codigopre'
  /**
   * Deixa a descrição do item vir do cadastro de HOJE (blocker B6).
   *
   * `quote_items.description` é `NOT NULL` e `VendaProduto` não congela
   * descrição: o legado a busca em `produtos` na hora de imprimir. Reconstruir
   * por junção com o cadastro de hoje faz o documento de 2020 mostrar a
   * descrição de 2026 sob o preço de 2020 — o mapa de migração chama isso de
   * decisão de negócio com peso jurídico, e o que ele proíbe é migrar calado e
   * chamar de snapshot.
   *
   * Então a opção existe, o padrão é `false`, e com ela desligada só entram os
   * itens cuja descrição vem do PRÓPRIO documento (`VenPro_PreProduto`, o
   * pré-produto). Os outros são contados e não entram.
   */
  descricaoDeHoje: boolean
}

// ─── a tradução ──────────────────────────────────────────────────────────────

function contar(mapa: Map<string, Map<string, number>>, coluna: string, valor: string): void {
  const porValor = mapa.get(coluna) ?? new Map<string, number>()
  porValor.set(valor, (porValor.get(valor) ?? 0) + 1)
  mapa.set(coluna, porValor)
}

/**
 * A empresa do documento: cabeçalho primeiro, satélites depois, discordância nunca.
 *
 * A ordem não é preferência estética — o cabeçalho é o que o operador preencheu
 * naquela tela, e o satélite é a cópia que o sistema propagou. Quando os dois
 * existem e discordam, quem manda é o cabeçalho, porque foi o que a tela gravou;
 * a discordância entre SATÉLITES, essa não tem desempate e rejeita.
 */
export function resolverEmpresa(
  cabecalho: string,
  dosAmbientes: readonly string[],
  dosItens: readonly string[],
): { codigo: string; origem: 'cabeçalho' | 'ambiente' | 'item' } | { erro: string } {
  const doCabecalho = cabecalho.trim()
  if (doCabecalho !== '') return { codigo: doCabecalho, origem: 'cabeçalho' }

  const distintos = (valores: readonly string[]) => [
    ...new Set(valores.map((v) => v.trim()).filter((v) => v !== '')),
  ]

  const ambientes = distintos(dosAmbientes)
  if (ambientes.length > 1) {
    return { erro: `os ambientes discordam da empresa: ${ambientes.join(', ')}` }
  }
  const itens = distintos(dosItens)
  if (itens.length > 1) {
    return { erro: `os itens discordam da empresa: ${itens.join(', ')}` }
  }
  if (ambientes.length === 1 && itens.length === 1 && ambientes[0] !== itens[0]) {
    return { erro: `ambiente diz empresa ${ambientes[0]} e item diz ${itens[0]}` }
  }
  const achado = ambientes[0] ?? itens[0]
  if (achado === undefined) {
    return {
      erro:
        'ÓRFÃO: `Emp_codigo` vazio no cabeçalho e nenhum ambiente ou item para dizer a empresa. ' +
        'Não há maioria a aplicar — 99,91% do volume estar na empresa 1 não faz este documento ' +
        'ser dela',
    }
  }
  return { codigo: achado, origem: ambientes[0] !== undefined ? 'ambiente' : 'item' }
}

/** Traduz o histórico inteiro, e conta tudo que não coube. */
export function traduzirVendas(
  dump: DumpDeVendas,
  opcoes: OpcoesDeTraducao,
): { documentos: DocumentoTraduzido[]; relatorio: Relatorio } {
  const ambientesPorDoc = agruparPorDocumento(dump.ambientes)
  const itensPorDoc = agruparPorDocumento(dump.itens)

  const relatorio: Relatorio = {
    documentos: dump.documentos.linhas.length,
    importaveis: 0,
    porDestino: { quotes: 0, orders: 0 },
    rejeitados: [],
    origemDaEmpresa: { cabecalho: 0, ambiente: 0, item: 0 },
    colisoes: { venCodigo: 0, venCodigoPre: 0 },
    itens: {
      lidos: dump.itens.linhas.length,
      importaveis: 0,
      semDocumento: 0,
      semDescricao: 0,
    },
    ambientes: { lidos: dump.ambientes.linhas.length, importaveis: 0, semDocumento: 0 },
    totalDivergente: [],
    quantidadeTruncada: 0,
    semCarga: { vendedor: 0, profissional: 0, obra: 0, condicaoDePagamento: 0 },
    carimbosPelaMetade: 0,
    vocabularioDesconhecido: new Map(),
    colunasSemDestino: [],
    colunasDesconhecidas: [],
    tiposDeVinculo: new Map(),
  }

  const conhecidas = new Set<string>([
    ...EXIGIDAS_DOCUMENTO,
    ...SEM_DESTINO.keys(),
    ...SEM_CARGA.keys(),
  ])
  for (const coluna of dump.documentos.colunas) {
    const motivo = SEM_DESTINO.get(coluna)
    if (motivo !== undefined) relatorio.colunasSemDestino.push({ coluna, motivo })
    else if (!conhecidas.has(coluna)) relatorio.colunasDesconhecidas.push(coluna)
  }

  // A costura ao contrário: satélite cujo documento não veio no dump. Some sem
  // isto, e o relatório diria que a carga está completa.
  const chavesDoDump = new Set(dump.documentos.linhas.map((l) => l.chave))
  for (const linha of dump.ambientes.linhas) {
    if (!chavesDoDump.has(linha.chave)) relatorio.ambientes.semDocumento++
  }
  for (const linha of dump.itens.linhas) {
    if (!chavesDoDump.has(linha.chave)) relatorio.itens.semDocumento++
  }

  const traduzidos: DocumentoTraduzido[] = []
  const rejeitar = (linha: LinhaDoLegado, motivo: string) => {
    relatorio.rejeitados.push({
      chave: linha.chave,
      numero: (linha.campos.Ven_codigo ?? '').trim(),
      motivo,
    })
  }

  for (const linha of dump.documentos.linhas) {
    const campos = linha.campos
    const ambientes = ambientesPorDoc.get(linha.chave) ?? []
    const itens = itensPorDoc.get(linha.chave) ?? []

    const tipo = (campos.Ven_Tipo ?? '').trim().toUpperCase()
    const destino = DESTINO_POR_TIPO.get(tipo)
    if (destino === undefined) {
      contar(relatorio.vocabularioDesconhecido, 'Ven_Tipo', tipo)
      rejeitar(
        linha,
        `\`Ven_Tipo\` ${JSON.stringify(tipo)} não roteia para orçamento ('O') nem pedido ('P')`,
      )
      continue
    }

    const situacao = (campos.Ven_Situacao ?? '').trim().toUpperCase()
    const status = SITUACAO.get(situacao)
    if (status === undefined) {
      contar(relatorio.vocabularioDesconhecido, 'Ven_Situacao', situacao)
      rejeitar(
        linha,
        `\`Ven_Situacao\` ${JSON.stringify(situacao)} não é 'A' nem 'C'. O destino tem ` +
          '`status NOT NULL` com padrão `active`, e aceitar o padrão marcaria como ativo um ' +
          'documento que pode estar cancelado',
      )
      continue
    }

    const empresa = resolverEmpresa(
      campos.Emp_codigo ?? '',
      ambientes.map((a) => a.campos.Emp_Codigo ?? ''),
      itens.map((i) => i.campos.Emp_codigo ?? ''),
    )
    if ('erro' in empresa) {
      rejeitar(linha, empresa.erro)
      continue
    }
    const code = opcoes.empresas.get(empresa.codigo)
    if (code === undefined) {
      rejeitar(
        linha,
        `\`Emp_codigo\` ${empresa.codigo} (de ${empresa.origem}) não está no de-para. ` +
          `Declare com \`--empresa ${empresa.codigo}=<tenants.code>\``,
      )
      continue
    }

    const numeroImpresso = (campos.Ven_codigo ?? '').trim().replace(/[.,]0+$/, '')
    const numero = opcoes.numero === 'ven_codigo' ? numeroImpresso : linha.chave
    if (numero === '' || !/^\d+$/.test(numero)) {
      rejeitar(
        linha,
        opcoes.numero === 'ven_codigo'
          ? '`Ven_codigo` (o número impresso) está vazio ou não é inteiro, e `number` é ' +
              '`NOT NULL` no destino. Use `--numero ven_codigopre` ou corrija a origem'
          : `\`Ven_CodigoPre\` inválido: ${JSON.stringify(linha.chave)}`,
      )
      continue
    }

    const cliente = (campos.Ven_CodVinculo ?? '').trim()
    const nome = (campos.Cli_Nome ?? '').trim()
    const vinculo = (campos.Ven_TpVinculo ?? '').trim()
    relatorio.tiposDeVinculo.set(vinculo, (relatorio.tiposDeVinculo.get(vinculo) ?? 0) + 1)
    if (cliente === '' || nome === '') {
      rejeitar(
        linha,
        cliente === ''
          ? '`Ven_CodVinculo` vazio: `customer_id` é `NOT NULL` no destino e não há cliente a ' +
              'apontar'
          : '`Cli_Nome` vazio: `customer_name` é `NOT NULL` e é CONGELADO — em branco seria um ' +
              'documento sem o nome de quem o recebeu',
      )
      continue
    }

    const valores = new Map<string, string>()
    const recusar = (motivo: string) => rejeitar(linha, motivo)

    const total = paraCentavos(campos.Ven_Total ?? '')
    if (typeof total === 'object' && total !== null) {
      recusar(`\`Ven_Total\` ${total.recusa}`)
      continue
    }
    if (total !== null && total < 0) {
      recusar(`\`Ven_Total\` negativo (${total}), e o destino tem \`total_cents >= 0\``)
      continue
    }
    valores.set('total_cents', String(total ?? 0))

    const desconto = paraPercentual(campos.Ven_DescontoPorc ?? '')
    if (typeof desconto === 'object' && desconto !== null) {
      recusar(`\`Ven_DescontoPorc\` ${desconto.recusa}`)
      continue
    }
    valores.set('discount_percent', String(desconto ?? 0))

    const modo = MODO_DE_DESCONTO.get((campos.Ven_TipoDesc ?? '').trim().toUpperCase())
    if (modo === undefined && (campos.Ven_TipoDesc ?? '').trim() !== '') {
      contar(relatorio.vocabularioDesconhecido, 'Ven_TipoDesc', (campos.Ven_TipoDesc ?? '').trim())
    }
    valores.set('discount_mode', modo ?? 'product')

    for (const [coluna, destinoDaColuna] of [
      ['Ven_DataEmissao', 'issued_at'],
      ['Ven_DataValidade', 'expires_at'],
      ['Ven_DataFechaVenda', 'closed_at'],
    ] as const) {
      // `expires_at` só existe no orçamento — a `0016` recusou a coluna no pedido
      // porque um NULL que só metade das linhas usa passa a significar duas
      // coisas. Levá-la para `orders` seria erro de coluna inexistente no
      // `INSERT`, e o pedido do legado tem validade preenchida.
      if (destino === 'orders' && destinoDaColuna === 'expires_at') continue
      const iso = paraIso(campos[coluna] ?? '')
      if (iso !== null) valores.set(destinoDaColuna, iso)
    }

    // A validade anterior à emissão é recusada pelo `CHECK` do destino, e é caso
    // real: documento importado do modelo velho com validade zerada. Cai fora a
    // VALIDADE, não o documento — um orçamento sem data de validade continua
    // sendo o orçamento; um orçamento perdido não volta.
    const emissao = valores.get('issued_at')
    const validade = valores.get('expires_at')
    if (emissao !== undefined && validade !== undefined && validade < emissao) {
      valores.delete('expires_at')
      contar(relatorio.vocabularioDesconhecido, 'Ven_DataValidade', 'anterior à emissão')
    }

    const descricao = (campos.Ven_DescricaoVenda ?? '').trim()
    if (descricao !== '') valores.set('project_name', descricao.slice(0, 200))
    const pasta = (campos.Pasta_codigo ?? '').trim().replace(/[.,]0+$/, '')
    if (pasta !== '') valores.set('folder_number', pasta.slice(0, 30))
    const serie = (campos.ParSV_serie ?? '').trim()

    // O carimbo da política de parcelamento: os TRÊS ou NENHUM (`0048`). Meio
    // carimbo é um documento que declara teto e não declara mínimo, e o `CHECK`
    // do destino recusa a transação inteira.
    const acimaDe = paraCentavos(campos.par_ParcelarVlAcima ?? '')
    const minimo = paraCentavos(campos.par_VlMinParcela ?? '')
    const maximo = paraNumero(campos.par_QuantMaxParcela ?? '')
    const carimboInteiro =
      typeof acimaDe === 'number' && typeof minimo === 'number' && typeof maximo === 'number'
    if (!carimboInteiro && (acimaDe !== null || minimo !== null || maximo !== null)) {
      relatorio.carimbosPelaMetade++
    }

    if ((campos.Fun_codigo ?? '').trim() !== '') relatorio.semCarga.vendedor++
    if ((campos.Ind_codigo ?? '').trim() !== '') relatorio.semCarga.profissional++
    if ((campos.Obr_codigo ?? '').trim() !== '') relatorio.semCarga.obra++
    if ((campos.Ven_formaPag ?? '').trim() !== '') relatorio.semCarga.condicaoDePagamento++

    // ─── ambientes do documento ───
    const ambientesTraduzidos: AmbienteTraduzido[] = []
    let ordem = 0
    for (const amb of ambientes) {
      const tpDoc = (amb.campos.VenAmb_TpDoc ?? '').trim().toUpperCase()
      if (tpDoc !== '' && TIPO_POR_TPDOC.get(tpDoc) !== tipo) {
        contar(relatorio.vocabularioDesconhecido, 'VenAmb_TpDoc', `${tpDoc} em documento ${tipo}`)
        continue
      }
      const codigo = (amb.campos.CodAmbiente ?? '').trim().replace(/[.,]0+$/, '')
      if (codigo === '') continue
      // A PK do destino é (empresa, documento, ambiente): o mesmo ambiente duas
      // vezes no mesmo documento derrubaria a transação.
      if (ambientesTraduzidos.some((a) => a.codigo === codigo)) continue
      // O nome CONGELADO do documento primeiro; o do catálogo (`Ambiente`) como
      // segunda porta, porque `VenAmb_Descricao` é nullable e vem vazio nos mais
      // antigos. O sintético é a terceira: `name` é NOT NULL no destino, e um
      // ambiente sem nome no impresso é pior que `AMBIENTE 12`.
      const doDocumento = (amb.campos.VenAmb_Descricao ?? '').trim()
      const doCatalogo = (amb.campos.DescAmbiente ?? '').trim()
      ambientesTraduzidos.push({
        codigo,
        nome: (doDocumento || doCatalogo || `AMBIENTE ${codigo}`).slice(0, 80),
        ordem: ordem++,
      })
    }

    // ─── itens do documento ───
    const itensTraduzidos: ItemTraduzido[] = []
    const vistos = new Set<number>()
    for (const item of itens) {
      const tipoDoItem = (item.campos.Ven_Tipo ?? '').trim().toUpperCase()
      if (tipoDoItem !== '' && tipoDoItem !== tipo) {
        contar(
          relatorio.vocabularioDesconhecido,
          'VendaProduto.Ven_Tipo',
          `${tipoDoItem} em ${tipo}`,
        )
        continue
      }
      const numeroDaLinha = Number((item.campos.VenPro_Item ?? '').trim())
      if (!Number.isInteger(numeroDaLinha) || vistos.has(numeroDaLinha)) continue
      vistos.add(numeroDaLinha)

      const preProduto = (item.campos.VenPro_PreProduto ?? '').trim()
      const doCadastro = (item.campos.Pro_descricao ?? '').trim()
      const descricaoDoItem =
        preProduto !== '' ? preProduto : opcoes.descricaoDeHoje ? doCadastro : ''
      if (descricaoDoItem === '') {
        relatorio.itens.semDescricao++
        continue
      }

      const quantidade = paraNumero(item.campos.VenPro_Quantidade ?? '')
      const unitario = paraCentavos(item.campos.VenPro_VlUnitario ?? '')
      const totalDoItem = paraCentavos(item.campos.VenPro_VlItem ?? '')
      if (typeof quantidade !== 'number' || quantidade <= 0) continue
      if (typeof unitario !== 'number' || unitario < 0) continue
      if (typeof totalDoItem !== 'number' || totalDoItem < 0) continue
      // `numeric(18,3)` é o teto do destino. T4 manda MEDIR antes de aceitar: o
      // negócio usa quantidade fracionária de verdade (4,9 MT no impresso), e
      // uma quarta casa perdida em silêncio é preço de item errado.
      const arredondada = Math.round(quantidade * 1000) / 1000
      if (arredondada !== quantidade) relatorio.quantidadeTruncada++

      // O legado guarda o desconto do item em VALOR e o destino, em PERCENTUAL
      // com quatro casas implícitas. Duas conversões numa conta só, e as duas já
      // erraram aqui:
      //
      // 1. **As duas pontas têm de estar na MESMA unidade.** `unitario` já é
      //    centavos e `VenPro_Vldesconto` é reais — dividir um pelo outro deu
      //    10% virando 1000, que o destino lê como 0,1%. Passou pelo `CHECK`,
      //    passou pela carga, e só apareceu contando o desconto de um item
      //    carregado num Postgres de verdade.
      // 2. **O resultado é percentual ×10000**, como todo desconto do destino.
      //
      // Divisão por zero é caso real (item de brinde, valor zerado), e ali o
      // desconto é 0 — não infinito.
      const valorDoDesconto = paraCentavos(item.campos.VenPro_Vldesconto ?? '')
      const base = unitario * arredondada
      const percentual =
        typeof valorDoDesconto === 'number' && valorDoDesconto > 0 && base > 0
          ? Math.min(1000000, Math.round(((valorDoDesconto * 100) / base) * 10000))
          : 0

      const ambienteDoItem = (item.campos.CodAmbiente ?? '').trim().replace(/[.,]0+$/, '')
      itensTraduzidos.push({
        linha: numeroDaLinha,
        descricao: descricaoDoItem.slice(0, 200),
        ambiente:
          ambienteDoItem !== '' && ambientesTraduzidos.some((a) => a.codigo === ambienteDoItem)
            ? ambienteDoItem
            : null,
        quantidade: arredondada.toFixed(3),
        unitarioCentavos: unitario,
        totalCentavos: totalDoItem,
        descontoPercentual: percentual,
      })
    }

    // T3: os totais de `Venda` são `float`, e a soma dos itens pode não bater com
    // o total do documento por arredondamento binário. Medir é o que o mapa de
    // migração pede antes de aceitar a carga; corrigir seria reescrever o valor
    // que o cliente recebeu.
    const somaDosItens = itensTraduzidos.reduce((acc, i) => acc + i.totalCentavos, 0)
    if (itensTraduzidos.length > 0 && Math.abs(somaDosItens - (total ?? 0)) > 1) {
      relatorio.totalDivergente.push({
        chave: linha.chave,
        cabecalho: total ?? 0,
        itens: somaDosItens,
      })
    }

    traduzidos.push({
      chave: linha.chave,
      destino,
      empresa: code,
      origemDaEmpresa: empresa.origem,
      numero,
      numeroImpresso,
      serie: serie === '' ? null : serie.slice(0, 10),
      status,
      clienteCodigo: cliente,
      clienteNome: nome.slice(0, 160),
      valores,
      carimbo: carimboInteiro
        ? { acimaDe: acimaDe as number, minimo: minimo as number, maximo: maximo as number }
        : null,
      ambientes: ambientesTraduzidos,
      itens: itensTraduzidos,
    })
  }

  // ─── colisão de número, medida nos DOIS caminhos ───
  const contarColisoes = (chave: (d: DocumentoTraduzido) => string): Set<string> => {
    const porNumero = new Map<string, DocumentoTraduzido[]>()
    for (const doc of traduzidos) {
      const k = `${doc.destino}:${chave(doc)}`
      porNumero.set(k, [...(porNumero.get(k) ?? []), doc])
    }
    const colididos = new Set<string>()
    for (const [, grupo] of porNumero) {
      if (grupo.length > 1) for (const doc of grupo) colididos.add(doc.chave)
    }
    return colididos
  }

  // As duas contagens saem das duas COLUNAS, e não da coluna escolhida: é o que
  // faz a medição não depender da escolha. Documento sem `Ven_codigo` não entra
  // na primeira — ele não tem número impresso para colidir com ninguém, e
  // contá-lo como colisão inventaria um problema que não existe.
  const porImpresso = contarColisoes((d) => d.numeroImpresso || `sem-impresso-${d.chave}`)
  const porChave = contarColisoes((d) => d.chave)
  relatorio.colisoes = { venCodigo: porImpresso.size, venCodigoPre: porChave.size }

  const colididos = opcoes.numero === 'ven_codigo' ? porImpresso : porChave
  const sobreviventes: DocumentoTraduzido[] = []
  for (const doc of traduzidos) {
    if (colididos.has(doc.chave)) {
      relatorio.rejeitados.push({
        chave: doc.chave,
        numero: doc.numero,
        motivo:
          `número ${doc.numero} repetido em ${doc.destino} — \`uq_${doc.destino}_number\` é ` +
          'UNIQUE no GRUPO, sem a série junto. NENHUM do grupo entra: escolher um deixaria o ' +
          'outro sumir sem nome',
      })
      continue
    }
    sobreviventes.push(doc)
    relatorio.importaveis++
    relatorio.porDestino[doc.destino]++
    // As contagens de satélite e de origem da empresa saem daqui, e não do laço
    // de tradução: um documento que a colisão de número rejeitou não teve os
    // itens dele carregados, e contá-los antes faria o relatório prometer 549
    // mil linhas que o `.sql` não tem.
    relatorio.ambientes.importaveis += doc.ambientes.length
    relatorio.itens.importaveis += doc.itens.length
    relatorio.origemDaEmpresa[
      doc.origemDaEmpresa === 'cabeçalho' ? 'cabecalho' : doc.origemDaEmpresa
    ]++
  }

  return { documentos: sobreviventes, relatorio }
}
