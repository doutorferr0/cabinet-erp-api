/**
 * A bateria do ETL. `node scripts/etl/autoteste.ts`.
 *
 * Roda em `node:test` e não em Vitest por um motivo mecânico: `vitest.config.ts`
 * varre `tests/**` e este pipeline vive em `scripts/etl/**`. Um arquivo em
 * `tests/` puxaria o Testcontainers da suíte inteira para exercitar transformação
 * de texto que não precisa de banco nenhum.
 *
 * **O que esta bateria existe para provar é que as guardas sabem ficar
 * VERMELHAS.** `conferirMapa` e `colisoes` são guardas de presença, e guarda de
 * presença é a que falha calada: se a expressão parar de casar, ela não acha nada
 * e sai verde para sempre — foi exatamente isso que `tests/procedencia.test.ts`
 * passou a cobrir depois de a lição ser paga uma vez. Aqui cada guarda tem o caso
 * que a faz reprovar, com dado de mentira montado para isso.
 *
 * Os casos de fonte real, no fim, medem o dump que está no disco. Eles não fixam
 * números que o dump possa mudar de boa-fé (quantas telas, quantas concessões) —
 * fixam INVARIANTES: nenhum papel importado alcança tudo, todo slug carrega a
 * procedência, e o SQL não tem caminho de reescrita.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acharLegado, ehSim, semDecoracao } from './fonte.ts'
import { lerRbac, type OpcaoDoLegado } from './legado.ts'
import { conferirMapa, MAPA, permissoesSemFonte } from './mapa-rbac.ts'
import { colisoes, humanizar, type PapelTraduzido, slugificar, traduzir } from './papeis.ts'
import { gerarSql, texto } from './sql.ts'

function opcaoFalsa(id: string, titulo: string, nomeMenu = `m${id}`): OpcaoDoLegado {
  return {
    id,
    chave: `${id}:${nomeMenu}`,
    idPai: '1',
    titulo,
    nomeMenu,
    caminho: titulo,
    formulario: null,
    tabelas: [],
  }
}

function papelFalso(slug: string, nome: string): PapelTraduzido {
  return {
    slug,
    nome,
    ativo: true,
    permissoes: [],
    origem: new Map(),
    semDestino: [],
    telasComEscrita: 0,
  }
}

// ─── Leitura da fonte ────────────────────────────────────────────────────────

test('X é sim; `-` e vazio são não', () => {
  assert.equal(ehSim('X'), true)
  assert.equal(ehSim('-'), false)
  assert.equal(ehSim(''), false)
  assert.equal(ehSim(undefined), false)
  // `x` minúsculo NÃO é sim: o dump usa maiúscula, e aceitar as duas seria
  // inventar tolerância para um caso que a fonte não produz.
  assert.equal(ehSim('x'), false)
})

test('a decoração do menu sai, o título fica', () => {
  assert.equal(semDecoracao('----------> Acabamentos'), 'Acabamentos')
  assert.equal(semDecoracao('-----> Contadores'), 'Contadores')
  assert.equal(semDecoracao('Tabelas'), 'Tabelas')
})

// ─── Nome e slug ─────────────────────────────────────────────────────────────

test('cedilha vira c, não some', () => {
  // Sem a decomposição NFD antes de cortar acentos, `Ç` não casa com a faixa de
  // marcas combinantes e desaparece: `administrao`.
  assert.equal(slugificar('ADMINISTRAÇÃO'), 'softlux-administracao')
  assert.equal(slugificar('AUTOMAÇÃO'), 'softlux-automacao')
  assert.equal(slugificar('VENDAS SP'), 'softlux-vendas-sp')
})

test('todo slug carrega a procedência', () => {
  for (const descricao of ['SUPERVISOR', 'VENDEDORES', 'TECNICO']) {
    assert.ok(slugificar(descricao).startsWith('softlux-'), descricao)
  }
})

test('sigla curta sobrevive à humanização', () => {
  assert.equal(humanizar('VENDAS SP'), 'Vendas SP')
  assert.equal(humanizar('SUPERVISOR'), 'Supervisor')
  assert.equal(humanizar('ADMINISTRAÇÃO'), 'Administração')
})

// ─── A guarda do mapa sabe reprovar ──────────────────────────────────────────

test('mapa aponta para id que a fonte não tem mais: REPROVA', () => {
  const problemas = conferirMapa([opcaoFalsa('20', 'Clientes')])
  assert.ok(problemas.length > 0)
  assert.ok(problemas.some((p) => p.queixa.includes('a fonte não tem o id')))
})

test('id que passou a apontar para outra tela: REPROVA', () => {
  // O caso silencioso: o `id` continua existindo, então uma guarda que só
  // confere presença passaria — e a permissão iria para a tela errada.
  const opcoes = [...MAPA].map(([id, t]) =>
    id === '20' ? opcaoFalsa(id, 'Outra Coisa Qualquer') : opcaoFalsa(id, t.rotulo),
  )
  const problemas = conferirMapa(opcoes)
  assert.equal(problemas.length, 1)
  assert.equal(problemas[0]?.id, '20')
  assert.ok(problemas[0]?.queixa.includes('a fonte diz'))
})

test('mapa em dia contra a fonte de mentira: passa', () => {
  const opcoes = [...MAPA].map(([id, t]) => opcaoFalsa(id, t.rotulo))
  assert.deepEqual(conferirMapa(opcoes), [])
})

test('id ambíguo passa se QUALQUER uma das telas casar', () => {
  // É a semântica do legado: o `id` alcança as duas, e o mapa nomeia uma delas.
  const opcoes = [...MAPA].map(([id, t]) => opcaoFalsa(id, t.rotulo))
  opcoes.push(opcaoFalsa('284', 'Nota Fiscal Eletrônica', 'mOutra'))
  assert.deepEqual(conferirMapa(opcoes), [])
})

// ─── A guarda de colisão sabe reprovar ───────────────────────────────────────

test('slug de template da 0031: REPROVA', () => {
  const achadas = colisoes([papelFalso('owner', 'Qualquer Nome')])
  assert.ok(achadas.some((c) => c.contra.includes('0031')))
})

test('nome que colide com template: REPROVA', () => {
  // `ux_org_roles_name` é sobre `lower(btrim(name))` — "  administrador  " colide.
  const achadas = colisoes([papelFalso('softlux-x', '  Administrador  ')])
  assert.ok(achadas.some((c) => c.contra.includes('ux_org_roles_name')))
})

test('dois grupos com o mesmo nome: REPROVA', () => {
  const achadas = colisoes([papelFalso('softlux-a', 'Vendas'), papelFalso('softlux-b', 'vendas')])
  assert.ok(achadas.some((c) => c.contra.includes('mesmo nome')))
})

test('papéis distintos e fora da zona da 0031: passa', () => {
  assert.deepEqual(colisoes([papelFalso('softlux-a', 'Um'), papelFalso('softlux-b', 'Dois')]), [])
})

// ─── Emissão de SQL ──────────────────────────────────────────────────────────

test('aspa simples é dobrada, não removida', () => {
  assert.equal(texto("Compras d'Oeste"), "'Compras d''Oeste'")
})

test('quebra de linha e byte nulo são RECUSADOS, não limpos', () => {
  // Sanitizar em silêncio gravaria um nome diferente do que a fonte tem.
  assert.throws(() => texto('linha\nquebrada'), /quebra de linha/)
  assert.throws(() => texto('nulo\0dentro'), /byte nulo/)
})

test('o SQL não tem caminho de reescrita', () => {
  const { papeis } = traduzir(lerRbac(acharLegado()))
  const sql = gerarSql(papeis, { fonte: 'x', telasSemDestino: 0, idsAmbiguos: 0 })
  // Aditivo: nem UPDATE, nem DELETE, nem ON CONFLICT. Ver o cabeçalho de `sql.ts`.
  assert.ok(!/\bON CONFLICT\b/i.test(sql), 'ON CONFLICT')
  assert.ok(!/^\s*UPDATE\b/im.test(sql), 'UPDATE')
  assert.ok(!/^\s*DELETE\b/im.test(sql), 'DELETE')
  // E toda inserção é condicional.
  const inserts = sql.match(/INSERT INTO/g)?.length ?? 0
  const guardas = sql.match(/NOT EXISTS/g)?.length ?? 0
  assert.ok(inserts > 0)
  assert.equal(guardas, inserts)
})

test('o SQL é uma transação só', () => {
  const { papeis } = traduzir(lerRbac(acharLegado()))
  const sql = gerarSql(papeis, { fonte: 'x', telasSemDestino: 0, idsAmbiguos: 0 })
  assert.equal(sql.match(/^BEGIN;$/gm)?.length, 1)
  assert.equal(sql.match(/^COMMIT;$/gm)?.length, 1)
})

test('duas execuções geram o MESMO texto', () => {
  // Ordem instável faria o `diff` de duas rodadas mostrar mudança onde não houve.
  const uma = traduzir(lerRbac(acharLegado()))
  const outra = traduzir(lerRbac(acharLegado()))
  const cabecalho = { fonte: 'x', telasSemDestino: 0, idsAmbiguos: 0 }
  assert.equal(gerarSql(uma.papeis, cabecalho), gerarSql(outra.papeis, cabecalho))
})

// ─── Contra o dump real ──────────────────────────────────────────────────────

test('a fonte real traduz, e o mapa está em dia com ela', () => {
  const rbac = lerRbac(acharLegado())
  assert.deepEqual(conferirMapa(rbac.opcoes), [])
  assert.ok(rbac.grupos.length > 0)

  const { papeis } = traduzir(rbac)
  assert.equal(papeis.length, rbac.grupos.length, 'um papel por grupo')
  assert.deepEqual(colisoes(papeis), [])
})

test('nenhum papel importado alcança tudo', () => {
  // `grants_all` implica alcançar toda permissão FUTURA. Um grupo do legado não
  // pode herdar isso — o `CHECK` do banco recusaria, e o ETL não tenta.
  const { papeis } = traduzir(lerRbac(acharLegado()))
  const sql = gerarSql(papeis, { fonte: 'x', telasSemDestino: 0, idsAmbiguos: 0 })
  assert.ok(!/grants_all.*true/i.test(sql))
  assert.ok(!/'system'/.test(sql), 'papel importado nasce factory')
})

test('a ambiguidade do legado é reconhecida, não escondida', () => {
  const rbac = lerRbac(acharLegado())
  // `sisopcoes` não tem PK e o dump de 2026-08-11 tem 284 e 302 apontando para
  // duas telas cada. Se um dump futuro resolver isso, o número cai e o teste
  // continua válido; o que ele proíbe é a leitura DEIXAR de enxergá-los.
  assert.ok(rbac.ambiguas.size >= 2, `ambíguos: ${rbac.ambiguas.size}`)
  const oitentaEQuatro = rbac.ambiguas.get('284')
  assert.ok(oitentaEQuatro)
  const titulos = oitentaEQuatro.map((o) => o.titulo)
  assert.ok(titulos.includes('Contadores'))
})

test('leitura do legado não vira permissão', () => {
  // Consultar/Imprimir são leitura, e leitura no Cabinet não passa por permissão.
  // Um grupo que só CONSULTA não pode sair daqui com permissão de escrita.
  const rbac = lerRbac(acharLegado())
  const soLeitura = {
    ...rbac,
    concessoes: rbac.concessoes.map((c) => ({
      ...c,
      acoes: { ...c.acoes, alterar: false, excluir: false, inserir: false },
    })),
  }
  const { papeis } = traduzir(soLeitura)
  for (const p of papeis) assert.deepEqual(p.permissoes, [], p.slug)
})

test('as permissões sem fonte no legado são as esperadas', () => {
  // Tarefas e atividades são do Cabinet, não do Softlux; a reservada não é de
  // ninguém por desenho. Se esta lista CRESCER, uma tela deixou de ser mapeada.
  //
  // As duas de `venda:` entraram pela #108 e o teste as pegou — que é o serviço
  // que ele presta. Elas não têm fonte de verdade: o legado concede por TELA de
  // menu, e furar o teto de desconto não é uma tela, é uma autorização no meio do
  // lançamento. Não há `sisopcoes` para mapear, então elas ficam aqui, declaradas,
  // em vez de o mapa fingir uma origem.
  assert.deepEqual(permissoesSemFonte().sort(), [
    'atividades:editar',
    'sistema:administrar',
    'tarefas:editar',
    'venda:alterar-valor',
    'venda:desconto-acima-do-teto',
  ])
})

test('o inventário do que falta não está vazio', () => {
  // 287 telas para 13 permissões: o resto é o que o Cabinet ainda não faz. Zero
  // aqui significaria que o mapa passou a casar com tudo — e aí ele não mede nada.
  const { inventario } = traduzir(lerRbac(acharLegado()))
  assert.ok(inventario.length > 100, `inventário: ${inventario.length}`)
})
