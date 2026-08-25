/**
 * A bateria do ETL de PREÇO. `node scripts/etl/autoteste-precos.ts`.
 *
 * Irmã de `autoteste.ts` e `autoteste-negocio.ts`, e separada delas pela mesma
 * razão: são fontes, mapas e destinos diferentes, e um arquivo só faria o
 * `--test-name-pattern` de um trilho arrastar os outros. Roda em `node:test` e não
 * em Vitest porque `vitest.config.ts` varre `tests/**` e puxaria Testcontainers
 * para exercitar conversão de escala.
 *
 * **O que ela existe para provar é que as guardas sabem ficar VERMELHAS.** Guarda
 * de preço que falha calada é a pior espécie: o número sai plausível, entra no
 * orçamento, e aparece na fatura.
 *
 * As guardas deste trilho, e o que cada uma custaria se parasse de casar:
 *
 * - **a forma do número** — `1.234,56` lido como `1,23456` ou como `123456`
 *   difere por mil num campo de dinheiro;
 * - **o teto do percentual** — `ck_cost_profiles_percentuais` derrubaria a
 *   transação inteira na linha 300, depois de 299 terem entrado;
 * - **o teto do nome** — `varchar(120)`, e nada é truncado;
 * - **a chave do perfil** — `uq_cost_profiles_nome` recusa o segundo homônimo;
 * - **o índice positivo** — `ck_price_indexes_valor_positivo`; zero zeraria em
 *   silêncio todo preço daquele fornecedor;
 * - **o perfil do índice** — `cost_profile_id` NULO é legítimo (fornecedor sem
 *   cascata) e por isso não pode ser TAMBÉM o sintoma de um perfil não achado;
 * - **um índice por fornecedor** — `uq_price_indexes_supplier`, a regra que tira
 *   244 dos 376 da carga;
 * - **o mapa para a conta** — coluna renomeada vira zero, e zero é um perfil sem
 *   negociação, que não parece defeito nenhum.
 *
 * Cada uma tem aqui o caso que a reprova, montado com dado de mentira. E há o
 * outro lado, que é o que faz a bateria valer: um caso que passa VERDE por cima da
 * mesma guarda, para que "recusa tudo" não seja o jeito fácil de ficar verde.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { perfilParaCalculo } from './conferencia-precos.ts'
import { lerCsv } from './fonte.ts'
import {
  COLUNAS_DE_CUSTO,
  COLUNAS_DE_INDICE,
  conferirFonte,
  type FonteDePrecos,
} from './legado-precos.ts'
import { centavos, quatroCasas, traduzirPrecos } from './mapa-precos.ts'
import { gerarSqlDePrecos } from './sql-precos.ts'

// ---------------------------------------------------------------------------
// Fábrica de fonte de mentira. Nenhum fornecedor real, nenhum preço real.
// ---------------------------------------------------------------------------

type Campos = Record<string, string>

/** Uma linha de `custo.csv` com tudo vazio, menos o que o caso ligar. */
function perfil(sobrepor: Campos): Campos {
  const linha: Campos = {}
  for (const c of COLUNAS_DE_CUSTO) linha[c] = ''
  linha.Cus_situacao = 'A'
  return { ...linha, ...sobrepor }
}

/** Idem, para `indice_preco.csv`. */
function indice(sobrepor: Campos): Campos {
  const linha: Campos = {}
  for (const c of COLUNAS_DE_INDICE) linha[c] = ''
  linha.Ipr_situacao = 'A'
  return { ...linha, ...sobrepor }
}

function fonteDe(perfis: Campos[], indices: Campos[]): FonteDePrecos {
  return {
    base: '(mentira)',
    perfis,
    indices,
    colunasDeCusto: [...COLUNAS_DE_CUSTO],
    colunasDeIndice: [...COLUNAS_DE_INDICE],
  }
}

/** O par mínimo que ENTRA — a referência contra a qual cada recusa é medida. */
const PERFIL_BOM = perfil({
  Cus_codigo: '7',
  for_codigo: '100',
  Cus_Nome: 'CONDICAO PADRAO',
  Cus_desconto1: '10,0000',
})
const INDICE_BOM = indice({
  for_codigo: '100',
  Ipr_descricao: 'CONDICAO PADRAO',
  Ipr_custo: '7',
  Ipr_Indice: '2,5600',
})

// ---------------------------------------------------------------------------

describe('1. as escalas — quatro casas, e duas bases diferentes', () => {
  it('percentual: `65,5100` vira 655100, sem passar por float', () => {
    assert.equal(quatroCasas('65,5100'), 655_100)
    // O caminho ingênuo (`Number('65.51') * 10000`) dá 655099.9999999999. Aqui a
    // conta é sobre os dígitos, então não há nada para arredondar de volta.
    assert.equal(quatroCasas('65,51'), 655_100)
  })

  it('índice: `2,5600` vira 25600 — a mesma conversão, outro significado', () => {
    assert.equal(quatroCasas('2,5600'), 25_600)
    assert.equal(quatroCasas('1'), 10_000)
  })

  it('vazio é `null`, e não zero — "não cobra frete" não é "ninguém preencheu"', () => {
    assert.equal(quatroCasas(''), null)
    assert.equal(quatroCasas('   '), null)
  })

  it('VERMELHA: ponto é recusado, porque milhar e decimal diferem por mil', () => {
    assert.equal(quatroCasas('1.234,56'), 'forma-desconhecida')
    assert.equal(quatroCasas('1.234'), 'forma-desconhecida')
    assert.equal(quatroCasas('12,3'), 123_000)
  })

  it('VERMELHA: texto, sinal e cinco casas não passam por número', () => {
    assert.equal(quatroCasas('N/A'), 'forma-desconhecida')
    assert.equal(quatroCasas('-1,0000'), 'forma-desconhecida')
    assert.equal(quatroCasas('1,00000'), 'forma-desconhecida')
  })

  it('centavos arredonda MEIO PARA CIMA, como o `round(x,2)` do T-SQL', () => {
    assert.equal(centavos('140,4400'), 14_044)
    // `7,0699` é real: um dos três índices do legado com a terceira casa usada.
    assert.equal(centavos('7,0699'), 707)
    assert.equal(centavos('0,0050'), 1)
    assert.equal(centavos('0,0049'), 0)
  })
})

describe('2. o perfil de custo, e as três coisas que o banco recusaria', () => {
  it('VERDE: o perfil mínimo entra, com o desconto na escala certa', () => {
    const r = traduzirPrecos(fonteDe([PERFIL_BOM], []))
    assert.equal(r.rejeitadas.length, 0)
    assert.equal(r.perfis.length, 1)
    assert.equal(r.perfis[0]?.percentuais.get('discount1_percent'), 100_000)
    assert.equal(r.perfis[0]?.ativo, true)
  })

  it('VERMELHA: percentual acima de 100% — `ck_cost_profiles_percentuais`', () => {
    const f = fonteDe([perfil({ ...PERFIL_BOM, Cus_IPI: '150,0000' })], [])
    const r = traduzirPrecos(f)
    assert.equal(r.perfis.length, 0)
    assert.match(r.rejeitadas[0]?.motivo ?? '', /passa de 100%/)
  })

  it('VERMELHA: nome acima de 120 — `varchar(120)`, e nada é truncado', () => {
    const f = fonteDe([perfil({ ...PERFIL_BOM, Cus_Nome: 'X'.repeat(121) })], [])
    const r = traduzirPrecos(f)
    assert.equal(r.perfis.length, 0)
    assert.match(r.rejeitadas[0]?.motivo ?? '', /121 caracteres/)
    // E o de 120 entra: a guarda é um teto, não um medo de nome comprido.
    const cabe = traduzirPrecos(fonteDe([perfil({ ...PERFIL_BOM, Cus_Nome: 'X'.repeat(120) })], []))
    assert.equal(cabe.perfis.length, 1)
  })

  it('VERMELHA: dois perfis com o mesmo nome no mesmo fornecedor', () => {
    const f = fonteDe([PERFIL_BOM, perfil({ ...PERFIL_BOM, Cus_codigo: '8' })], [])
    const r = traduzirPrecos(f)
    assert.equal(r.perfis.length, 1)
    assert.match(r.rejeitadas[0]?.motivo ?? '', /uq_cost_profiles_nome/)
  })

  it('VERDE: o mesmo nome em fornecedores DIFERENTES entra duas vezes', () => {
    const f = fonteDe(
      [PERFIL_BOM, perfil({ ...PERFIL_BOM, Cus_codigo: '8', for_codigo: '200' })],
      [],
    )
    assert.equal(traduzirPrecos(f).perfis.length, 2)
  })

  it('VERMELHA: número ilegível derruba a linha inteira, não só o campo', () => {
    const f = fonteDe([perfil({ ...PERFIL_BOM, Cus_Simples: '8.5' })], [])
    const r = traduzirPrecos(f)
    assert.equal(r.perfis.length, 0)
    assert.match(r.rejeitadas[0]?.motivo ?? '', /não é número/)
  })

  it('`Cus_situacao` diferente de `A` entra DESATIVADO, não é recusado', () => {
    const r = traduzirPrecos(fonteDe([perfil({ ...PERFIL_BOM, Cus_situacao: 'D' })], []))
    assert.equal(r.perfis.length, 1)
    assert.equal(r.perfis[0]?.ativo, false)
  })
})

describe('3. o índice, e o perfil de que ele depende', () => {
  it('VERDE: índice com perfil resolvido entra, apontando para o NOME do perfil', () => {
    const r = traduzirPrecos(fonteDe([PERFIL_BOM], [INDICE_BOM]))
    assert.equal(r.rejeitadas.length, 0)
    assert.equal(r.indices.length, 1)
    assert.equal(r.indices[0]?.valor, 25_600)
    assert.equal(r.indices[0]?.perfilNome, 'CONDICAO PADRAO')
  })

  it('VERDE: `1,0000` é índice VÁLIDO — 11 fornecedores reais vendem pelo líquido', () => {
    const f = fonteDe([PERFIL_BOM], [indice({ ...INDICE_BOM, Ipr_Indice: '1,0000' })])
    const r = traduzirPrecos(f)
    assert.equal(r.indices.length, 1)
    assert.equal(r.indices[0]?.valor, 10_000)
  })

  it('VERMELHA: índice zero ou vazio — `ck_price_indexes_valor_positivo`', () => {
    for (const valor of ['0,0000', '0', '']) {
      const r = traduzirPrecos(
        fonteDe([PERFIL_BOM], [indice({ ...INDICE_BOM, Ipr_Indice: valor })]),
      )
      assert.equal(r.indices.length, 0, `Ipr_Indice=${JSON.stringify(valor)} deveria ser recusado`)
      assert.match(r.rejeitadas[0]?.motivo ?? '', /não é maior que zero/)
    }
  })

  it('VERMELHA: `Ipr_custo` sem perfil — nulo legítimo não pode virar sintoma', () => {
    const r = traduzirPrecos(fonteDe([PERFIL_BOM], [indice({ ...INDICE_BOM, Ipr_custo: '999' })]))
    assert.equal(r.indices.length, 0)
    assert.match(r.rejeitadas[0]?.motivo ?? '', /não casa com perfil importável/)
  })

  it('VERMELHA: índice cujo perfil foi REJEITADO também não entra', () => {
    // O perfil cai pelo teto do percentual; o índice não pode sobreviver a ele.
    const f = fonteDe([perfil({ ...PERFIL_BOM, Cus_IPI: '150,0000' })], [INDICE_BOM])
    const r = traduzirPrecos(f)
    assert.equal(r.perfis.length, 0)
    assert.equal(r.indices.length, 0)
    assert.equal(r.rejeitadas.length, 2)
  })

  it('VERMELHA: `Cus_codigo` repetido não é desempatado por sorteio', () => {
    const f = fonteDe(
      [PERFIL_BOM, perfil({ ...PERFIL_BOM, Cus_Nome: 'OUTRA', for_codigo: '200' })],
      [INDICE_BOM],
    )
    const r = traduzirPrecos(f)
    assert.equal(r.perfis.length, 2)
    assert.equal(r.indices.length, 0)
    assert.match(r.rejeitadas[0]?.motivo ?? '', /casa com 2 perfis/)
  })

  it('VERMELHA: o perfil apontado é de OUTRO fornecedor — a FK composta não confere', () => {
    const f = fonteDe([perfil({ ...PERFIL_BOM, for_codigo: '200' })], [INDICE_BOM])
    const r = traduzirPrecos(f)
    assert.equal(r.indices.length, 0)
    assert.match(r.rejeitadas[0]?.motivo ?? '', /é do fornecedor 200, e o índice é do 100/)
  })
})

describe('4. um índice por fornecedor — a regra que tira 244 dos 376', () => {
  const SEGUNDO_PERFIL = perfil({
    Cus_codigo: '8',
    for_codigo: '100',
    Cus_Nome: 'CONDICAO ESPECIAL',
  })
  const SEGUNDO_INDICE = indice({
    for_codigo: '100',
    Ipr_descricao: 'CONDICAO ESPECIAL',
    Ipr_custo: '8',
    Ipr_Indice: '3,0000',
  })

  it('VERMELHA: dois índices no mesmo fornecedor — NENHUM entra', () => {
    const r = traduzirPrecos(fonteDe([PERFIL_BOM, SEGUNDO_PERFIL], [INDICE_BOM, SEGUNDO_INDICE]))
    assert.equal(r.indices.length, 0)
    assert.equal(r.indicesForaPorAmbiguidade, 2)
    assert.equal(r.ambiguos.length, 1)
    assert.equal(r.ambiguos[0]?.fornecedor, '100')
    assert.equal(r.ambiguos[0]?.linhas.length, 2)
    // Os PERFIS entram assim mesmo: `cost_profiles` aceita N por fornecedor, e o
    // custo continua calculável. Quem some é só o multiplicador da venda.
    assert.equal(r.perfis.length, 2)
  })

  it('não é "o primeiro vence" disfarçado — o segundo também não entra', () => {
    const r = traduzirPrecos(fonteDe([PERFIL_BOM, SEGUNDO_PERFIL], [SEGUNDO_INDICE, INDICE_BOM]))
    assert.equal(r.indices.length, 0)
  })

  it('VERDE: um índice por fornecedor, em dois fornecedores, entram os dois', () => {
    const f = fonteDe(
      [PERFIL_BOM, perfil({ ...SEGUNDO_PERFIL, for_codigo: '200' })],
      [INDICE_BOM, indice({ ...SEGUNDO_INDICE, for_codigo: '200' })],
    )
    const r = traduzirPrecos(f)
    assert.equal(r.indices.length, 2)
    assert.equal(r.ambiguos.length, 0)
  })

  it('índice INATIVO conta para a ambiguidade — a chave não conhece `active`', () => {
    const f = fonteDe(
      [PERFIL_BOM, SEGUNDO_PERFIL],
      [INDICE_BOM, indice({ ...SEGUNDO_INDICE, Ipr_situacao: 'D' })],
    )
    // `uq_price_indexes_supplier` é sobre `(tenant_id, supplier_id)` e não filtra
    // por `active`: dois deles colidem mesmo com um desativado.
    assert.equal(traduzirPrecos(f).indices.length, 0)
  })
})

describe('5. o mapa para a CONTA — a guarda que falharia mais calada', () => {
  it('todo campo de `PerfilDeCusto` recebe um valor do perfil traduzido', () => {
    // Cada percentual do legado recebe um valor DIFERENTE. Se o mapa deixar de
    // ligar um deles, ele sai `0` — e um zero no meio de dezesseis percentuais é
    // exatamente o que ninguém vê. Aqui o zero reprova.
    const cheio = perfil({
      Cus_codigo: '1',
      for_codigo: '100',
      Cus_Nome: 'TUDO LIGADO',
      Cus_desconto1: '1,0000',
      Cus_desconto2: '2,0000',
      Cus_desconto3: '3,0000',
      Cus_desconto4: '4,0000',
      Cus_CreditoICMS: '5,0000',
      Cus_CreditoPIS: '6,0000',
      Cus_CreditoCOFINS: '7,0000',
      Cus_IPI: '8,0000',
      Cus_Embalagens: '9,0000',
      Cus_Financeira: '10,0000',
      Cus_Frete: '11,0000',
      Cus_outros: '12,0000',
      Cus_Simples: '13,0000',
      Cus_PorcCartao: '14,0000',
      Cus_CustoFixo: '15,0000',
      Cus_Desconto: '16,0000',
      Cus_FreteemCompra: 'True',
    })
    const traduzido = traduzirPrecos(fonteDe([cheio], [])).perfis[0]
    assert.ok(traduzido)
    const p = perfilParaCalculo(traduzido)
    for (const [campo, valor] of Object.entries(p)) {
      if (campo === 'freightInPurchase') {
        assert.equal(valor, true, 'a flag de frete não chegou à conta')
        continue
      }
      assert.notEqual(valor, 0, `\`${campo}\` saiu ZERO — o mapa perdeu a coluna dele`)
    }
    // E os valores não estão trocados entre si: o primeiro e o último bastam para
    // pegar uma lista deslocada em um.
    assert.equal(p.discount1Percent, 10_000)
    assert.equal(p.costDiscountPercent, 160_000)
  })
})

describe('6. a fonte — coluna que some, e aspas que não delimitam nada', () => {
  it('VERMELHA: coluna que o mapa lê e o dump não tem', () => {
    const f = fonteDe([PERFIL_BOM], [INDICE_BOM])
    f.colunasDeCusto = f.colunasDeCusto.filter((c) => c !== 'Cus_CreditoPIS')
    const problemas = conferirFonte(f)
    assert.equal(problemas.length, 1)
    assert.equal(problemas[0]?.coluna, 'Cus_CreditoPIS')
  })

  it('VERDE: a fonte completa não tem queixa', () => {
    assert.deepEqual(conferirFonte(fonteDe([PERFIL_BOM], [INDICE_BOM])), [])
  })

  it('aspa DENTRO do valor passa; campo DELIMITADO por aspas é recusado', () => {
    const base = mkdtempSync(join(tmpdir(), 'etl-precos-'))
    mkdirSync(join(base, 'config'))
    // `54"` é polegada, e é assim que sete linhas de `indice_preco.csv` são.
    writeFileSync(join(base, 'config', 'ok.csv'), 'a;b\r\nTELA 54";2,5600\r\n', 'utf8')
    const linhas = lerCsv(base, 'ok.csv')
    assert.equal(linhas[0]?.a, 'TELA 54"')
    assert.equal(linhas[0]?.b, '2,5600')

    // Este seria partido no lugar errado — e é por isso que a guarda existe.
    writeFileSync(join(base, 'config', 'ruim.csv'), 'a;b\r\n"x;y";2\r\n', 'utf8')
    assert.throws(() => lerCsv(base, 'ruim.csv'), /DELIMITADO por aspas/)
  })
})

describe('7. o SQL — aditivo, recortado por empresa, e na ordem que a FK exige', () => {
  const sql = gerarSqlDePrecos(traduzirPrecos(fonteDe([PERFIL_BOM], [INDICE_BOM])), {
    empresa: 'VERTZ',
    fonte: '(mentira)',
  })

  it('idempotente por PROCURA: `WHERE NOT EXISTS`, nunca `ON CONFLICT`', () => {
    assert.match(sql, /WHERE NOT EXISTS/)
    assert.doesNotMatch(sql, /ON CONFLICT/)
  })

  it('a empresa é resolvida pelo `code`, e o GUC é posto na transação', () => {
    // Sem o `set_config`, o `NOT EXISTS` não enxerga o que já entrou (FORCE RLS) e
    // a segunda execução morre na chave. Sem o `RAISE`, uma empresa inexistente
    // carregaria tudo para lugar nenhum, em silêncio.
    assert.match(sql, /set_config\('app\.current_tenant'/)
    assert.match(sql, /RAISE EXCEPTION 'Empresa % nao existe/)
    assert.match(sql, /current_setting\('app\.current_tenant'\)::uuid/)
    // Sem o segundo argumento: parâmetro não declarado tem de ABORTAR, não devolver
    // NULL. Ver o cabeçalho de `sql-precos.ts`.
    assert.doesNotMatch(sql, /current_setting\('app\.current_tenant', true\)/)
  })

  it('o fornecedor é procurado com `is_supplier`, porque `code` não é único', () => {
    assert.match(sql, /JOIN partners p\n {2}ON p\.id = pt\.partner_id\n {1}AND p\.is_supplier/)
    assert.match(sql, /RAISE EXCEPTION\n {6}'Codigo\(s\) de fornecedor casando com mais de um/)
  })

  it('o perfil vem ANTES do índice — `price_indexes` tem FK para `cost_profiles`', () => {
    const perfilEm = sql.indexOf('INSERT INTO cost_profiles')
    const indiceEm = sql.indexOf('INSERT INTO price_indexes')
    assert.ok(perfilEm > 0 && indiceEm > perfilEm, 'a ordem dos INSERT inverteu')
    assert.ok(sql.indexOf('BEGIN;') < perfilEm && sql.trimEnd().endsWith('COMMIT;'))
  })

  it('o `cost_profile_id` sai de JOIN, não de LEFT JOIN', () => {
    // Com `LEFT JOIN`, um perfil não achado entraria como `cost_profile_id` NULO —
    // que é indistinguível de "fornecedor sem cascata", o caso legítimo.
    const trecho = sql.slice(sql.indexOf('INSERT INTO price_indexes'))
    assert.match(trecho, /\nJOIN cost_profiles c/)
    assert.doesNotMatch(trecho, /LEFT JOIN/)
  })

  it('nenhum uuid literal: o arquivo tem de valer em qualquer banco', () => {
    assert.doesNotMatch(sql, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
  })

  it('sem índice importável, o arquivo ainda carrega os perfis', () => {
    const so = gerarSqlDePrecos(traduzirPrecos(fonteDe([PERFIL_BOM], [])), {
      empresa: 'VERTZ',
      fonte: '(mentira)',
    })
    assert.match(so, /INSERT INTO cost_profiles/)
    assert.doesNotMatch(so, /INSERT INTO price_indexes/)
    assert.match(so, /nenhum indice importavel/)
  })
})
