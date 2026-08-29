/**
 * A BATERIA DA FASE 4 — fornecedor, profissional e o especificador.
 *
 * ```
 * node scripts/etl/autoteste-parceiros.ts
 * ```
 *
 * `node:test`, sem banco e sem Docker, como as três baterias anteriores. Fora do
 * Vitest porque `vitest.config.ts` varre `tests/**`, e puxar Testcontainers para
 * exercitar transformação de texto seria pagar container por nada.
 *
 * ## O que ela existe para provar
 *
 * Não é que o mapa está certo — nenhum teste sabe disso, e quem julga o mapa é o
 * relatório lido por gente. É que **as guardas sabem ficar VERMELHAS**.
 *
 * A fase 4 tem seis guardas de PRESENÇA, e guarda de presença é a que falha
 * calada: se a expressão parar de casar, ela não acha nada e sai verde para
 * sempre. Cada uma tem aqui o caso que a reprova:
 *
 * 1. `conferirDump` — mapa e dump se separam, e centenas de parceiros entram com
 *    campo em branco sem ninguém avisar. É a falha mais cara daqui, porque o SQL
 *    roda e o relatório fecha.
 * 2. A contagem de campos do leitor.
 * 3. A forma da âncora (`For_codigo`/`Ind_codigo` é `int` no legado).
 * 4. A posição da âncora (o leitor lê o primeiro campo por POSIÇÃO).
 * 5. O nome repetido no cabeçalho — a colisão real do JOIN do profissional.
 * 6. O teto de cada coluna.
 *
 * E duas guardas de FORMA, que prendem SQL que ninguém pode alargar depois: o
 * `UPDATE` de papel (monotônico, uma coluna só) e a ausência de `partners.active`
 * — o erro que a fase 2 pagou e que ninguém quer pagar de novo.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gerarSqlDoEspecificador, lerIndicacoes } from './especificador.ts'
import {
  acharDump,
  type DumpDeParceiros,
  lerDumpDeParceiros,
  type PerfilDeLeitura,
} from './legado-parceiros.ts'
import {
  COLUNAS_DE_PARCEIRO,
  camposSemFonte,
  conferirDump,
  type PerfilDeMapa,
  traduzirParceiros,
} from './mapa-parceiros.ts'
import { LEITURA_DE_FORNECEDOR, PERFIL_FORNECEDOR } from './perfil-fornecedor.ts'
import { LEITURA_DE_PROFISSIONAL, PERFIL_PROFISSIONAL } from './perfil-profissional.ts'
import { gerarSqlDeParceiros } from './sql-parceiros.ts'

const AQUI = fileURLToPath(new URL('.', import.meta.url))
const AMOSTRA_FORNECEDOR = join(AQUI, 'amostra', 'fornecedores.csv')
const AMOSTRA_PROFISSIONAL = join(AQUI, 'amostra', 'profissionais.csv')

const rascunho = mkdtempSync(join(tmpdir(), 'etl-fase4-'))
let seq = 0

/** Grava um CSV temporário para exercitar o leitor sem tocar na amostra. */
function arquivo(conteudo: string): string {
  seq += 1
  const caminho = join(rascunho, `dump-${seq}.csv`)
  writeFileSync(caminho, conteudo, 'utf8')
  return caminho
}

/** A amostra como texto, para as sabotagens partirem do que de fato existe. */
function amostra(caminho: string): { cabecalho: string; linhas: string[] } {
  const linhas = readFileSync(caminho, 'utf8').replace(/^﻿/, '').trimEnd().split('\n')
  const cabecalho = linhas[0]
  assert.ok(cabecalho, 'a amostra não pode estar vazia')
  return { cabecalho, linhas: linhas.slice(1) }
}

function lerFornecedores(): DumpDeParceiros {
  return lerDumpDeParceiros(AMOSTRA_FORNECEDOR, LEITURA_DE_FORNECEDOR)
}

function lerProfissionais(): DumpDeParceiros {
  return lerDumpDeParceiros(AMOSTRA_PROFISSIONAL, LEITURA_DE_PROFISSIONAL)
}

/** O parceiro traduzido de um código, para as asserções falarem de um caso. */
function porCodigo(dump: DumpDeParceiros, perfil: PerfilDeMapa, codigo: string) {
  const { parceiros } = traduzirParceiros(dump, perfil)
  const achado = parceiros.find((p) => p.codigo === codigo)
  assert.ok(achado, `o código ${codigo} deveria estar entre os importáveis`)
  return achado
}

// ─────────────────────────────────────────────────────────────────────────────
// ESTÁGIO 1 — o leitor
// ─────────────────────────────────────────────────────────────────────────────

test('a amostra de fornecedor tem as 58 colunas do `fornecedor` do legado', () => {
  const dump = lerFornecedores()
  assert.equal(dump.colunas.length, 58)
  assert.equal(dump.colunas[0], 'For_codigo')
  assert.equal(dump.linhas.length, 12)
})

test('a amostra de profissional junta cabeçalho, detalhe e a medição', () => {
  const dump = lerProfissionais()
  // 40 do `Indicacoes` + 53 do `Indicacoes_Detalhe` + `IndDet_quantos`.
  assert.equal(dump.colunas.length, 94)
  assert.equal(dump.colunas[0], 'Ind_codigo')
  assert.ok(dump.colunas.includes('IndDet_CNPJCPF'), 'o documento vem do DETALHE')
  assert.ok(dump.colunas.includes('IndDet_quantos'))
  assert.equal(dump.linhas.length, 14)
})

test('o BOM do SSMS não vira parte do nome da primeira coluna', () => {
  const { cabecalho, linhas } = amostra(AMOSTRA_FORNECEDOR)
  const dump = lerDumpDeParceiros(arquivo(`﻿${cabecalho}\n${linhas[0]}\n`), LEITURA_DE_FORNECEDOR)
  assert.equal(dump.colunas[0], 'For_codigo')
})

test('cabeçalho com ASPAS é recusado — é o SSMS no outro modo de exportação', () => {
  const caminho = arquivo('"For_codigo","For_Nome"\n1,X\n')
  assert.throws(
    () => lerDumpDeParceiros(caminho, LEITURA_DE_FORNECEDOR),
    /aspas/i,
    'sem esta guarda, 868 nomes entrariam com aspas grudadas, em silêncio',
  )
})

test('cabeçalho com vírgula e sem `;` é recusado — separador errado', () => {
  const caminho = arquivo('For_codigo,For_Nome\n1,X\n')
  assert.throws(() => lerDumpDeParceiros(caminho, LEITURA_DE_FORNECEDOR), /ponto-e-vírgula/i)
})

test('GUARDA VERMELHA: nome de coluna REPETIDO é recusado', () => {
  // É a colisão real do JOIN do profissional: `Ind_codigo`, os quatro `usr_*`,
  // `fun_codigo` e `Emp_codigo` existem nas DUAS tabelas. Sem o apelido, o acesso
  // por nome devolveria sempre a última, calado.
  const caminho = arquivo('Ind_codigo;Ind_Nome;Ind_codigo\n1;X;1\n')
  assert.throws(() => lerDumpDeParceiros(caminho, LEITURA_DE_PROFISSIONAL), /repetida/i)
})

test('GUARDA VERMELHA: a âncora fora da PRIMEIRA posição é recusada', () => {
  const { cabecalho, linhas } = amostra(AMOSTRA_FORNECEDOR)
  const colunas = cabecalho.split(';')
  const campos = (linhas[0] ?? '').split(';')
  // Troca as duas primeiras colunas de lugar: o dump continua completo, e o
  // leitor deixaria de saber onde a âncora está.
  const trocar = (xs: string[]) => [xs[1], xs[0], ...xs.slice(2)].join(';')
  const caminho = arquivo(`${trocar(colunas)}\n${trocar(campos)}\n`)
  assert.throws(() => lerDumpDeParceiros(caminho, LEITURA_DE_FORNECEDOR), /espera `For_codigo`/)
})

test('GUARDA VERMELHA: âncora que não é número é a CAUDA de um texto livre', () => {
  const { cabecalho } = amostra(AMOSTRA_FORNECEDOR)
  const caminho = arquivo(`${cabecalho}\nentrega pela manha;resto\n`)
  assert.throws(
    () => lerDumpDeParceiros(caminho, LEITURA_DE_FORNECEDOR),
    /REPLACE/,
    'a mensagem tem de mandar para a receita, não falar de contagem de campos',
  )
})

test('GUARDA VERMELHA: linha com campos A MAIS é recusada, nomeando o código', () => {
  const { cabecalho, linhas } = amostra(AMOSTRA_FORNECEDOR)
  const caminho = arquivo(`${cabecalho}\n${linhas[0]};sobra\n`)
  assert.throws(() => lerDumpDeParceiros(caminho, LEITURA_DE_FORNECEDOR), /For_codigo 1/)
})

test('GUARDA VERMELHA: linha CURTA é registro partido, não detalhe do exportador', () => {
  // A cauda que começa por dígito passa pela guarda de forma — quem a pega é
  // esta. Sozinha, nenhuma das duas fecha o buraco.
  const caminho = arquivo(`${amostra(AMOSTRA_FORNECEDOR).cabecalho}\n1;SIG;123\n`)
  assert.throws(() => lerDumpDeParceiros(caminho, LEITURA_DE_FORNECEDOR), /partido em dois/)
})

test('`acharDump` sem caminho explica como exportar, e NÃO adivinha', () => {
  const perfil: PerfilDeLeitura = { ...LEITURA_DE_FORNECEDOR, variavel: 'CABINET_NAO_EXISTE_X9' }
  assert.throws(() => acharDump(perfil), /não vou procurar/)
  assert.throws(() => acharDump(perfil), /CABINET_NAO_EXISTE_X9/)
})

test('cada tipo tem a SUA variável de ambiente', () => {
  // Uma variável só faria quem exporta os dois dumps na mesma sessão carregar
  // fornecedor como profissional — sem erro, porque a leitura tem a mesma forma.
  assert.notEqual(LEITURA_DE_FORNECEDOR.variavel, LEITURA_DE_PROFISSIONAL.variavel)
})

// ─────────────────────────────────────────────────────────────────────────────
// ESTÁGIO 2 — o mapa e a conferência
// ─────────────────────────────────────────────────────────────────────────────

test('`conferirDump` aprova as duas amostras', () => {
  assert.deepEqual(conferirDump(lerFornecedores().colunas, PERFIL_FORNECEDOR), [])
  assert.deepEqual(conferirDump(lerProfissionais().colunas, PERFIL_PROFISSIONAL), [])
})

test('GUARDA VERMELHA: `conferirDump` reprova coluna MAPEADA que sumiu', () => {
  const colunas = lerFornecedores().colunas.filter((c) => c !== 'For_email')
  const problemas = conferirDump(colunas, PERFIL_FORNECEDOR)
  assert.equal(problemas.length, 1)
  assert.equal(problemas[0]?.coluna, 'For_email')
  assert.match(problemas[0]?.queixa ?? '', /email/)
})

test('GUARDA VERMELHA: `conferirDump` reprova coluna tratada À PARTE que sumiu', () => {
  for (const alvo of ['For_codigo', 'For_Razao', 'for_situacao', 'For_Tipopessoa']) {
    const colunas = lerFornecedores().colunas.filter((c) => c !== alvo)
    const problemas = conferirDump(colunas, PERFIL_FORNECEDOR)
    assert.ok(
      problemas.some((p) => p.coluna === alvo),
      `${alvo} é tratada à parte e a conferência tem de cobrá-la`,
    )
  }
})

test('GUARDA VERMELHA: a conferência do profissional cobra a coluna IE/RG', () => {
  const colunas = lerProfissionais().colunas.filter((c) => c !== 'IndDet_RGInscricao')
  assert.ok(
    conferirDump(colunas, PERFIL_PROFISSIONAL).some((p) => p.coluna === 'IndDet_RGInscricao'),
  )
})

test('a queixa é UMA por coluna, mesmo quando ela tem dois papéis', () => {
  // `For_Nome` é tratada à parte (segunda fonte de `legal_name`) E mapeada para
  // `trade_name`. Duas linhas sobre o mesmo campo ausente fazem quem lê procurar
  // dois problemas onde há um.
  const colunas = lerFornecedores().colunas.filter((c) => c !== 'For_Nome')
  const problemas = conferirDump(colunas, PERFIL_FORNECEDOR)
  assert.equal(problemas.length, 1)
  assert.match(problemas[0]?.queixa ?? '', /à parte e mapeada para `trade_name`/)
})

test('coluna A MAIS não reprova — vira DESCONHECIDA no relatório', () => {
  const { cabecalho, linhas } = amostra(AMOSTRA_FORNECEDOR)
  const caminho = arquivo(
    `${cabecalho};For_ColunaNova\n${linhas.map((l) => `${l};x`).join('\n')}\n`,
  )
  const dump = lerDumpDeParceiros(caminho, LEITURA_DE_FORNECEDOR)
  assert.deepEqual(conferirDump(dump.colunas, PERFIL_FORNECEDOR), [])
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  assert.deepEqual(relatorio.colunasDesconhecidas, ['For_ColunaNova'])
})

test('nenhuma coluna está no MAPA e em SEM_DESTINO ao mesmo tempo', () => {
  for (const perfil of [PERFIL_FORNECEDOR, PERFIL_PROFISSIONAL]) {
    for (const coluna of perfil.mapa.keys()) {
      assert.ok(
        !perfil.semDestino.has(coluna),
        `${perfil.rotulo}: ${coluna} tem destino E motivo de não ter — uma das duas mente`,
      )
    }
  }
})

test('nenhuma linha de SEM_DESTINO é peça MORTA', () => {
  // O caso que, na fase 2, pegou uma invenção: `SEM_DESTINO` trazia
  // `Cli_Cidade_cor`, que não existe no `Clientes`. Documentar coluna que o dump
  // não tem é descrever um legado imaginário.
  const pares: [PerfilDeMapa, DumpDeParceiros][] = [
    [PERFIL_FORNECEDOR, lerFornecedores()],
    [PERFIL_PROFISSIONAL, lerProfissionais()],
  ]
  for (const [perfil, dump] of pares) {
    const presentes = new Set(dump.colunas)
    for (const coluna of perfil.semDestino.keys()) {
      assert.ok(
        presentes.has(coluna),
        `${perfil.rotulo}: SEM_DESTINO cita ${coluna}, que o dump não tem`,
      )
    }
  }
})

test('todo destino do mapa é uma coluna que `partners` realmente tem', () => {
  for (const perfil of [PERFIL_FORNECEDOR, PERFIL_PROFISSIONAL]) {
    for (const [coluna, campo] of perfil.mapa) {
      assert.ok(
        COLUNAS_DE_PARCEIRO.has(campo.destino),
        `${perfil.rotulo}: ${coluna} aponta para \`${campo.destino}\`, que não está em COLUNAS_DE_PARCEIRO`,
      )
    }
  }
})

test('`camposSemFonte` é POR PERFIL — a união não é a lista de ninguém', () => {
  const fornecedor = new Set(camposSemFonte(PERFIL_FORNECEDOR))
  const profissional = new Set(camposSemFonte(PERFIL_PROFISSIONAL))
  // O fornecedor não traz registro profissional; o profissional traz.
  assert.ok(fornecedor.has('registration'))
  assert.ok(!profissional.has('registration'))
  // O profissional não traz as duas naturezas de compra; o fornecedor também
  // não — e é por isso que elas aparecem nas DUAS listas (ver `perfil-fornecedor`).
  assert.ok(fornecedor.has('sells_resale'))
  assert.ok(profissional.has('sells_resale'))
  // Prazo de entrega é do fornecedor e mais ninguém.
  assert.ok(!fornecedor.has('delivery_days'))
  assert.ok(profissional.has('delivery_days'))
})

// ─────────────────────────────────────────────────────────────────────────────
// ESTÁGIO 2 — a tradução do FORNECEDOR
// ─────────────────────────────────────────────────────────────────────────────

test('fornecedor: 12 linhas, 11 importáveis, 1 rejeitada COM MOTIVO', () => {
  const { parceiros, relatorio } = traduzirParceiros(lerFornecedores(), PERFIL_FORNECEDOR)
  assert.equal(relatorio.linhas, 12)
  assert.equal(relatorio.importaveis, 11)
  assert.equal(parceiros.length, 11)
  assert.equal(relatorio.rejeitadas.length, 1)
  const [rejeitada] = relatorio.rejeitadas
  assert.equal(rejeitada?.codigo, '9')
  assert.equal(rejeitada?.linha, 10, 'a rejeição aponta a LINHA no arquivo, não o índice')
  assert.match(rejeitada?.motivo ?? '', /sem nome/)
})

test('fornecedor: a queda para o nome de RESERVA é contada e nomeada', () => {
  const { relatorio } = traduzirParceiros(lerFornecedores(), PERFIL_FORNECEDOR)
  assert.equal(relatorio.nomeDeReserva.length, 1)
  assert.deepEqual(relatorio.nomeDeReserva[0], {
    codigo: '2',
    coluna: 'For_Nome',
    nome: 'LUXFORM ACABAMENTOS',
  })
  assert.equal(
    porCodigo(lerFornecedores(), PERFIL_FORNECEDOR, '2').legalName,
    'LUXFORM ACABAMENTOS',
  )
})

test('fornecedor: DOCUMENTO REPETIDO — o primeiro fica, o segundo entra sem', () => {
  const dump = lerFornecedores()
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  assert.deepEqual(relatorio.documentosRepetidos, [
    { documento: '11222333000181', codigos: ['1', '5'] },
  ])
  assert.equal(porCodigo(dump, PERFIL_FORNECEDOR, '1').documento, '11222333000181')
  const segundo = porCodigo(dump, PERFIL_FORNECEDOR, '5')
  assert.equal(segundo.documento, null)
  assert.ok(
    !segundo.valores.has('document'),
    'o SQL não pode gravar o que o relatório diz que caiu',
  )
})

test('fornecedor: a contagem de documentos concorda com o que o SQL grava', () => {
  // A fase 2 pagou este: contar antes do dedup fazia o relatório dizer CNPJ
  // enquanto o `INSERT` gravava nulo, na mesma execução.
  const { parceiros, relatorio } = traduzirParceiros(lerFornecedores(), PERFIL_FORNECEDOR)
  const semDocumento = parceiros.filter((p) => p.documento === null).length
  assert.equal(relatorio.documentos.sem, semDocumento)
  assert.equal(
    relatorio.documentos.cpf + relatorio.documentos.cnpj + relatorio.documentos.sem,
    parceiros.length,
  )
})

test('GUARDA VERMELHA: o teto NÃO trunca — o valor sai nomeado e o campo em branco', () => {
  const dump = lerFornecedores()
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  const recusa = relatorio.recusados.find((r) => r.coluna === 'For_Facebook')
  assert.ok(recusa, 'o Facebook de 201 caracteres tem de ser recusado')
  assert.equal(recusa?.codigo, '4')
  assert.match(recusa?.motivo ?? '', /não truncado/)
  assert.ok(!porCodigo(dump, PERFIL_FORNECEDOR, '4').valores.has('facebook'))
})

test('GUARDA VERMELHA: o teto vale no profissional também', () => {
  // `IndDet_site` tem 250 caracteres no legado e `website` tem 160. Meia URL é
  // pior que URL nenhuma: parece um endereço.
  const dump = lerProfissionais()
  const { relatorio } = traduzirParceiros(dump, PERFIL_PROFISSIONAL)
  const recusa = relatorio.recusados.find((r) => r.coluna === 'IndDet_site')
  assert.equal(recusa?.codigo, '9')
  assert.match(recusa?.motivo ?? '', /teto 160/)
  assert.ok(!porCodigo(dump, PERFIL_PROFISSIONAL, '9').valores.has('website'))
})

test('GUARDA VERMELHA: nome maior que `legal_name` REJEITA a linha', () => {
  // Aqui não dá para deixar em branco: a coluna é `NOT NULL`, e truncar gravaria
  // meia razão social com cara de razão social.
  const { cabecalho, linhas } = amostra(AMOSTRA_FORNECEDOR)
  const colunas = cabecalho.split(';')
  const campos = (linhas[0] ?? '').split(';')
  campos[colunas.indexOf('For_Razao')] = 'A'.repeat(161)
  const dump = lerDumpDeParceiros(
    arquivo(`${cabecalho}\n${campos.join(';')}\n`),
    LEITURA_DE_FORNECEDOR,
  )
  const { parceiros, relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  assert.equal(parceiros.length, 0)
  assert.match(relatorio.rejeitadas[0]?.motivo ?? '', /161 caracteres \(teto 160\)/)
})

test('fornecedor: CEP e UF malformados não derrubam a LINHA', () => {
  const dump = lerFornecedores()
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  const doSete = relatorio.recusados.filter((r) => r.codigo === '7').map((r) => r.coluna)
  assert.deepEqual(doSete.sort(), ['For_CEP', 'For_UF'])
  const sete = porCodigo(dump, PERFIL_FORNECEDOR, '7')
  assert.ok(!sete.valores.has('address_zip_code'))
  assert.ok(!sete.valores.has('address_state'))
  assert.equal(sete.valores.get('address_city'), 'Goiania', 'o resto do cadastro entra')
})

test('fornecedor: DINHEIRO com ponto é recusado alto, e com vírgula vira centavos', () => {
  const dump = lerFornecedores()
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  const recusa = relatorio.recusados.find((r) => r.coluna === 'for_faturamento_minimo')
  assert.equal(recusa?.codigo, '8')
  assert.match(recusa?.motivo ?? '', /[Pp]onto é recusado/)
  // `1500,00` → 150000 centavos, por aritmética de inteiro. Float é veto.
  assert.equal(
    porCodigo(dump, PERFIL_FORNECEDOR, '1').valores.get('minimum_billing_cents'),
    '150000',
  )
  assert.equal(
    porCodigo(dump, PERFIL_FORNECEDOR, '10').valores.get('minimum_billing_cents'),
    '25050',
  )
})

test('fornecedor: `delivery_days` ZERO entra, e é distinto de nulo', () => {
  const dump = lerFornecedores()
  assert.equal(porCodigo(dump, PERFIL_FORNECEDOR, '10').valores.get('delivery_days'), '0')
  assert.ok(
    !porCodigo(dump, PERFIL_FORNECEDOR, '4').valores.has('delivery_days'),
    'sem prazo acordado é NULO, não zero — a `0037` diz que a diferença decide a recusa',
  )
})

test('fornecedor: `delivery_days` negativo é recusado — a `0037` tem CHECK', () => {
  const { cabecalho, linhas } = amostra(AMOSTRA_FORNECEDOR)
  const colunas = cabecalho.split(';')
  const i = colunas.indexOf('For_prazo_entrega')
  const campos = (linhas[0] ?? '').split(';')
  campos[i] = '-5'
  const dump = lerDumpDeParceiros(
    arquivo(`${cabecalho}\n${campos.join(';')}\n`),
    LEITURA_DE_FORNECEDOR,
  )
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  assert.match(
    relatorio.recusados.find((r) => r.coluna === 'For_prazo_entrega')?.motivo ?? '',
    /CHECK/,
  )
})

test('fornecedor: `for_situacao` é o `Ativo` do VÍNCULO', () => {
  const dump = lerFornecedores()
  assert.equal(porCodigo(dump, PERFIL_FORNECEDOR, '6').ativo, false)
  assert.equal(porCodigo(dump, PERFIL_FORNECEDOR, '1').ativo, true)
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  assert.deepEqual(relatorio.ativos, { ativos: 10, inativos: 1 })
})

test('fornecedor: tipo de pessoa fora do vocabulário fica em branco e é CONTADO', () => {
  const dump = lerFornecedores()
  const { relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  assert.deepEqual([...(relatorio.vocabularioDesconhecido.get('For_Tipopessoa') ?? [])], [['E', 1]])
  assert.ok(!porCodigo(dump, PERFIL_FORNECEDOR, '12').valores.has('person_type'))
  assert.equal(relatorio.pessoa.semTipo, 1)
})

test('fornecedor: `For_IE` NÃO é roteada — ela é inscrição estadual e mais nada', () => {
  assert.equal(PERFIL_FORNECEDOR.colunaIeRg, undefined)
  const dump = lerFornecedores()
  // O código 3 é pessoa FÍSICA e mesmo assim `For_IE` iria para
  // `state_registration` se estivesse preenchida — é o que o contrato diz.
  assert.equal(
    porCodigo(dump, PERFIL_FORNECEDOR, '1').valores.get('state_registration'),
    '110042330114',
  )
  assert.equal(traduzirParceiros(dump, PERFIL_FORNECEDOR).relatorio.ieSemTipoDePessoa, 0)
})

test('fornecedor: o INVENTÁRIO conta a linha REJEITADA também', () => {
  // Ele mede o que a FONTE contém, não o que a carga aceitou: a pergunta ao user
  // chegaria com um número menor que o real.
  const { relatorio } = traduzirParceiros(lerFornecedores(), PERFIL_FORNECEDOR)
  const balde = relatorio.inventario.get('for_classificacao')
  assert.ok(balde)
  const total = [...(balde?.valores.values() ?? [])].reduce((a, b) => a + b, 0)
  assert.equal(total, 12, 'as 12 linhas do dump, não as 11 importáveis')
})

// ─────────────────────────────────────────────────────────────────────────────
// ESTÁGIO 2 — a tradução do PROFISSIONAL
// ─────────────────────────────────────────────────────────────────────────────

test('profissional: o documento vem do DETALHE — a api#181 §4 media só o cabeçalho', () => {
  const dump = lerProfissionais()
  assert.equal(porCodigo(dump, PERFIL_PROFISSIONAL, '1').documento, '52998224725')
  assert.equal(porCodigo(dump, PERFIL_PROFISSIONAL, '3').documento, '11222333000181')
  const { relatorio } = traduzirParceiros(dump, PERFIL_PROFISSIONAL)
  assert.ok(relatorio.documentos.cpf + relatorio.documentos.cnpj > 0)
})

test('profissional SEM detalhe entra assim mesmo, sem documento e sem registro', () => {
  const dois = porCodigo(lerProfissionais(), PERFIL_PROFISSIONAL, '2')
  assert.equal(dois.documento, null)
  assert.ok(!dois.valores.has('registration'))
  assert.ok(!dois.valores.has('birth_date'))
  assert.equal(dois.legalName, 'CARLOS EDUARDO PIRES', 'ele existe e indicou clientes')
})

test('profissional: IE/RG é ROTEADA pelo tipo de pessoa', () => {
  const dump = lerProfissionais()
  // Pessoa física → RG.
  assert.equal(
    porCodigo(dump, PERFIL_PROFISSIONAL, '1').valores.get('identity_document'),
    'MG-14.221.884',
  )
  assert.ok(!porCodigo(dump, PERFIL_PROFISSIONAL, '1').valores.has('state_registration'))
  // Pessoa jurídica → inscrição estadual.
  assert.equal(
    porCodigo(dump, PERFIL_PROFISSIONAL, '3').valores.get('state_registration'),
    '110042330114',
  )
})

test('profissional: SEM tipo de pessoa, a IE/RG cai em `state_registration` E é contada', () => {
  const dump = lerProfissionais()
  const quatro = porCodigo(dump, PERFIL_PROFISSIONAL, '4')
  assert.equal(quatro.valores.get('state_registration'), 'BA-99.888.777')
  assert.equal(traduzirParceiros(dump, PERFIL_PROFISSIONAL).relatorio.ieSemTipoDePessoa, 1)
})

test('GUARDA DE FORMA: `IndDet_NumRegistro` VENCE `IndDet_crea` quando os dois vêm', () => {
  // Comportamento DECLARADO em `perfil-profissional.ts`, não efeito colateral da
  // ordem do `Map`: quem inverter as duas linhas do mapa quebra este caso.
  const dump = lerProfissionais()
  assert.equal(porCodigo(dump, PERFIL_PROFISSIONAL, '5').valores.get('registration'), 'PE-222222-D')
  // E o antigo continua alimentando quando é o único preenchido.
  assert.equal(porCodigo(dump, PERFIL_PROFISSIONAL, '6').valores.get('registration'), 'CAU-3030')
  assert.equal(porCodigo(dump, PERFIL_PROFISSIONAL, '3').valores.get('registration'), 'CAU-9911')
  const chaves = [...PERFIL_PROFISSIONAL.mapa.keys()]
  assert.ok(
    chaves.indexOf('IndDet_crea') < chaves.indexOf('IndDet_NumRegistro'),
    'a ordem no mapa É a preferência — inverter troca qual coluna vence',
  )
})

test('profissional: data fora do CALENDÁRIO é recusada, e a linha entra', () => {
  // Sem isto o Postgres derrubaria a transação inteira por uma data que o legado
  // guardou como texto.
  const dump = lerProfissionais()
  const { relatorio } = traduzirParceiros(dump, PERFIL_PROFISSIONAL)
  const recusa = relatorio.recusados.find((r) => r.coluna === 'IndDet_Dtnacimento')
  assert.equal(recusa?.codigo, '11')
  assert.match(recusa?.motivo ?? '', /calendário/)
  assert.ok(!porCodigo(dump, PERFIL_PROFISSIONAL, '11').valores.has('birth_date'))
  // A data boa entra em ISO.
  assert.equal(porCodigo(dump, PERFIL_PROFISSIONAL, '1').valores.get('birth_date'), '1981-04-12')
})

test('profissional: as duas colunas de ESTADO discordando é contado, não escolhido', () => {
  const dump = lerProfissionais()
  const { relatorio } = traduzirParceiros(dump, PERFIL_PROFISSIONAL)
  assert.equal(relatorio.ativoDivergente.length, 1)
  assert.deepEqual(relatorio.ativoDivergente[0], {
    codigo: '7',
    situacao: 'A',
    conferencia: 'NAO',
  })
  assert.equal(porCodigo(dump, PERFIL_PROFISSIONAL, '7').ativo, true, '`Ind_situacao` manda')
})

test('profissional: grafia FORA do vocabulário de `Ind_Ativo` não vira divergência', () => {
  // Tratá-la como "inativo" acusaria divergência em toda linha ativa e encheria
  // o relatório de ruído. Quem a mede é o inventário.
  const { relatorio } = traduzirParceiros(lerProfissionais(), PERFIL_PROFISSIONAL)
  assert.ok(!relatorio.ativoDivergente.some((d) => d.codigo === '8'))
  assert.equal(relatorio.inventario.get('Ind_Ativo')?.valores.get('X'), 1)
})

test('profissional: `IndDet_quantos` mede as fichas descartadas pela consulta', () => {
  const { relatorio } = traduzirParceiros(lerProfissionais(), PERFIL_PROFISSIONAL)
  const balde = relatorio.inventario.get('IndDet_quantos')
  assert.equal(balde?.valores.get('3'), 1, 'um profissional com três fichas')
  assert.equal(balde?.valores.get('0'), 1, 'um sem ficha nenhuma')
})

test('profissional: `Ind_Nome` vazio cai para a razão social do detalhe', () => {
  const dump = lerProfissionais()
  const { relatorio } = traduzirParceiros(dump, PERFIL_PROFISSIONAL)
  assert.deepEqual(
    relatorio.nomeDeReserva.map((n) => n.codigo),
    ['10'],
  )
  assert.equal(
    porCodigo(dump, PERFIL_PROFISSIONAL, '10').legalName,
    'NORTE PROJETOS ARQUITETURA LTDA',
  )
})

test('profissional: `Ind_Nome` manda quando existe, e a razão vira `trade_name`', () => {
  const um = porCodigo(lerProfissionais(), PERFIL_PROFISSIONAL, '1')
  assert.equal(um.legalName, 'ANA BEATRIZ CORREA')
  assert.equal(um.valores.get('trade_name'), 'ATELIER CORREA ARQUITETURA')
})

test('profissional: 14 linhas, 13 importáveis, 1 rejeitada COM MOTIVO', () => {
  const { relatorio } = traduzirParceiros(lerProfissionais(), PERFIL_PROFISSIONAL)
  assert.equal(relatorio.linhas, 14)
  assert.equal(relatorio.importaveis, 13)
  assert.equal(relatorio.rejeitadas.length, 1)
  assert.equal(relatorio.rejeitadas[0]?.codigo, '14')
})

test('GUARDA VERMELHA: âncora REPETIDA no dump é rejeitada com o motivo', () => {
  const { cabecalho, linhas } = amostra(AMOSTRA_FORNECEDOR)
  const dump = lerDumpDeParceiros(
    arquivo(`${cabecalho}\n${linhas[0]}\n${linhas[0]}\n`),
    LEITURA_DE_FORNECEDOR,
  )
  const { parceiros, relatorio } = traduzirParceiros(dump, PERFIL_FORNECEDOR)
  assert.equal(parceiros.length, 1)
  assert.match(relatorio.rejeitadas[0]?.motivo ?? '', /repetido no dump/)
})

// ─────────────────────────────────────────────────────────────────────────────
// ESTÁGIO 3 — o SQL
// ─────────────────────────────────────────────────────────────────────────────

function sqlDe(perfil: PerfilDeMapa, dump: DumpDeParceiros): string {
  const { parceiros, relatorio } = traduzirParceiros(dump, perfil)
  return gerarSqlDeParceiros(parceiros, perfil, {
    empresa: 'VERTZ',
    fonte: 'amostra',
    linhas: relatorio.linhas,
    importaveis: relatorio.importaveis,
    rejeitadas: relatorio.rejeitadas.length,
    colunasSemDestino: relatorio.colunasSemDestino.length,
    documentosRepetidos: relatorio.documentosRepetidos.length,
    valoresRecusados: relatorio.recusados.length,
  })
}

test('GUARDA DE FORMA: o `UPDATE` de papel é MONOTÔNICO e toca UMA coluna', () => {
  const sql = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  const updates = sql.match(/UPDATE partners SET [^\n]+/g) ?? []
  assert.ok(updates.length > 0)
  for (const u of updates) {
    assert.equal(
      u,
      'UPDATE partners SET is_supplier = true',
      'alargar este UPDATE reescreveria o cadastro que o operador corrigiu pela tela',
    )
  }
  assert.ok(
    sql.includes('AND NOT is_supplier'),
    'sem isto ele reescreveria linha que já tem o papel',
  )
})

test('GUARDA DE FORMA: o profissional acende a SUA flag, e só ela', () => {
  const sql = sqlDe(PERFIL_PROFISSIONAL, lerProfissionais())
  for (const u of sql.match(/UPDATE partners SET [^\n]+/g) ?? []) {
    assert.equal(u, 'UPDATE partners SET is_professional = true')
  }
  assert.ok(!sql.includes('is_supplier'), 'a carga de profissional não fala de fornecedor')
  assert.ok(!sql.includes('is_customer'), 'nem de cliente — quem o acende é a fase 2')
})

test('GUARDA DE FORMA: `partners.active` NUNCA é escrito', () => {
  // O erro que a fase 2 pagou: o inativo aparecia ATIVO na listagem (o vínculo
  // nascia com o DEFAULT) e ficava desativado na ORGANIZAÇÃO inteira.
  for (const [perfil, dump] of [
    [PERFIL_FORNECEDOR, lerFornecedores()],
    [PERFIL_PROFISSIONAL, lerProfissionais()],
  ] as const) {
    const sql = sqlDe(perfil, dump)
    assert.ok(!/INSERT INTO partners \([^)]*\bactive\b/.test(sql))
    assert.ok(!/UPDATE partners SET active/.test(sql))
    assert.ok(sql.includes('INSERT INTO partner_tenant (tenant_id, partner_id, code, active)'))
  }
})

test('o papel fora da lista conhecida é RECUSADO', () => {
  const falso = { ...PERFIL_FORNECEDOR, papel: 'is_customer' } as unknown as PerfilDeMapa
  assert.throws(
    () =>
      gerarSqlDeParceiros([], falso, {
        empresa: 'VERTZ',
        fonte: 'x',
        linhas: 0,
        importaveis: 0,
        rejeitadas: 0,
        colunasSemDestino: 0,
        documentosRepetidos: 0,
        valoresRecusados: 0,
      }),
    /is_customer/,
  )
})

test('o uuid da empresa NÃO é escrito no arquivo — ele é resolvido pelo `code`', () => {
  const sql = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(sql))
  assert.ok(sql.includes("SELECT id INTO empresa FROM tenants WHERE code = 'VERTZ'"))
  assert.ok(sql.includes('RAISE EXCEPTION'))
})

test('`current_setting` vai na forma ESTRITA — sem o segundo argumento', () => {
  // A tolerante (`, true`) devolveria NULL e a carga entraria em lugar nenhum.
  const sql = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  assert.ok(sql.includes("current_setting('app.current_tenant')::uuid"))
  assert.ok(!sql.includes("current_setting('app.current_tenant', true)"))
})

test('parceiro SEM documento não ganha a segunda porta de procura', () => {
  const sql = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  const blocos = sql.split('WITH existente AS (').slice(1)
  const semDocumento = blocos.filter((b) => b.includes("pt.code = '11'"))
  assert.equal(semDocumento.length, 1)
  assert.ok(
    !(semDocumento[0] ?? '').split(');')[0]?.includes('FROM partners p'),
    'sem documento não há o que procurar em `partners`',
  )
})

test('com documento, as DUAS portas entram com `UNION ALL` e desempate explícito', () => {
  const sql = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  assert.ok(sql.includes('  UNION ALL\n  SELECT p.id, 1'))
  assert.ok(sql.includes('  ORDER BY ordem, id\n  LIMIT 1'), 'o desempate tem de ser estável')
  assert.ok(
    !sql.includes('\n  UNION\n'),
    '`UNION` deduplicaria ids iguais e devolveria dois quando as portas divergem',
  )
})

test('GUARDA VERMELHA: a primeira porta exige o PAPEL', () => {
  // O achado que a medição contra Postgres real trouxe: `Cli_Codigo`,
  // `For_codigo` e `Ind_codigo` são três numerações independentes disputando UMA
  // coluna `partner_tenant.code`. Sem este recorte, os 13 profissionais da
  // amostra foram ABSORVIDOS pelos fornecedores de mesmo número — `partners` não
  // cresceu uma linha e treze fornecedores ganharam `is_professional`.
  const fornecedor = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  assert.ok(fornecedor.includes('  JOIN partners pp ON pp.id = pt.partner_id'))
  assert.ok(fornecedor.includes('    AND pp.is_supplier'))
  const profissional = sqlDe(PERFIL_PROFISSIONAL, lerProfissionais())
  assert.ok(profissional.includes('    AND pp.is_professional'))
  assert.ok(!profissional.includes('AND pp.is_supplier'))
})

test('a SEGUNDA porta continua larga — documento é identidade, e não tem papel', () => {
  // É ela que junta a Iluminatti cliente com a Iluminatti fornecedora. Estreitá-la
  // por papel faria o mesmo CNPJ virar dois cadastros e a chave única recusar a
  // carga inteira.
  const sql = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  const porDocumento = sql.slice(sql.indexOf('  UNION ALL\n  SELECT p.id, 1'))
  const ateOFim = porDocumento.slice(0, porDocumento.indexOf('  ORDER BY'))
  assert.ok(!ateOFim.includes('is_supplier'))
  assert.ok(!ateOFim.includes('is_customer'))
})

test('uma transação SÓ — metade do cadastro é pior que nenhum', () => {
  const sql = sqlDe(PERFIL_PROFISSIONAL, lerProfissionais())
  assert.equal((sql.match(/^BEGIN;$/gm) ?? []).length, 1)
  assert.equal((sql.match(/^COMMIT;$/gm) ?? []).length, 1)
})

test('o cabeçalho do `.sql` carrega as contagens do relatório', () => {
  const sql = sqlDe(PERFIL_FORNECEDOR, lerFornecedores())
  assert.ok(sql.includes('12 linha(s) no dump · 11 importável(is) · 1 rejeitada(s)'))
  assert.ok(sql.includes('papel aceso: partners.is_supplier'))
})

// ─────────────────────────────────────────────────────────────────────────────
// A SEGUNDA PASSADA — o especificador
// ─────────────────────────────────────────────────────────────────────────────

const clientes = (...pares: [string, string][]) => ({
  clientes: pares.map(([codigo, ind], i) => ({
    codigo,
    linha: i + 2,
    campos: { Cli_Codigo: codigo, Ind_codigo: ind },
  })),
})

test('especificador: `Ind_codigo` vazio e ZERO são a mesma coisa — sem indicação', () => {
  const r = lerIndicacoes(clientes(['1', ''], ['2', '0'], ['3', '000'], ['4', '10']))
  assert.equal(r.semEspecificador, 3)
  assert.equal(r.indicacoes.length, 1)
  assert.equal(r.indicacoes[0]?.profissional, '10')
})

test('especificador: o zero à ESQUERDA é normalizado dos dois lados', () => {
  // `007` e `7` são o mesmo `int` no legado e strings diferentes aqui; sem
  // normalizar, o JOIN não casaria e o par sumiria em silêncio.
  const r = lerIndicacoes(clientes(['1', '007']))
  assert.equal(r.indicacoes[0]?.profissional, '7')
})

test('especificador: `Ind_codigo` que não é número sai NOMEADO e não entra', () => {
  const r = lerIndicacoes(clientes(['1', 'ARQ-3'], ['2', '5']))
  assert.equal(r.indicacoes.length, 1)
  assert.deepEqual(r.codigoEstranho, [{ cliente: '1', valor: 'ARQ-3', linha: 2 }])
})

test('especificador: a auto-indicação é contada, porque a guarda a descarta calada', () => {
  const r = lerIndicacoes(clientes(['7', '7'], ['8', '9']))
  assert.deepEqual(r.autoIndicacao, ['7'])
  assert.equal(r.indicacoes.length, 2, 'ela entra na VALUES; quem a descarta é o `WHERE`')
})

test('GUARDA DE FORMA: as CINCO guardas do especificador estão no SQL', () => {
  const sql = gerarSqlDoEspecificador(
    [{ cliente: '1', profissional: '10', linha: 2 }],
    'VERTZ',
    'amostra',
  )
  // 1. idempotência e "aditivo"
  assert.ok(sql.includes('AND cliente.specifier_id IS NULL'))
  // 2. o `code` é um espaço de nomes só — cliente não pode virar especificador
  assert.ok(sql.includes('AND profissional.is_professional'))
  // 3. a FK aponta para a própria tabela e aceitaria auto-referência
  assert.ok(sql.includes('AND profissional.id <> cliente.id'))
  // 4. o lado de CÁ também diz o papel: `Ind_codigo` sai de `Clientes`. Sem ela,
  //    os três parceiros de `code = '2'` recebiam o mesmo especificador — medido.
  assert.ok(sql.includes('AND cliente.is_customer'))
  // 5. os dois lados precisam de vínculo NESTA empresa
  assert.equal((sql.match(/JOIN partner_tenant /g) ?? []).length, 2)
  assert.ok(sql.includes("current_setting('app.current_tenant')::uuid"))
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(sql))
})

test('especificador: um `UPDATE` só, com os pares numa `VALUES`', () => {
  const sql = gerarSqlDoEspecificador(
    [
      { cliente: '1', profissional: '10', linha: 2 },
      { cliente: '2', profissional: '11', linha: 3 },
    ],
    'VERTZ',
    'amostra',
  )
  assert.equal((sql.match(/UPDATE partners/g) ?? []).length, 1)
  assert.ok(sql.includes("  ('1', '10'),\n  ('2', '11')"))
  assert.equal((sql.match(/^BEGIN;$/gm) ?? []).length, 1)
})

test('especificador: aspa no código é escapada, não interpolada', () => {
  const sql = gerarSqlDoEspecificador(
    [{ cliente: "1'; DROP TABLE partners; --", profissional: '10', linha: 2 }],
    'VERTZ',
    'amostra',
  )
  assert.ok(sql.includes("('1''; DROP TABLE partners; --', '10')"))
})
