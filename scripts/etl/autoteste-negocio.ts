/**
 * A bateria do ETL de negócio. `node scripts/etl/autoteste-negocio.ts`.
 *
 * Irmã de `autoteste.ts` e separada dela pela mesma razão que `negocio.ts` é
 * separado de `onboarding.ts`: são duas fontes, dois mapas e dois destinos, e um
 * arquivo só faria o `--test-name-pattern` de um trilho arrastar o outro. Roda em
 * `node:test` e não em Vitest porque `vitest.config.ts` varre `tests/**` e puxaria
 * Testcontainers para exercitar transformação de texto.
 *
 * **O que ela existe para provar é que as guardas sabem ficar VERMELHAS.** O ETL
 * de cliente tem quatro que falhariam caladas se parassem de casar:
 *
 * - `conferirDump` — mapa e dump se separam, e 9.322 parceiros entram com campo
 *   em branco sem uma linha de aviso.
 * - a contagem de campos — um `;` dentro de `Cli_OBS` desalinha a linha inteira.
 * - a forma de `Cli_Codigo` — uma quebra de linha na observação vira um cliente
 *   novo com pedaço de texto no lugar do nome.
 * - o teto de cada coluna — sem ele, meio telefone entra com cara de telefone.
 *
 * Cada uma tem aqui o caso que a reprova, montado com dado de mentira.
 *
 * A amostra (`amostra/clientes.csv`) é fabricada e é o que o repositório pode
 * guardar: 9 linhas com as armadilhas e ninguém real dentro. O dump de verdade
 * tem 9.322 pessoas e não entra em repositório nenhum — ver `legado-clientes.ts`.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { lerDumpDeClientes } from './legado-clientes.ts'
import {
  COLUNAS_DE_PARCEIRO,
  conferirDump,
  MAPA_CLIENTE,
  paraIso,
  SEM_DESTINO,
  traduzirClientes,
} from './mapa-clientes.ts'
import { gerarSqlDeClientes } from './sql-clientes.ts'

const AQUI = dirname(fileURLToPath(import.meta.url))
const AMOSTRA = join(AQUI, 'amostra', 'clientes.csv')

const CABECALHO = {
  empresa: 'VERTZ',
  fonte: 'x',
  linhas: 0,
  importaveis: 0,
  rejeitadas: 0,
  colunasSemDestino: 0,
  documentosRepetidos: 0,
  valoresRecusados: 0,
}

/** Escreve um CSV de mentira num arquivo temporário e devolve o caminho. */
function csvFalso(conteudo: string): string {
  const pasta = mkdtempSync(join(tmpdir(), 'etl-negocio-'))
  const caminho = join(pasta, 'clientes.csv')
  writeFileSync(caminho, conteudo, 'utf8')
  return caminho
}

/** O cabeçalho da amostra — todas as 97 colunas do `Clientes`. */
function colunasDaAmostra(): string[] {
  return [...lerDumpDeClientes(AMOSTRA).colunas]
}

// ─── A leitura recusa o que não sabe ler ─────────────────────────────────────

test('cabeçalho com aspas: RECUSA (é o outro modo de exportação do SSMS)', () => {
  // Sem esta guarda cada valor entraria com aspas grudadas e 9.322 nomes seriam
  // gravados errados, calados.
  const caminho = csvFalso('"Cli_Codigo","Cli_Nome"\n"1","FULANO"\n')
  assert.throws(() => lerDumpDeClientes(caminho), /aspas/)
})

test('cabeçalho com vírgula e sem `;`: RECUSA', () => {
  const caminho = csvFalso('Cli_Codigo,Cli_Nome\n1,FULANO\n')
  assert.throws(() => lerDumpDeClientes(caminho), /ponto-e-vírgula/)
})

test('coluna repetida no cabeçalho: RECUSA', () => {
  // Acesso por nome devolveria sempre a última, em silêncio.
  const caminho = csvFalso('Cli_Codigo;Cli_Nome;Cli_Nome\n1;A;B\n')
  assert.throws(() => lerDumpDeClientes(caminho), /repetida/)
})

test('`;` dentro de um valor: RECUSA, e a queixa diz qual Cli_Codigo', () => {
  const caminho = csvFalso('Cli_Codigo;Cli_Nome;Cli_OBS\n7;FULANO;obs com ; dentro\n')
  assert.throws(() => lerDumpDeClientes(caminho), /Cli_Codigo 7.*4 campos para 3 colunas/s)
})

test('quebra de linha em Cli_OBS: RECUSA a cauda em vez de virar cliente', () => {
  // O dano silencioso: a primeira metade é linha CURTA, que é tolerada de
  // propósito; a segunda entraria como cadastro com texto no lugar do nome.
  const caminho = csvFalso(
    'Cli_Codigo;Cli_Nome;Cli_OBS\n7;FULANO;primeira parte\ne o resto da obs\n',
  )
  assert.throws(() => lerDumpDeClientes(caminho), /não é um `Cli_Codigo`/)
})

test('cauda de Cli_OBS que começa por DÍGITO também é RECUSADA', () => {
  // O caso que a guarda de forma do `Cli_Codigo` NÃO pega: "desconto de\n15"
  // parte o registro e a metade de baixo começa por `15`, que é um `Cli_Codigo`
  // perfeitamente plausível. Quem barra é a contagem exata — e sem ela a metade
  // de CIMA entrava como cliente com todas as colunas seguintes em branco,
  // contando como "importável" no relatório.
  const caminho = csvFalso('Cli_Codigo;Cli_Nome;Cli_OBS;cli_situacao\n7;FULANO;desconto de\n15;A\n')
  assert.throws(() => lerDumpDeClientes(caminho), /campos para 4 colunas/)
})

test('linha com MENOS campos é RECUSADA — é registro partido, não detalhe do exportador', () => {
  // Mais estrito que `fonte.ts` de propósito: lá a fonte é um dump alheio, aqui é
  // uma consulta que este repositório escreve, com as colunas nomeadas.
  const caminho = csvFalso('Cli_Codigo;Cli_Nome;Cli_OBS\n7;FULANO\n')
  assert.throws(() => lerDumpDeClientes(caminho), /2 campos para 3 colunas/)
})

test('o BOM do primeiro byte é removido, e não vira parte do nome da coluna', () => {
  // Sem isso `Cli_Codigo` vira `\uFEFFCli_Codigo` e TODO acesso por nome devolve
  // `undefined` — calado, que é o pior jeito. A fonte real vem do SSMS com BOM.
  const caminho = csvFalso('\uFEFFCli_Codigo;Cli_Nome;Cli_OBS\n7;FULANO;obs\n')
  const dump = lerDumpDeClientes(caminho)
  assert.deepEqual([...dump.colunas], ['Cli_Codigo', 'Cli_Nome', 'Cli_OBS'])
  assert.equal(dump.clientes[0]?.codigo, '7')
})

test('arquivo vazio: RECUSA', () => {
  assert.throws(() => lerDumpDeClientes(csvFalso('')), /vazio/)
})

// ─── A guarda do mapa sabe reprovar ──────────────────────────────────────────

test('coluna que o mapa espera e o dump não tem: REPROVA', () => {
  const colunas = colunasDaAmostra().filter((c) => c !== 'Cli_cnpj_cpf')
  const problemas = conferirDump(colunas)
  assert.equal(problemas.length, 1)
  assert.equal(problemas[0]?.coluna, 'Cli_cnpj_cpf')
  assert.match(problemas[0]?.queixa ?? '', /document/)
})

test('coluna tratada À PARTE e ausente: REPROVA também', () => {
  // `Cli_IE_RG` não está no MAPA_CLIENTE (é roteada pelo tipo de pessoa). Uma
  // guarda que só varresse o mapa não a veria sumir.
  const problemas = conferirDump(colunasDaAmostra().filter((c) => c !== 'Cli_IE_RG'))
  assert.equal(problemas.length, 1)
  assert.equal(problemas[0]?.coluna, 'Cli_IE_RG')
})

test('coluna a MAIS não reprova — vira "desconhecida" no relatório', () => {
  // Recusar a carga porque o Softlux ganhou coluna transformaria informação em
  // bloqueio. Ela precisa APARECER, não parar tudo.
  const colunas = [...colunasDaAmostra(), 'Cli_ColunaNova2027']
  assert.deepEqual(conferirDump(colunas), [])
  const dump = lerDumpDeClientes(AMOSTRA)
  const { relatorio } = traduzirClientes({ ...dump, colunas })
  assert.deepEqual(relatorio.colunasDesconhecidas, ['Cli_ColunaNova2027'])
})

test('a amostra passa na conferência', () => {
  assert.deepEqual(conferirDump(colunasDaAmostra()), [])
})

test('nenhuma linha de SEM_DESTINO é peça morta', () => {
  // Motivo escrito para coluna que não existe é documentação de um dump que não
  // é este — e ninguém descobriria, porque nada a consulta.
  const colunas = new Set(colunasDaAmostra())
  const fantasmas = [...SEM_DESTINO.keys()].filter((c) => !colunas.has(c))
  assert.deepEqual(fantasmas, [])
})

test('nenhuma coluna está no mapa E no inventário ao mesmo tempo', () => {
  // As duas tabelas se contradizem se uma coluna aparecer nas duas: o valor
  // entraria em `partners` e o relatório diria que ela não tem destino. O leitor
  // acreditaria no relatório, porque é ele que se lê.
  const nosDois = [...MAPA_CLIENTE.keys()].filter((c) => SEM_DESTINO.has(c))
  assert.deepEqual(nosDois, [])
})

test('todo destino do mapa tem teto declarado', () => {
  // Sem o teto, `amoldar` deixa passar valor maior que a coluna e a carga morre
  // no meio da transação, com a mensagem do Postgres em vez da do relatório.
  const semTeto = [...MAPA_CLIENTE.values()]
    .map((c) => c.destino)
    .filter((d) => !COLUNAS_DE_PARCEIRO.has(d))
  assert.deepEqual(semTeto, [])
})

// ─── Feitio de valor ─────────────────────────────────────────────────────────

test('data brasileira e ISO viram ISO; o resto é recusado', () => {
  assert.equal(paraIso('07/03/1979'), '1979-03-07')
  assert.equal(paraIso('2014-03-27 00:00:00.000'), '2014-03-27')
  assert.equal(paraIso('2014-03-27'), '2014-03-27')
  // Ano de dois dígitos é ambíguo, e escolher o século viraria data errada.
  assert.equal(paraIso('03/04/14'), null)
  // Casa a expressão e não existe no calendário — sem esta conferência o
  // Postgres derrubaria a transação inteira por uma data que o legado guardou
  // como texto.
  assert.equal(paraIso('31/02/1990'), null)
  assert.equal(paraIso(''), null)
})

test('ano fora do calendário do Postgres é recusado ANTES de virar SQL', () => {
  // `01/01/0000` casa a expressão E é data válida em JS (ISO 8601 tem ano zero).
  // O Postgres não tem: `DATE '0000-01-01'` responde `date/time field value out
  // of range` e derruba a transação inteira. Uma linha assim em 9.322 custaria a
  // carga toda, e `Cli_dataNasc` é texto digitado à mão.
  assert.equal(paraIso('01/01/0000'), null)
  assert.equal(paraIso('0000-01-01'), null)
  assert.equal(paraIso('01/01/1799'), null)
  // E a faixa não é estreita demais para gente de verdade:
  assert.equal(paraIso('01/01/1800'), '1800-01-01')
  assert.equal(paraIso('31/12/2200'), '2200-12-31')
})

// ─── Tradução, contra a amostra ──────────────────────────────────────────────

function traduzirAmostra() {
  return traduzirClientes(lerDumpDeClientes(AMOSTRA))
}

test('cadastro sem nome é REJEITADO, não entra em branco', () => {
  const { relatorio } = traduzirAmostra()
  const semNome = relatorio.rejeitadas.find((r) => r.codigo === '9')
  assert.ok(semNome, 'o Cli_Codigo 9 da amostra não tem nome')
  assert.match(semNome.motivo, /Cli_Nome/)
})

test('o tipo de pessoa vence o documento, e a divergência é CONTADA', () => {
  // O contrato proíbe inferir `personType` do documento: desde 31/07/2026 o CNPJ
  // é alfanumérico. Aqui o cadastro 8 diz FÍSICA e carrega 14 dígitos.
  const { parceiros, relatorio } = traduzirAmostra()
  const oito = parceiros.find((p) => p.codigo === '8')
  assert.equal(oito?.valores.get('person_type'), 'individual')
  assert.deepEqual(
    relatorio.divergenciaDePessoa.map((d) => d.codigo),
    ['8'],
  )
})

test('grafia fora do vocabulário deixa o campo em branco e é contada', () => {
  const { parceiros, relatorio } = traduzirAmostra()
  const seis = parceiros.find((p) => p.codigo === '6')
  assert.equal(seis?.valores.has('person_type'), false)
  assert.equal(relatorio.vocabularioDesconhecido.get('Cli_tp_pessoa')?.get('CONSUMIDOR'), 1)
})

test('Cli_IE_RG é roteado pelo tipo de pessoa', () => {
  const { parceiros, relatorio } = traduzirAmostra()
  // 1 é jurídica: Inscrição Estadual.
  assert.equal(
    parceiros.find((p) => p.codigo === '1')?.valores.get('state_registration'),
    '110042330114',
  )
  // 2 é física: RG, e nunca no campo rotulado "Inscrição Estadual" na tela.
  assert.equal(
    parceiros.find((p) => p.codigo === '2')?.valores.get('identity_document'),
    'MG-14.221.884',
  )
  // 3 não diz o tipo: cai na leitura literal do contrato, e o caso é contado.
  assert.equal(parceiros.find((p) => p.codigo === '3')?.valores.get('state_registration'), 'ISENTO')
  assert.equal(relatorio.ieSemTipoDePessoa, 1)
})

test('documento repetido: o primeiro fica com ele, o segundo entra sem', () => {
  // Fundir os dois inventaria uma fusão; `partner_tenant` guarda um código por
  // parceiro, então o segundo código sumiria. Os dois entram, e o par é nomeado.
  const { parceiros, relatorio } = traduzirAmostra()
  assert.equal(parceiros.find((p) => p.codigo === '1')?.documento, '12345678000195')
  const quatro = parceiros.find((p) => p.codigo === '4')
  assert.equal(quatro?.documento, null)
  assert.equal(quatro?.valores.has('document'), false)
  assert.deepEqual(relatorio.documentosRepetidos, [
    { documento: '12345678000195', codigos: ['1', '4'] },
  ])
})

test('Cli_Codigo repetido é REJEITADO — não há dois vínculos para um código', () => {
  const dump = lerDumpDeClientes(AMOSTRA)
  const primeiro = dump.clientes[0]
  assert.ok(primeiro)
  const clonado = { ...dump, clientes: [...dump.clientes, primeiro] }
  const { relatorio } = traduzirClientes(clonado)
  assert.ok(relatorio.rejeitadas.some((r) => /repetido/.test(r.motivo)))
})

test('NADA é truncado: o que não cabe fica em branco e sai nomeado', () => {
  const { parceiros, relatorio } = traduzirAmostra()
  const cinco = parceiros.find((p) => p.codigo === '5')
  // `instagram` e `payout_branch_number` são transbordo de VERDADE: `Cli_Instagram`
  // é varchar(200) para 120 e `Cli_agencia` é varchar(25) para 20. Telefone NÃO
  // entra nesta lista — `Cli_celular` é nvarchar(22) e cabe sempre nos 30 do
  // destino. A amostra já teve um telefone de 42 caracteres, que a ORIGEM não
  // consegue guardar: prova montada sobre entrada impossível não prova nada.
  for (const campo of ['instagram', 'payout_branch_number', 'address_zip_code', 'address_state']) {
    assert.equal(cinco?.valores.has(campo), false, campo)
  }
  assert.equal(cinco?.valores.get('mobile_phone'), '(11) 91111-2222')
  const recusados = relatorio.recusados.filter((r) => r.codigo === '5')
  assert.equal(recusados.length, 4)
  // Meia conta bancária com cara de conta inteira é o que isto impede.
  assert.ok(recusados.every((r) => r.valor.length > 0))
})

test('máscara sai do documento e do CEP; o telefone entra como o legado guarda', () => {
  const { parceiros } = traduzirAmostra()
  const um = parceiros.find((p) => p.codigo === '1')
  assert.equal(um?.valores.get('document'), '12345678000195')
  assert.equal(um?.valores.get('address_zip_code'), '01310100')
  assert.equal(um?.valores.get('business_phone'), '(11) 3333-4444')
})

test('cli_situacao decide `active`, e só `A` é ativo', () => {
  const { parceiros } = traduzirAmostra()
  assert.equal(parceiros.find((p) => p.codigo === '1')?.ativo, true)
  assert.equal(parceiros.find((p) => p.codigo === '7')?.ativo, false)
})

test('o `active` do legado pousa no VÍNCULO, nunca no cadastro do grupo', () => {
  // A migração 0004: `partner_tenant.active` é "o `Ativo` que o operador vê na
  // listagem"; `partners.active` é o `registrationActive` do grupo. A primeira
  // versão disto escrevia em `partners` e errava duas vezes — o cliente inativo
  // no Softlux aparecia ATIVO na listagem (o vínculo nascia com o DEFAULT) e
  // ficava desativado em TODA a organização, alcançando empresa que nunca ouviu
  // falar dele. Sem esta guarda, a troca de volta passa em tudo.
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.match(sql, /INSERT INTO partner_tenant \(tenant_id, partner_id, code, active\)/)
  // O `INSERT` de `partners` vive dentro da CTE `novo`, então vem indentado.
  assert.equal(
    sql.match(/^ {2}INSERT INTO partners \(.*, is_customer\)$/gm)?.length,
    parceiros.length,
  )
  assert.ok(!/INSERT INTO partners \(.*active\)/.test(sql), '`partners.active` fica no DEFAULT')
  // E o inativo da amostra chega ao vínculo como `false`.
  const bloco = sql.slice(sql.indexOf('-- Cli_Codigo 7 '), sql.indexOf('-- Cli_Codigo 8 '))
  assert.match(bloco, /alvo\.id, '7', false/)
})

// ─── Emissão de SQL ──────────────────────────────────────────────────────────

test('o SQL não tem caminho de reescrita', () => {
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  // Aditivo: nem ON CONFLICT, nem DELETE. Ver `sql-clientes.ts`.
  assert.ok(!/\bON CONFLICT\b/i.test(sql), 'ON CONFLICT')
  assert.ok(!/^\s*DELETE\b/im.test(sql), 'DELETE')
  const inserts = sql.match(/INSERT INTO/g)?.length ?? 0
  const guardas = sql.match(/NOT EXISTS/g)?.length ?? 0
  assert.ok(inserts > 0)
  assert.equal(guardas, inserts)
})

test('o único UPDATE é o papel de cliente, e ele só liga', () => {
  // Esta é a guarda que impede o `UPDATE` estreito de virar largo. Ele existe
  // porque um parceiro que já é FORNECEDOR precisa ganhar `is_customer` — sem
  // isso o cliente entra e não aparece na lista de clientes. Nenhuma outra
  // coluna pode entrar aqui: nome, endereço e `active` o operador pode ter
  // corrigido pela tela, e ali quem está certo é o banco.
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  const updates = (sql.match(/^\s*UPDATE .*$/gm) ?? []).map((u) => u.trim())
  assert.equal(updates.length, parceiros.length)
  for (const linha of updates) {
    assert.equal(linha, 'UPDATE partners SET is_customer = true', linha)
  }
  // E ele nunca roda de novo: `NOT is_customer` faz a segunda execução não achar
  // nada, que é o que mantém as três rodadas idênticas.
  assert.equal(sql.match(/AND NOT is_customer$/gm)?.length, parceiros.length)
  assert.ok(!/is_customer = false/.test(sql), 'nada desliga o papel')
})

test('o SQL é uma transação só', () => {
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.equal(sql.match(/^BEGIN;$/gm)?.length, 1)
  assert.equal(sql.match(/^COMMIT;$/gm)?.length, 1)
})

test('a empresa é resolvida pelo `code` e a ausência dela PARA a carga', () => {
  // Gravar o uuid tornaria o `.sql` válido só naquele banco; sem o RAISE, a
  // carga inteira iria para empresa nenhuma sem dar erro.
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.match(sql, /SELECT id INTO empresa FROM tenants WHERE code = 'VERTZ'/)
  assert.match(sql, /RAISE EXCEPTION/)
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(sql), 'nenhum uuid literal no arquivo')
})

test('sem `app.current_tenant` a idempotência não existe — o SQL o declara', () => {
  // `partner_tenant` tem FORCE RLS: o `NOT EXISTS` enxergaria zero linhas e a
  // segunda execução morreria na chave primária.
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.match(sql, /set_config\('app\.current_tenant', empresa::text, true\)/)
})

test('o vínculo vence o documento no desempate', () => {
  // `UNION ALL` com coluna de ordem, e não `UNION`: com dois parceiros distintos
  // o `UNION` devolveria os dois e o vínculo seria criado para ambos.
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  const bloco = sql.slice(sql.indexOf('-- Cli_Codigo 1 '), sql.indexOf('-- Cli_Codigo 2 '))
  assert.ok(bloco.indexOf('partner_tenant pt') < bloco.indexOf('FROM partners p'))
  // `, id` entrou com a fase 4: sem critério de desempate estável, duas linhas
  // de mesmo `code` fariam a escolha mudar entre execuções.
  assert.match(bloco, /ORDER BY ordem, id\n {2}LIMIT 1/)
})

test('a primeira porta exige o PAPEL — `code` é um espaço de nomes só', () => {
  // Acrescentado pela fase 4. O legado tem três numerações independentes
  // (`Cli_Codigo`, `For_codigo`, `Ind_codigo`) e `partner_tenant.code` é UMA
  // coluna: sem este recorte, a segunda execução do cliente casava com o vínculo
  // de um FORNECEDOR de mesmo número e lhe dava `is_customer`. Medido contra
  // Postgres real — ver o cabeçalho de `sql-clientes.ts`.
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.match(sql, /JOIN partners pp ON pp\.id = pt\.partner_id/)
  assert.match(sql, /AND pp\.is_customer/)
  assert.ok(!sql.includes('AND pp.is_supplier'), 'a carga de cliente não fala de fornecedor')
})

test('aspa simples no nome é dobrada, não removida', () => {
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.match(sql, /'MARIA D''AVILA SOUZA'/)
})

test('duas execuções geram o MESMO texto', () => {
  // Ordem instável faria o `diff` de duas rodadas mostrar mudança onde não houve.
  const uma = traduzirAmostra()
  const outra = traduzirAmostra()
  assert.equal(
    gerarSqlDeClientes(uma.parceiros, CABECALHO),
    gerarSqlDeClientes(outra.parceiros, CABECALHO),
  )
})

test('todo cliente entra como cliente, e só como cliente', () => {
  // Fase 2 é cliente. Fornecedor e profissional são outros dumps, e o parceiro
  // que já estiver aqui será reaproveitado pelo documento, não duplicado.
  const { parceiros } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.ok(!/is_supplier|is_professional/.test(sql))
  // Um `INSERT INTO partners` por cliente, e `is_customer` é a única flag de papel
  // que ele nomeia.
  assert.equal(sql.match(/^ {2}INSERT INTO partners \([^)]*\)$/gm)?.length, parceiros.length)
  for (const insert of sql.match(/^ {2}INSERT INTO partners \([^)]*\)$/gm) ?? []) {
    assert.match(insert, /, is_customer\)$/)
  }
})

test('linha rejeitada não vira INSERT', () => {
  const { parceiros, relatorio } = traduzirAmostra()
  const sql = gerarSqlDeClientes(parceiros, CABECALHO)
  assert.equal(relatorio.importaveis, parceiros.length)
  assert.ok(!sql.includes("code = '9'"), 'o Cli_Codigo 9 foi rejeitado por não ter nome')
})

test('a receita de exportação e a amostra descrevem o MESMO formato', () => {
  // `consulta-clientes.sql` É a definição do formato de entrada: é o que a pessoa
  // roda no SSMS. Se ela e a amostra se separarem, o autoteste continua verde
  // contra um arquivo que ninguém vai produzir — a bateria passaria a medir a si
  // mesma. Esta é a costura entre a receita e a prova.
  const receita = readFileSync(join(AQUI, 'amostra', 'consulta-clientes.sql'), 'utf8')
  const corpo = receita.slice(receita.indexOf('SELECT\n') + 7, receita.indexOf('FROM Clientes'))
  const daReceita = corpo
    .split(',\n')
    .map((linha) => (linha.match(/AS (\w+)\s*$/) ?? linha.match(/^\s*(\w+)\s*$/))?.[1])
    .filter((c): c is string => Boolean(c))
  assert.deepEqual(daReceita, colunasDaAmostra())
  assert.equal(daReceita.length, 97, 'as 97 colunas do `Clientes` do Softlux')
})

test('só `Cli_OBS` é embrulhada na receita, e o embrulho tira `;` e quebra de linha', () => {
  // O dialeto não tem escape. Sem o REPLACE, uma observação de dez anos de uso
  // desalinha a linha inteira — e é a única coluna `ntext` da tabela.
  const receita = readFileSync(join(AQUI, 'amostra', 'consulta-clientes.sql'), 'utf8')
  assert.equal((receita.match(/REPLACE\(/g) ?? []).length, 3)
  assert.match(receita, /CHAR\(13\)/)
  assert.match(receita, /CHAR\(10\)/)
  assert.match(receita, /';', ','/)
  assert.match(receita, /ORDER BY Cli_Codigo/)
})

// ─── Contra a amostra inteira ────────────────────────────────────────────────

test('o inventário do que falta não está vazio', () => {
  // 97 colunas para 46 mapeadas. Zero aqui significaria que o mapa passou a casar
  // com tudo — e aí ele não mede mais nada.
  const { relatorio } = traduzirAmostra()
  assert.ok(relatorio.colunasSemDestino.length > 40, `${relatorio.colunasSemDestino.length}`)
})

test('a amostra não tem gente de verdade', () => {
  // A regra que este arquivo existe para não deixar apodrecer: dado real não
  // entra no repositório. Um CPF válido de verdade aqui seria o começo do fim.
  const { parceiros } = traduzirAmostra()
  assert.ok(parceiros.length < 20, 'amostra grande demais para ser fabricada')
})
