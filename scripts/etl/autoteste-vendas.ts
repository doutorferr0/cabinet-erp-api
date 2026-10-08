/**
 * A bateria do ETL de histórico. `node scripts/etl/autoteste-vendas.ts`.
 *
 * Irmã de `autoteste.ts`, `autoteste-negocio.ts` e `autoteste-precos.ts`, e
 * separada delas pela mesma razão de sempre: são fontes, mapas e destinos
 * diferentes, e um arquivo só faria o `--test-name-pattern` de um trilho arrastar
 * os outros. Roda em `node:test` e não em Vitest porque `vitest.config.ts` varre
 * `tests/**` e puxaria Testcontainers para exercitar transformação de texto.
 *
 * **O que ela existe para provar é que as guardas sabem ficar VERMELHAS.** As
 * desta fase, todas caladas se pararem de casar:
 *
 * - a leitura dos três arquivos — um `;` dentro de `VenPro_Obs` desalinha a linha
 *   e a chave do documento não é a primeira coluna, então a contagem é a rede;
 * - o roteamento por `Ven_Tipo` — uma letra sem destino viraria orçamento por
 *   padrão, e o pedido apareceria nas duas telas com dois números;
 * - a resolução de empresa — órfão e satélites discordantes têm de REJEITAR, e a
 *   maioria de 99,91% não pode virar palpite;
 * - as unidades — centavos, quatro casas de percentual e três de quantidade são
 *   três conversões que passam pelo `CHECK` do banco quando estão erradas;
 * - a colisão de número — `uq_quotes_number` é UNIQUE no GRUPO, e a rejeição em
 *   bloco é o que impede um documento de sumir sem nome.
 *
 * A amostra (`amostra/vendas*.csv`) é fabricada: 12 documentos com as armadilhas
 * e ninguém real dentro. O dump de verdade tem 34.136 documentos com o preço
 * praticado com cada cliente ao longo de onze anos, e não entra em repositório
 * nenhum — ver `legado-vendas.ts`.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chaveDeDocumento, type DumpDeVendas, lerDumpDoLegado } from './legado-vendas.ts'
import {
  conferirDump,
  paraCentavos,
  paraIso,
  paraPercentual,
  resolverEmpresa,
  SEM_CARGA,
  SEM_DESTINO,
  traduzirVendas,
} from './mapa-vendas.ts'
import { gerarSqlDeVendas } from './sql-vendas.ts'

const AQUI = dirname(fileURLToPath(import.meta.url))
const AMOSTRA = {
  venda: join(AQUI, 'amostra', 'vendas.csv'),
  ambiente: join(AQUI, 'amostra', 'vendas-ambientes.csv'),
  item: join(AQUI, 'amostra', 'vendas-itens.csv'),
  receita: join(AQUI, 'amostra', 'consulta-vendas.sql'),
}

const CABECALHO = {
  fonte: 'x',
  documentos: 0,
  importaveis: 0,
  rejeitados: 0,
  quotes: 0,
  orders: 0,
  itens: 0,
  ambientes: 0,
  numero: 'ven_codigo' as const,
  descricaoDeHoje: false,
}

function amostra(): DumpDeVendas {
  return {
    documentos: lerDumpDoLegado(AMOSTRA.venda, 'Ven_CodigoPre'),
    ambientes: lerDumpDoLegado(AMOSTRA.ambiente, 'VenAmb_NDocPre'),
    itens: lerDumpDoLegado(AMOSTRA.item, 'Ven_CodigoPre'),
  }
}

function traduzir(opcoes: Partial<Parameters<typeof traduzirVendas>[1]> = {}) {
  return traduzirVendas(amostra(), {
    empresas: new Map([['1', 'VERTZ']]),
    numero: 'ven_codigo',
    descricaoDeHoje: false,
    ...opcoes,
  })
}

/** Escreve um CSV de mentira num arquivo temporário e devolve o caminho. */
function csvFalso(conteudo: string): string {
  const pasta = mkdtempSync(join(tmpdir(), 'etl-vendas-'))
  const caminho = join(pasta, 'venda.csv')
  writeFileSync(caminho, conteudo, 'utf8')
  return caminho
}

const rejeicaoDe = (relatorio: ReturnType<typeof traduzir>['relatorio'], chave: string) =>
  relatorio.rejeitados.find((r) => r.chave === chave)

// ─── A leitura recusa o que não sabe ler ─────────────────────────────────────

test('cabeçalho com aspas: RECUSA (é o outro modo de exportação do SSMS)', () => {
  const caminho = csvFalso('"Ven_CodigoPre","Ven_codigo"\n"1","2"\n')
  assert.throws(() => lerDumpDoLegado(caminho, 'Ven_CodigoPre'), /aspas/)
})

test('cabeçalho com vírgula e sem `;`: RECUSA', () => {
  const caminho = csvFalso('Ven_CodigoPre,Ven_codigo\n1,2\n')
  assert.throws(() => lerDumpDoLegado(caminho, 'Ven_CodigoPre'), /ponto-e-vírgula/)
})

test('coluna repetida no cabeçalho: RECUSA', () => {
  // Acesso por nome devolveria sempre a última, calado.
  const caminho = csvFalso('Ven_CodigoPre;Ven_codigo;Ven_codigo\n1;2;3\n')
  assert.throws(() => lerDumpDoLegado(caminho, 'Ven_CodigoPre'), /repetida/)
})

test('sem a coluna da CHAVE: RECUSA antes de ler a primeira linha', () => {
  // Sem chave nada se costura, e a carga sairia com documentos vazios — que é
  // pior que carga nenhuma, porque tem cara de sucesso.
  const caminho = csvFalso('Ven_codigo;Ven_Total\n2;10\n')
  assert.throws(() => lerDumpDoLegado(caminho, 'Ven_CodigoPre'), /é a chave do documento/)
})

test('linha com mais campos que colunas: RECUSA culpando o `REPLACE`', () => {
  // O `;` dentro de `VenPro_Obs` desalinha a linha inteira depois dele.
  const caminho = csvFalso('Ven_CodigoPre;Ven_codigo\n1;2;sobra\n')
  assert.throws(() => lerDumpDoLegado(caminho, 'Ven_CodigoPre'), /REPLACE/)
})

test('linha com menos campos: RECUSA em vez de gravar o resto em branco', () => {
  const caminho = csvFalso('Ven_CodigoPre;Ven_codigo;Ven_Total\n1;2\n')
  assert.throws(() => lerDumpDoLegado(caminho, 'Ven_CodigoPre'), /partido em dois/)
})

test('chave que não é inteiro: RECUSA (é cauda de texto livre)', () => {
  const caminho = csvFalso('Ven_CodigoPre;Ven_codigo\ndesconto de;2\n')
  assert.throws(() => lerDumpDoLegado(caminho, 'Ven_CodigoPre'), /não é um `Ven_CodigoPre`/)
})

test('`31245` e `31245.0` são o MESMO documento', () => {
  // `Ven_CodigoPre` é `float` no SQL Server e o SSMS o exporta das duas formas.
  // Se o cabeçalho vier de um jeito e os itens do outro, a costura falha inteira
  // e o relatório diz "34 mil documentos sem item".
  assert.equal(chaveDeDocumento('31245'), '31245')
  assert.equal(chaveDeDocumento('31245.0'), '31245')
  assert.equal(chaveDeDocumento(' 31245 '), '31245')
  assert.equal(chaveDeDocumento('31245,00'), '31245')
  assert.equal(chaveDeDocumento('31245.5'), null, 'meio documento não existe')
  assert.equal(chaveDeDocumento(''), null)
})

// ─── O mapa confere o dump antes de traduzir ─────────────────────────────────

test('coluna que o mapa lê e o dump não tem: o ETL PARA', () => {
  const dump = amostra()
  const semTipo = {
    ...dump,
    documentos: {
      ...dump.documentos,
      colunas: dump.documentos.colunas.filter((c) => c !== 'Ven_Tipo'),
    },
  }
  const problemas = conferirDump(semTipo)
  assert.equal(problemas.length, 1)
  assert.equal(problemas[0]?.coluna, 'Ven_Tipo')
})

test('a amostra passa na conferência', () => {
  assert.deepEqual(conferirDump(amostra()), [])
})

// ─── O roteamento por `Ven_Tipo` ─────────────────────────────────────────────

test("`Ven_Tipo` roteia: 'O' vai para quotes e 'P' para orders", () => {
  const { documentos } = traduzir()
  assert.equal(documentos.find((d) => d.chave === '1001')?.destino, 'quotes')
  assert.equal(documentos.find((d) => d.chave === '1005')?.destino, 'orders')
})

test('letra que o vocabulário não conhece REJEITA em vez de virar orçamento', () => {
  // Um padrão aqui jogaria pedido no orçamento, e as duas telas mostrariam o
  // mesmo documento com dois números.
  const { relatorio } = traduzir()
  assert.match(rejeicaoDe(relatorio, '1006')?.motivo ?? '', /não roteia/)
  assert.equal(relatorio.vocabularioDesconhecido.get('Ven_Tipo')?.get('X'), 1)
})

test('`expires_at` é do orçamento e NÃO vai para o pedido', () => {
  // A `0016` recusou a coluna em `orders`: um NULL que só metade das linhas usa
  // passa a significar duas coisas. A amostra tem validade preenchida no pedido.
  const { documentos } = traduzir()
  const pedido = documentos.find((d) => d.destino === 'orders')
  assert.ok(pedido)
  assert.equal(pedido.valores.has('expires_at'), false)
  assert.equal(documentos.find((d) => d.chave === '1001')?.valores.get('expires_at'), '2024-03-06')
})

// ─── A empresa vem do dado, e nunca do palpite ───────────────────────────────

test('cabeçalho vazio: a empresa vem do AMBIENTE (que é NOT NULL na origem)', () => {
  const { documentos, relatorio } = traduzir()
  const doc = documentos.find((d) => d.chave === '1002')
  assert.equal(doc?.empresa, 'VERTZ')
  assert.equal(doc?.origemDaEmpresa, 'ambiente')
  assert.equal(relatorio.origemDaEmpresa.ambiente, 1)
})

test('sem cabeçalho e sem satélite: ÓRFÃO, e a maioria não vira palpite', () => {
  // 99,91% do volume estar na empresa 1 não faz ESTE documento ser dela: os 28
  // documentos das empresas 3 e 4 sumiriam de quem os emitiu, sem erro nenhum.
  const { relatorio } = traduzir()
  assert.match(rejeicaoDe(relatorio, '1003')?.motivo ?? '', /ÓRFÃO/)
})

test('satélites que discordam: REJEITA em vez de escolher', () => {
  const { relatorio } = traduzir()
  assert.match(rejeicaoDe(relatorio, '1004')?.motivo ?? '', /discordam/)
})

test('`Emp_codigo` fora do de-para REJEITA e diz como declarar', () => {
  const { relatorio } = traduzir()
  assert.match(rejeicaoDe(relatorio, '1008')?.motivo ?? '', /--empresa 9=/)
})

test('o cabeçalho VENCE o satélite quando os dois existem', () => {
  // Foi a tela que gravou o cabeçalho; o satélite é a cópia que o sistema
  // propagou. Entre satélites não há desempate, e aí rejeita.
  assert.deepEqual(resolverEmpresa('1', ['3'], ['3']), { codigo: '1', origem: 'cabeçalho' })
  assert.deepEqual(resolverEmpresa('', ['1'], []), { codigo: '1', origem: 'ambiente' })
  assert.deepEqual(resolverEmpresa('', [], ['4']), { codigo: '4', origem: 'item' })
  assert.ok('erro' in resolverEmpresa('', ['1'], ['3']))
  assert.ok('erro' in resolverEmpresa('', [], []))
})

// ─── As unidades: três conversões que o CHECK do banco não pega ──────────────

test('centavos: a vírgula é o separador DECIMAL, e `x * 100` erra no binário', () => {
  assert.equal(paraCentavos('1500,00'), 150000)
  assert.equal(paraCentavos('1500.00'), 150000)
  assert.equal(paraCentavos('19,99'), 1999, 'Math.trunc daria 1998')
  assert.equal(paraCentavos(''), null)
  assert.ok(typeof paraCentavos('1.234,56') === 'object', 'ponto E vírgula é ambíguo')
  assert.ok(typeof paraCentavos('abc') === 'object')
})

test('percentual tem QUATRO casas implícitas: 10% é 100000, não 1000', () => {
  // 1000 vale 0,1% no destino, está dentro do CHECK e é invisível: um desconto
  // de dez por cento virando um décimo de por cento em 34 mil documentos.
  assert.equal(paraPercentual('10'), 100000)
  assert.equal(paraPercentual('0'), 0)
  assert.equal(paraPercentual('100'), 1000000)
  assert.ok(typeof paraPercentual('101') === 'object')
})

test('desconto do ITEM: valor vira percentual, e as duas pontas na mesma unidade', () => {
  // REGRESSÃO. `unit_price_cents` é centavos e `VenPro_Vldesconto` é reais:
  // dividir um pelo outro fez 10% virar 1000 (= 0,1%), passou pelo CHECK, entrou
  // no banco, e só apareceu contando o desconto de um item carregado num
  // Postgres de verdade. A amostra tem R$ 25,00 sobre 2,5 × R$ 100,00.
  const { documentos } = traduzir({ descricaoDeHoje: true })
  const item = documentos.find((d) => d.chave === '1001')?.itens.find((i) => i.linha === 1)
  assert.equal(item?.descontoPercentual, 100000, '10% em quatro casas')
})

test('quantidade acima de 3 casas é MEDIDA, não arredondada em silêncio', () => {
  const { documentos, relatorio } = traduzir()
  assert.equal(relatorio.quantidadeTruncada, 1)
  assert.equal(documentos.find((d) => d.destino === 'orders')?.itens[0]?.quantidade, '1.001')
})

test('data: `dd/mm/aaaa` e o `datetime` do SSMS; o calendário é conferido', () => {
  assert.equal(paraIso('2024-03-01 00:00:00.000'), '2024-03-01')
  assert.equal(paraIso('01/03/2024'), '2024-03-01')
  assert.equal(paraIso('31/02/2020'), null, 'casa a expressão e não existe')
  assert.equal(paraIso('01/01/0000'), null, 'o Postgres não tem ano zero')
  assert.equal(paraIso(''), null)
})

// ─── Situação, carimbo e validade ────────────────────────────────────────────

test("`Ven_Situacao` 'C' vira `cancelled`; o desconhecido REJEITA", () => {
  // `status` é NOT NULL com padrão `active`: aceitar o padrão marcaria como ativo
  // um documento que pode estar cancelado.
  const { documentos } = traduzir()
  assert.equal(documentos.find((d) => d.chave === '1007')?.status, 'cancelled')
})

test('carimbo de parcelamento: os TRÊS ou NENHUM', () => {
  // `ck_quotes_carimbo_inteiro` recusaria a transação inteira por um documento
  // com teto e sem mínimo.
  const { documentos, relatorio } = traduzir()
  assert.deepEqual(documentos.find((d) => d.chave === '1001')?.carimbo, {
    acimaDe: 50000,
    minimo: 10000,
    maximo: 6,
  })
  assert.equal(documentos.find((d) => d.chave === '1012')?.carimbo, null)
  assert.equal(relatorio.carimbosPelaMetade, 1)
})

test('validade anterior à emissão cai fora; o DOCUMENTO fica', () => {
  // `ck_quotes_validade_depois_da_emissao` recusaria a linha. Um orçamento sem
  // validade continua sendo o orçamento; um orçamento perdido não volta.
  const { documentos } = traduzir()
  const doc = documentos.find((d) => d.chave === '1012')
  assert.ok(doc, 'o documento entra')
  assert.equal(doc.valores.has('expires_at'), false)
})

// ─── A colisão de número, e os dois caminhos medidos ─────────────────────────

test('número repetido: NENHUM dos dois entra, e os dois saem nomeados', () => {
  // Deixar "o primeiro" seria escolher no lugar de quem sabe qual é qual, e o
  // descartado sumiria sem nome.
  const { documentos, relatorio } = traduzir()
  assert.equal(
    documentos.some((d) => d.chave === '1009' || d.chave === '1010'),
    false,
  )
  assert.match(rejeicaoDe(relatorio, '1009')?.motivo ?? '', /repetido/)
  assert.match(rejeicaoDe(relatorio, '1010')?.motivo ?? '', /repetido/)
})

test('`--numero ven_codigopre` carrega os dois, e o impresso MUDA', () => {
  const { documentos } = traduzir({ numero: 'ven_codigopre' })
  const nove = documentos.find((d) => d.chave === '1009')
  assert.equal(nove?.numero, '1009', 'o número passa a ser a PK do legado')
  assert.ok(documentos.some((d) => d.chave === '1010'))
})

test('os DOIS caminhos são contados a cada execução', () => {
  // Como a conferência de ouro da fase 3 mede os dois ramos do preço: a escolha
  // é de negócio e não pode envelhecer calada.
  const porImpresso = traduzir().relatorio.colisoes
  const porChave = traduzir({ numero: 'ven_codigopre' }).relatorio.colisoes
  assert.equal(porImpresso.venCodigo, 2)
  assert.equal(porImpresso.venCodigoPre, 0)
  assert.deepEqual(porChave, porImpresso, 'a medição não depende da escolha')
})

// ─── O blocker B6: descrição do item ─────────────────────────────────────────

test('sem `--descricao-de-hoje`, só entra o item cuja descrição é do DOCUMENTO', () => {
  // `VendaProduto` não congela descrição — o legado a busca em `produtos` na hora
  // de imprimir. O pré-produto é a exceção: o texto está na própria linha.
  const { documentos, relatorio } = traduzir()
  const doc = documentos.find((d) => d.chave === '1001')
  assert.deepEqual(
    doc?.itens.map((i) => i.descricao),
    ['PENDENTE FABRICADO SOB MEDIDA'],
  )
  assert.equal(relatorio.itens.semDescricao, 1)
})

test('com a bandeira, o item entra com a descrição do cadastro de HOJE', () => {
  const { documentos } = traduzir({ descricaoDeHoje: true })
  const doc = documentos.find((d) => d.chave === '1001')
  assert.equal(doc?.itens.length, 2)
  assert.ok(doc?.itens.some((i) => i.descricao === 'LUMINARIA DE MENTIRA'))
})

test('item com quantidade zero não entra (`quantity > 0` no destino)', () => {
  const { documentos } = traduzir({ descricaoDeHoje: true })
  assert.equal(
    documentos.find((d) => d.chave === '1001')?.itens.some((i) => i.linha === 3),
    false,
  )
})

// ─── A costura ao contrário ──────────────────────────────────────────────────

test('satélite cujo documento não veio no dump é CONTADO, não some', () => {
  const { relatorio } = traduzir()
  assert.equal(relatorio.itens.semDocumento, 1)
  assert.equal(relatorio.ambientes.semDocumento, 1)
})

test('a soma dos itens contra o total do cabeçalho é MEDIDA (T3)', () => {
  // Os totais de `Venda` são `float`. Corrigir seria reescrever o valor que o
  // cliente recebeu; medir é o que o mapa de migração pede antes de aceitar.
  const { relatorio } = traduzir()
  assert.equal(relatorio.totalDivergente.length, 1)
  assert.equal(relatorio.totalDivergente[0]?.chave, '1001')
})

// ─── O inventário do que falta ───────────────────────────────────────────────

test('os três baldes são distintos: sem destino, sem carga e desconhecida', () => {
  // Um mede o que falta CONSTRUIR no Cabinet, o outro o que falta CARREGAR, e o
  // terceiro é o Softlux ter ganho coluna. Misturá-los faz os três não medirem
  // nada.
  const { relatorio } = traduzir()
  assert.ok(relatorio.colunasSemDestino.length > 40, `${relatorio.colunasSemDestino.length}`)
  assert.deepEqual(relatorio.colunasDesconhecidas, [], 'a amostra é o catálogo inteiro')
  for (const coluna of SEM_CARGA.keys()) {
    assert.equal(SEM_DESTINO.has(coluna), false, `${coluna} está nos dois baldes`)
  }
})

test('`Ven_TpVinculo` é CONTADO — o domínio dele está sem dado', () => {
  const { relatorio } = traduzir()
  assert.ok((relatorio.tiposDeVinculo.get('C') ?? 0) > 0)
})

// ─── O SQL ───────────────────────────────────────────────────────────────────

function sqlDaAmostra(opcoes: Parameters<typeof traduzir>[0] = {}): string {
  const { documentos } = traduzir(opcoes)
  return gerarSqlDeVendas(documentos, { ...CABECALHO, ...opcoes })
}

test('o documento é PROCURADO em partner_tenant, e o ETL não cria cliente', () => {
  const sql = sqlDaAmostra()
  assert.match(sql, /INSERT INTO quotes \(/)
  assert.match(sql, /FROM partner_tenant pt/)
  assert.equal(/INSERT INTO partners/.test(sql), false, 'esta fase não cadastra ninguém')
})

test('idempotente por PROCURA: `NOT EXISTS` por (empresa, número)', () => {
  const sql = sqlDaAmostra()
  assert.match(sql, /NOT EXISTS \(\n\s+SELECT 1 FROM quotes d/)
  assert.equal(/ON CONFLICT/.test(sql), false, 'DO UPDATE reescreveria o que a tela ajustou')
})

test('uma transação só, e o `set_config` por EMPRESA', () => {
  // Metade do histórico é pior que nenhum, e a empresa vem do dado — um arquivo
  // pode carregar Vertz e Via HF na mesma transação.
  const sql = sqlDaAmostra()
  assert.match(sql, /^-- HISTÓRICO/)
  assert.ok(sql.includes('BEGIN;') && sql.trimEnd().endsWith('COMMIT;'))
  assert.match(sql, /SELECT id INTO empresa FROM tenants WHERE code = 'VERTZ'/)
  assert.match(sql, /RAISE EXCEPTION/)
  assert.match(sql, /set_config\('app\.current_tenant'/)
})

test('as sequências param DEPOIS do maior número, e nunca andam para trás', () => {
  // Sem isto, o primeiro orçamento feito pela tela sairia com o número 1 — que
  // já existe — e a tela responderia 500 até alguém descobrir por quê.
  const sql = sqlDaAmostra()
  assert.match(
    sql,
    /setval\('quote_number_seq', GREATEST\(507, \(SELECT last_value FROM quote_number_seq\)\)\)/,
  )
  assert.match(sql, /setval\('order_number_seq', GREATEST\(900,/)
})

test('o ambiente do catálogo nasce por `(kind, code)`, e é aditivo', () => {
  const sql = sqlDaAmostra()
  assert.match(sql, /INSERT INTO catalog_lookups \(kind, code, name\)/)
  assert.match(sql, /WHERE kind = 'AMBIENTE' AND code = '12'/)
})

test('o item resolve o ambiente por DUPLA junção — catálogo e instância', () => {
  // A FK do destino é composta: um uuid de catálogo cujo ambiente não entrou
  // NESTE documento derrubaria a transação.
  const sql = sqlDaAmostra({ descricaoDeHoje: true })
  assert.match(sql, /LEFT JOIN catalog_lookups cl ON cl\.kind = 'AMBIENTE'/)
  assert.match(sql, /LEFT JOIN quote_environments e ON e\.tenant_id/)
})

test('`VALUES` declara os tipos na PRIMEIRA linha', () => {
  // Sem os casts, a coluna vira `text` — e `quantity` como texto contra
  // `numeric(18,3)` não passa.
  const sql = sqlDaAmostra({ descricaoDeHoje: true })
  assert.match(sql, /::numeric/)
  assert.match(sql, /::bigint/)
})

test('aspa no nome do cliente não vira SQL', () => {
  const { documentos } = traduzir()
  const doc = documentos[0]
  assert.ok(doc)
  const sql = gerarSqlDeVendas(
    [{ ...doc, clienteNome: "O'REILLY '); DROP TABLE quotes; --" }],
    CABECALHO,
  )
  assert.match(sql, /'O''REILLY ''\); DROP TABLE quotes; --'/)
})

test('o cabeçalho do `.sql` DECLARA a escolha de número e de descrição', () => {
  // O que o mapa de migração proíbe é migrar calado e chamar de snapshot.
  const comFlag = sqlDaAmostra({ descricaoDeHoje: true })
  assert.match(comFlag, /descrição do item: do cadastro de HOJE/)
  assert.match(sqlDaAmostra(), /descrição do item: só a do próprio documento/)
  assert.match(sqlDaAmostra(), /número: ven_codigo/)
})

// ─── A receita e a amostra não podem se separar ──────────────────────────────

/** As colunas que cada `SELECT` da receita produz, na ordem. */
function colunasDaReceita(): Record<string, string[]> {
  const receita = readFileSync(AMOSTRA.receita, 'utf8')
  const blocos = receita.split('SELECT\n').slice(1)
  const nomes = ['venda', 'ambiente', 'item']
  const saida: Record<string, string[]> = {}
  blocos.forEach((bloco, i) => {
    const corpo = bloco.slice(0, bloco.indexOf('\nFROM '))
    saida[nomes[i] ?? String(i)] = corpo
      .split(',\n')
      .map((linha) => (linha.match(/AS (\w+)\s*$/) ?? linha.match(/\.(\w+)\s*$/))?.[1])
      .filter((c): c is string => Boolean(c))
  })
  return saida
}

test('a receita e a amostra produzem exatamente as mesmas colunas', () => {
  // `consulta-vendas.sql` É a definição do formato de entrada: é o que a pessoa
  // roda no SSMS. Se ela e a amostra se separarem, a bateria continua verde
  // contra um arquivo que ninguém vai produzir — passaria a medir a si mesma.
  const receita = colunasDaReceita()
  const dump = amostra()
  assert.deepEqual(receita.venda, [...dump.documentos.colunas])
  assert.deepEqual(receita.ambiente, [...dump.ambientes.colunas])
  assert.deepEqual(receita.item, [...dump.itens.colunas])
  assert.equal(receita.venda?.length, 91, 'as 90 colunas de `Venda` mais `Cli_Nome`')
  assert.equal(receita.ambiente?.length, 10)
  assert.equal(receita.item?.length, 54)
})

test('o `REPLACE` cobre `;`, CR e LF nas colunas de texto livre', () => {
  // O dialeto não tem escape, e onze anos de texto digitado por gente juntaram
  // os três. Fora da origem não há como saber onde o valor terminava.
  const receita = readFileSync(AMOSTRA.receita, 'utf8')
  assert.match(receita, /CHAR\(13\)/)
  assert.match(receita, /CHAR\(10\)/)
  assert.match(receita, /';', ','/)
  for (const coluna of ['Ven_DescricaoVenda', 'VenAmb_Descricao', 'VenPro_Obs', 'Cli_Nome']) {
    assert.match(receita, new RegExp(`REPLACE\\(.*${coluna}[\\s\\S]{0,120}AS ${coluna}`))
  }
})

test('a receita ordena, para duas exportações darem o mesmo arquivo', () => {
  const receita = readFileSync(AMOSTRA.receita, 'utf8')
  assert.match(receita, /ORDER BY v\.Ven_CodigoPre/)
  assert.match(receita, /ORDER BY p\.Ven_CodigoPre, p\.VenPro_Item/)
})

test('a amostra não tem documento de verdade', () => {
  // A regra que este arquivo existe para não deixar apodrecer: dado real não
  // entra no repositório. O histórico é o preço praticado com cada cliente ao
  // longo de onze anos.
  const dump = amostra()
  assert.ok(dump.documentos.linhas.length < 30, 'amostra grande demais para ser fabricada')
  assert.ok(dump.itens.linhas.length < 30)
})
