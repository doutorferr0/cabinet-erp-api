/**
 * LIMPEZA DA AMOSTRA — o outro lado da demarcação, e a parte que não pode envelhecer.
 *
 * `semear-producao.ts` põe a amostra numa empresa PRÓPRIA (`ZZ-DEMO`), porque
 * demarcar por container é o que dispensa um campo "isto é de mentira" em toda
 * tabela. Só que demarcar sem saber remover é meia decisão: no lugar deste arquivo,
 * o `deploy/README.md` carregava um bloco de `DELETE` escrito à mão.
 *
 * **Esse bloco envelhecia calado.** Medido em 24/08: `TABELAS_POR_EMPRESA` tinha
 * **72** tabelas e o bloco cobria **24** — 48 de fora. Elas não tinham linha fake só
 * porque o gerador ainda não as semeava; o primeiro `INSERT` novo em
 * `semear-dev-empresa.ts` quebraria a remoção sem nenhuma guarda reclamar, e o
 * sintoma apareceria no pior lugar possível: na hora de limpar o banco de produção
 * do cliente.
 *
 * Por isso aqui **não existe lista de tabelas**. A ordem sai do catálogo do
 * Postgres a cada execução: quem tem `tenant_id` é descoberto em `pg_attribute`, e
 * a ordem de exclusão é a ordenação topológica do grafo de `pg_constraint` — filho
 * antes de pai. Tabela por empresa que nasça amanhã entra sozinha, no lugar certo.
 *
 * **O `ON DELETE CASCADE` é o perigo de verdade, e o banco NÃO segura.** Medido em
 * 25/08: das 31 chaves estrangeiras que apontam para `partners`, cinco cascateiam.
 * O total anda a cada migração — em 24/08 eram 28, e as três que entraram depois
 * não cascateiam. Quem manda é a descoberta pelo catálogo, não este número — entre
 * elas `partner_tenant` (`0004`), que é o vínculo do parceiro com a EMPRESA. E a
 * ação referencial não passa pelo RLS: apagar um parceiro `DEMO*` que uma empresa
 * real tenha adotado derruba o vínculo dela **em silêncio**, sem erro, sem linha no
 * log. É a única forma de esta limpeza destruir o que promete não tocar, e não dá
 * para delegar ao Postgres — daí as duas guardas abaixo:
 *
 * 1. **Antes de apagar cada mestre marcado**, este arquivo pergunta quem ainda o
 *    referencia. Sobrou referência depois de a amostra sair? Então aquela linha
 *    deixou de ser amostra, e a transação inteira volta com o nome de quem a segura.
 * 2. **Um censo das empresas REAIS** é tirado no começo e conferido no fim, dentro
 *    da mesma transação. Empresa real que perca uma linha sequer desfaz tudo. É a
 *    parte falsificável: guarda que só afirma "apaguei o certo" não mede nada.
 *
 * **A empresa da amostra é constante, e de propósito.** Não há variável de ambiente
 * apontando para qual empresa limpar: essa variável seria, no dia errado, o caminho
 * de uma linha para apagar a empresa REAL do cliente. O alvo é procurado pelo `code`
 * de `EMPRESA_FAKE` e por mais nada.
 *
 * **O padrão é NÃO apagar.** Sem `--confirmar`, o comando faz o inventário por
 * `SELECT` e não escreve nada. Remoção de dado em produção não pode ser o que
 * acontece quando alguém erra o comando.
 *
 * Conecta como DONO do schema (`DATABASE_URL_MIGRACAO`), como a semeadura: as
 * tabelas por empresa têm `FORCE ROW LEVEL SECURITY`, então nem o dono escapa da
 * política — daí `comEmpresa` também aqui, e é ela que faz cada `DELETE FROM t`
 * alcançar só as linhas da amostra.
 */

import { Pool, type PoolClient } from 'pg'
import { comEmpresa, declararEmpresa } from '../tenancy/contexto.ts'
import { urlDoBanco } from './ambiente.ts'
import { EMPRESA_FAKE, MARCA_FAKE } from './semear-producao.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Descoberta — o catálogo é a fonte, não uma lista neste arquivo
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Nome de tabela e de coluna não entram em consulta por parâmetro ligado —
 * identificador não é valor. Como estes nomes vêm do catálogo do próprio banco, a
 * costura é segura por procedência; a conferência abaixo existe para que ela
 * continue segura no dia em que alguém alimentar estas funções de outro lugar.
 */
const IDENTIFICADOR = /^[a-z_][a-z0-9_]*$/

function identificador(nome: string): string {
  if (!IDENTIFICADOR.test(nome)) {
    throw new Error(`identificador fora do formato esperado: ${JSON.stringify(nome)}`)
  }
  return nome
}

/** As tabelas POR EMPRESA de agora — perguntadas ao banco, nunca declaradas aqui. */
async function tabelasPorEmpresa(cliente: PoolClient): Promise<string[]> {
  const { rows } = await cliente.query<{ tabela: string }>(
    `SELECT c.relname AS tabela
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relkind = 'r'
        AND n.nspname = 'public'
        AND a.attname = 'tenant_id'
        AND a.attnum > 0
        AND NOT a.attisdropped
      ORDER BY c.relname`,
  )
  return rows.map((r) => identificador(r.tabela))
}

/** Quem referencia quem, dentro do conjunto. Auto-referência fica de fora — ver abaixo. */
async function referencias(
  cliente: PoolClient,
  tabelas: readonly string[],
): Promise<Array<{ filho: string; pai: string }>> {
  const { rows } = await cliente.query<{ filho: string; pai: string }>(
    `SELECT cf.relname AS filho, cp.relname AS pai
       FROM pg_constraint con
       JOIN pg_class cf ON cf.oid = con.conrelid
       JOIN pg_class cp ON cp.oid = con.confrelid
      WHERE con.contype = 'f'
        AND con.conrelid <> con.confrelid
        AND cf.relname = ANY($1::text[])
        AND cp.relname = ANY($1::text[])`,
    [tabelas],
  )
  return rows
}

/**
 * A ordem de exclusão: FILHO antes de PAI.
 *
 * Kahn com o grau de entrada contando "quantas tabelas ainda por apagar me
 * referenciam". Grau zero = ninguém depende dela = pode sair agora. Empate resolve
 * por nome, para a ordem ser a mesma em toda execução — ordem que muda sozinha é
 * ordem que ninguém consegue conferir.
 *
 * **Auto-referência não entra no grafo** (`stock_locations` aponta para si mesma,
 * `0030`): um `DELETE FROM t` sem `WHERE` leva a tabela inteira num comando só, e a
 * FK `NO ACTION` é conferida no FIM do comando — a árvore cai de uma vez. Tratá-la
 * como aresta faria toda tabela desse tipo virar "ciclo" e travar a limpeza.
 *
 * Ciclo entre tabelas DISTINTAS não tem ordem correta, e esta função não vai
 * inventar uma: ela para dizendo QUEM sobrou, que é o que um humano precisa para
 * decidir.
 */
export function ordemDeExclusao(
  tabelas: readonly string[],
  arestas: ReadonlyArray<{ filho: string; pai: string }>,
): string[] {
  const restantes = new Set(tabelas)
  const filhosDe = new Map<string, Set<string>>()
  for (const { filho, pai } of arestas) {
    const conjunto = filhosDe.get(pai) ?? new Set<string>()
    conjunto.add(filho)
    filhosDe.set(pai, conjunto)
  }

  const ordem: string[] = []
  while (restantes.size > 0) {
    const livres = [...restantes]
      .filter((tabela) => {
        const filhos = filhosDe.get(tabela)
        return filhos === undefined || [...filhos].every((filho) => !restantes.has(filho))
      })
      .sort()

    if (livres.length === 0) {
      throw new Error(
        'as tabelas por empresa formam um ciclo de chave estrangeira e não têm ordem de ' +
          `exclusão: ${[...restantes].sort().join(', ')}. Resolver à mão.`,
      )
    }
    for (const tabela of livres) {
      restantes.delete(tabela)
      ordem.push(tabela)
    }
  }
  return ordem
}

async function ordemDoBanco(cliente: PoolClient): Promise<string[]> {
  const tabelas = await tabelasPorEmpresa(cliente)
  return ordemDeExclusao(tabelas, await referencias(cliente, tabelas))
}

// ─────────────────────────────────────────────────────────────────────────────
// Os mestres do GRUPO — `partners` e `products` não têm `tenant_id`
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A marca no próprio dado, para o que não cai junto com a empresa.
 *
 * É a mesma que `semear-producao.ts` escreve, e a única parte da limpeza que depende
 * de PREFIXO em vez de container. Por isso ela não alcança `catalog_lookups`: marca,
 * fábrica, setor e cargo são cadastro real da organização, a amostra não escreve
 * neles, e limpeza por prefixo dentro de tabela em uso é como se apaga o dado do
 * cliente por engano.
 *
 * A ordem da lista É a ordem de exclusão: a variante sai antes do produto que a tem.
 * O predicado usa o alias `m` porque ele também vai para dentro do `EXISTS` da
 * guarda de referências.
 */
const MESTRES = [
  {
    tabela: 'product_variants',
    rotulo: `product_variants (de ${MARCA_FAKE}-*)`,
    marca: `EXISTS (SELECT 1 FROM products p WHERE p.id = m.product_id AND p.code LIKE '${MARCA_FAKE}-%')`,
  },
  {
    tabela: 'products',
    rotulo: `products (${MARCA_FAKE}-*)`,
    marca: `m.code LIKE '${MARCA_FAKE}-%'`,
  },
  {
    tabela: 'partners',
    rotulo: `partners (${MARCA_FAKE}*)`,
    marca: `m.document LIKE '${MARCA_FAKE}%'`,
  },
] as const

type Mestre = (typeof MESTRES)[number]

// ─────────────────────────────────────────────────────────────────────────────
// Inventário — o que existe, sem escrever nada
// ─────────────────────────────────────────────────────────────────────────────

export type Contagem = { rotulo: string; linhas: number }

export type Inventario = {
  /** `null` quando a empresa da amostra não existe — nada a fazer, e não é erro. */
  empresaId: string | null
  /**
   * TODA tabela por empresa do catálogo, inclusive as zeradas.
   *
   * As zeradas ficam de propósito: o tamanho desta lista é o que prova que a
   * descoberta enxergou o schema inteiro. Filtrar aqui faria "0 tabelas" e "0
   * tabelas com amostra" virarem a mesma saída — e a primeira é a descoberta
   * quebrada.
   */
  porTabela: Contagem[]
  mestres: Contagem[]
  /** Soma de tudo — o número que responde "ainda tem amostra aí?". */
  total: number
}

export async function inventariar(pool: Pool): Promise<Inventario> {
  const empresaId = await empresaDaAmostra(pool)
  if (empresaId === null) return { empresaId: null, porTabela: [], mestres: [], total: 0 }

  return comEmpresa(pool, empresaId, async (cliente) => {
    const porTabela: Contagem[] = []
    for (const tabela of await ordemDoBanco(cliente)) {
      // Sem `WHERE tenant_id`: o recorte é o RLS, declarado por `comEmpresa`. Pôr o
      // filtro à mão aqui daria a impressão de que ele é o que protege — e faria a
      // contagem discordar do `DELETE`, que não o tem.
      porTabela.push({
        rotulo: tabela,
        linhas: await contar(cliente, `SELECT count(*)::text AS n FROM ${identificador(tabela)}`),
      })
    }

    const mestres: Contagem[] = []
    for (const mestre of MESTRES) {
      mestres.push({ rotulo: mestre.rotulo, linhas: await contarMestre(cliente, mestre) })
    }
    return { empresaId, porTabela, mestres, total: somar([...porTabela, ...mestres]) }
  })
}

async function contar(cliente: PoolClient, sql: string): Promise<number> {
  const { rows } = await cliente.query<{ n: string }>(sql)
  return Number(rows[0]?.n ?? '0')
}

async function contarMestre(cliente: PoolClient, mestre: Mestre): Promise<number> {
  return contar(
    cliente,
    `SELECT count(*)::text AS n FROM ${identificador(mestre.tabela)} m WHERE ${mestre.marca}`,
  )
}

function somar(contagens: readonly Contagem[]): number {
  return contagens.reduce((soma, c) => soma + c.linhas, 0)
}

/**
 * O alvo, procurado pelo `code` da amostra e por mais nada.
 *
 * A assinatura não aceita "qual empresa limpar" porque essa seria a assinatura capaz
 * de apagar a empresa real.
 */
async function empresaDaAmostra(pool: Pool): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM tenants WHERE code = $1', [
    EMPRESA_FAKE.code,
  ])
  return rows[0]?.id ?? null
}

// ─────────────────────────────────────────────────────────────────────────────
// Guarda 1 — quem ainda segura o mestre marcado
// ─────────────────────────────────────────────────────────────────────────────

type Empresa = { id: string; code: string }

/**
 * As chaves estrangeiras de UMA coluna que apontam para o mestre.
 *
 * Composta não existe aqui por construção — os mestres do grupo não têm `tenant_id`,
 * então não há segunda coluna para levar junto. Se um dia houver, `cardinality` a
 * deixa de fora e a guarda ficaria cega; por isso ela é CONFERIDA, não suposta.
 */
async function quemReferencia(
  cliente: PoolClient,
  mestre: string,
): Promise<Array<{ filho: string; coluna: string }>> {
  const { rows } = await cliente.query<{ filho: string; coluna: string; colunas: number }>(
    `SELECT cf.relname AS filho, af.attname AS coluna, cardinality(con.conkey) AS colunas
       FROM pg_constraint con
       JOIN pg_class cf ON cf.oid = con.conrelid
       JOIN pg_class cp ON cp.oid = con.confrelid
       JOIN pg_attribute af ON af.attrelid = con.conrelid AND af.attnum = con.conkey[1]
      WHERE con.contype = 'f' AND cp.relname = $1
      ORDER BY cf.relname, af.attname`,
    [mestre],
  )
  const compostas = rows.filter((r) => r.colunas !== 1).map((r) => r.filho)
  if (compostas.length > 0) {
    throw new Error(
      `chave estrangeira composta apontando para ${mestre} (${compostas.join(', ')}) — a guarda ` +
        'de referências não sabe conferi-la, e seguir seria apagar sem saber quem segura.',
    )
  }
  return rows.map((r) => ({ filho: identificador(r.filho), coluna: identificador(r.coluna) }))
}

/**
 * Quem ainda referencia o mestre marcado, DEPOIS de a amostra ter saído.
 *
 * A varredura tem de passar empresa por empresa: a tabela que referencia costuma ter
 * `tenant_id`, e uma consulta com o GUC apontando para a empresa da amostra
 * responderia zero para todas as outras — a resposta mais perigosa possível, porque
 * é indistinguível de "não há ninguém segurando".
 */
async function referenciasVivas(
  cliente: PoolClient,
  mestre: Mestre,
  porEmpresa: ReadonlySet<string>,
  empresas: readonly Empresa[],
): Promise<string[]> {
  const presas: string[] = []
  for (const { filho, coluna } of await quemReferencia(cliente, mestre.tabela)) {
    const sql =
      `SELECT count(*)::text AS n FROM ${filho} f ` +
      `WHERE EXISTS (SELECT 1 FROM ${identificador(mestre.tabela)} m ` +
      `WHERE m.id = f.${coluna} AND ${mestre.marca})`

    if (!porEmpresa.has(filho)) {
      const n = await contar(cliente, sql)
      if (n > 0) presas.push(`${filho}.${coluna}: ${n}`)
      continue
    }
    for (const empresa of empresas) {
      await declararEmpresa(cliente, empresa.id)
      const n = await contar(cliente, sql)
      if (n > 0) presas.push(`${filho}.${coluna} na empresa ${empresa.code}: ${n}`)
    }
  }
  return presas
}

// ─────────────────────────────────────────────────────────────────────────────
// Guarda 2 — o censo das empresas reais
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Quantas linhas cada empresa REAL tem, somando todas as tabelas por empresa.
 *
 * Uma consulta por empresa — os `count(*)` viram subconsultas de um `SELECT` só, e
 * não 72 idas ao banco. A guarda 1 previne pelo caminho conhecido; esta MEDE, e por
 * isso pega também o caminho que ninguém previu: cascata de dois degraus, gatilho,
 * chave que mudou de forma.
 */
async function censo(
  cliente: PoolClient,
  tabelas: readonly string[],
  empresas: readonly Empresa[],
): Promise<Map<string, number>> {
  const soma = tabelas.map((t) => `(SELECT count(*) FROM ${identificador(t)})`).join(' + ')
  const foto = new Map<string, number>()
  for (const empresa of empresas) {
    await declararEmpresa(cliente, empresa.id)
    foto.set(empresa.code, await contar(cliente, `SELECT (${soma})::text AS n`))
  }
  return foto
}

function conferirCenso(antes: Map<string, number>, depois: Map<string, number>): void {
  const perdas = [...antes]
    .filter(([code, n]) => (depois.get(code) ?? 0) !== n)
    .map(([code, n]) => `${code}: ${n} → ${depois.get(code) ?? 0}`)
  if (perdas.length > 0) {
    throw new Error(
      `a limpeza tirou linha de empresa REAL e foi desfeita — ${perdas.join(', ')}. ` +
        'Provável cascata a partir de um mestre marcado que o cadastro real adotou.',
    )
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Limpeza
// ─────────────────────────────────────────────────────────────────────────────

export type ResumoDaLimpeza = {
  /** `false` quando não havia empresa de amostra. Rodar de novo é no-op, não erro. */
  removeu: boolean
  /** Só o que perdeu linha — aqui o que interessa é o que saiu. */
  porTabela: Contagem[]
  mestres: Contagem[]
  total: number
  /** As empresas que a limpeza conferiu estarem intactas no fim. */
  empresasIntactas: string[]
}

/**
 * Apaga a amostra inteira numa transação só.
 *
 * Tudo-ou-nada não é zelo: erro no meio deixaria metade da amostra de pé — o
 * orçamento sem itens, o pedido sem ambiente —, e a próxima rodada teria de
 * destrinchar isso dentro do banco do cliente.
 *
 * A empresa (`tenants`) sai por ÚLTIMO, e os mestres do grupo depois dela. Nenhuma
 * FK para `tenants` é `ON DELETE CASCADE` — todas são `NO ACTION` —, então a linha
 * da empresa só cai quando não sobra filho, e é a ordem topológica que garante isso
 * sem ninguém escrever a sequência à mão.
 */
export async function limparFake(pool: Pool): Promise<ResumoDaLimpeza> {
  const empresaId = await empresaDaAmostra(pool)
  if (empresaId === null) {
    return { removeu: false, porTabela: [], mestres: [], total: 0, empresasIntactas: [] }
  }

  return comEmpresa(pool, empresaId, async (cliente) => {
    const tabelas = await tabelasPorEmpresa(cliente)
    const porEmpresa = new Set(tabelas)
    const reais = await outrasEmpresas(cliente)
    const antes = await censo(cliente, tabelas, reais)

    // O censo redeclarou o GUC empresa por empresa. Voltar para a amostra é o que
    // faz cada `DELETE` abaixo alcançar as linhas dela, e só as dela.
    await declararEmpresa(cliente, empresaId)
    const porTabela: Contagem[] = []
    for (const tabela of ordemDeExclusao(tabelas, await referencias(cliente, tabelas))) {
      const { rowCount } = await cliente.query(`DELETE FROM ${identificador(tabela)}`)
      if (rowCount) porTabela.push({ rotulo: tabela, linhas: rowCount })
    }
    await cliente.query('DELETE FROM tenants WHERE code = $1', [EMPRESA_FAKE.code])

    const mestres: Contagem[] = []
    for (const mestre of MESTRES) {
      const presas = await referenciasVivas(cliente, mestre, porEmpresa, reais)
      if (presas.length > 0) {
        throw new Error(
          `${mestre.rotulo} ainda é referenciado por dado que NÃO é da amostra ` +
            `(${presas.join('; ')}). Marca ${MARCA_FAKE} adotada pelo cadastro real deixou de ser ` +
            'amostra — apagá-la cascatearia sobre a empresa. Nada foi apagado.',
        )
      }
      const { rowCount } = await cliente.query(
        `DELETE FROM ${identificador(mestre.tabela)} m WHERE ${mestre.marca}`,
      )
      if (rowCount) mestres.push({ rotulo: mestre.rotulo, linhas: rowCount })
    }

    conferirCenso(antes, await censo(cliente, tabelas, reais))
    return {
      removeu: true,
      porTabela,
      mestres,
      total: somar([...porTabela, ...mestres]),
      empresasIntactas: reais.map((e) => e.code).sort(),
    }
  })
}

/** Todas as empresas menos a da amostra — as que a limpeza tem de deixar como estão. */
async function outrasEmpresas(cliente: PoolClient): Promise<Empresa[]> {
  const { rows } = await cliente.query<Empresa>(
    'SELECT id, code FROM tenants WHERE code <> $1 ORDER BY code',
    [EMPRESA_FAKE.code],
  )
  return rows
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI — o padrão é o inventário; apagar exige `--confirmar`
// ─────────────────────────────────────────────────────────────────────────────

const NADA_A_LIMPAR = `✓ não existe empresa ${EMPRESA_FAKE.code} — nada a limpar.`

function linhas(contagens: readonly Contagem[]): string[] {
  return contagens.map((c) => `  ${c.rotulo.padEnd(32)}${c.linhas}`)
}

if (process.argv[1] === import.meta.filename) {
  const pool = new Pool({ connectionString: urlDoBanco('migracao') })
  try {
    if (process.argv.includes('--confirmar')) {
      const resumo = await limparFake(pool)
      console.log(
        !resumo.removeu
          ? NADA_A_LIMPAR
          : [
              `✓ amostra ${EMPRESA_FAKE.code} removida`,
              ...linhas(resumo.porTabela),
              ...linhas(resumo.mestres),
              '',
              `${resumo.total} linha(s) apagada(s).`,
              `Empresas conferidas intactas: ${resumo.empresasIntactas.join(', ') || '(nenhuma outra)'}.`,
            ].join('\n'),
      )
    } else {
      const inventario = await inventariar(pool)
      console.log(
        inventario.empresaId === null
          ? NADA_A_LIMPAR
          : [
              `Amostra na empresa ${EMPRESA_FAKE.code} (${inventario.empresaId}):`,
              ...linhas(inventario.porTabela.filter((t) => t.linhas > 0)),
              ...linhas(inventario.mestres),
              '',
              `${inventario.total} linha(s), varrendo as ${inventario.porTabela.length} tabelas ` +
                'por empresa que o catálogo declara.',
              'NADA foi apagado. Repita com --confirmar para remover.',
            ].join('\n'),
      )
    }
  } finally {
    await pool.end()
  }
}
